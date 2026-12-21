package proto

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"bearbot/daemon/internal/vault"
)

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string { return e.message }

func newHTTPError(status int, format string, args ...any) *httpError {
	return &httpError{status: status, message: fmt.Sprintf(format, args...)}
}

func statusFromError(err error, fallback int) int {
	var he *httpError
	if errors.As(err, &he) && he.status >= 400 {
		return he.status
	}
	return fallback
}

func unsafeRawPath(rawPath string) bool {
	if rawPath == "" {
		return false
	}
	for i := 0; i < len(rawPath); i++ {
		if rawPath[i] == 0 || rawPath[i] == '\\' {
			return true
		}
	}
	lower := strings.ToLower(rawPath)
	if strings.Contains(lower, "%2e") || strings.Contains(lower, "%2f") ||
		strings.Contains(lower, "%5c") || strings.Contains(lower, "%00") {
		return true
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

func decodeRawPath(rawPath string) (string, error) {
	if rawPath == "" {
		return "/", nil
	}
	if rawPath == "*" {
		return "*", nil
	}
	decoded, err := url.PathUnescape(rawPath)
	if err != nil {
		return "", newHTTPError(http.StatusBadRequest, "请求路径编码不合法：%v", err)
	}
	if decoded == "" {
		decoded = "/"
	}
	return decoded, nil
}

func deleteHeaderCI(h http.Header, name string) {
	for k := range h {
		if strings.EqualFold(k, name) {
			delete(h, k)
		}
	}
}

func getHeaderCI(h http.Header, name string) string {
	for k, vv := range h {
		if strings.EqualFold(k, name) && len(vv) > 0 {
			return vv[0]
		}
	}
	return ""
}

func headerTokens(h http.Header, name string) map[string]struct{} {
	out := make(map[string]struct{})
	for _, v := range h.Values(name) {
		for _, part := range strings.Split(v, ",") {
			t := strings.ToLower(strings.TrimSpace(part))
			if t != "" {
				out[t] = struct{}{}
			}
		}
	}
	return out
}

func isUpgradeRequest(h http.Header) bool {
	if getHeaderCI(h, "Upgrade") == "" {
		return false
	}
	_, ok := headerTokens(h, "Connection")["upgrade"]
	return ok
}

func headerPairs(candidates []vault.Candidate, headerName string) []vault.ReplacePair {
	var pairs []vault.ReplacePair
	for _, c := range candidates {
		if c.AllowsHeader(headerName) {
			pairs = append(pairs, c.HeaderPair())
		}
	}
	return pairs
}

func queryPairs(candidates []vault.Candidate, paramName string) []vault.ReplacePair {
	var pairs []vault.ReplacePair
	for _, c := range candidates {
		if c.AllowsQuery(paramName) {
			pairs = append(pairs, c.QueryPair())
		}
	}
	return pairs
}

func bodyPairs(candidates []vault.Candidate, contentType string) []vault.ReplacePair {
	var pairs []vault.ReplacePair
	for _, c := range candidates {
		if !c.AllowsBody() {
			continue
		}
		if pair, ok := c.BodyPair(contentType); ok {
			pairs = append(pairs, pair)
		}
	}
	return pairs
}

func replaceQuery(rawQuery string, candidates []vault.Candidate, matcher *vault.Matcher, replaced *vault.ReplacedSet) (string, error) {
	if rawQuery == "" || len(candidates) == 0 {
		return rawQuery, nil
	}
	segments := strings.Split(rawQuery, "&")
	for i, seg := range segments {
		eq := strings.IndexByte(seg, '=')
		if eq < 0 {
			continue
		}
		nameRaw := seg[:eq]
		valueRaw := seg[eq+1:]
		name, err := url.QueryUnescape(nameRaw)
		if err != nil {
			name = nameRaw
		}
		pairs := queryPairs(candidates, name)
		if len(pairs) == 0 {
			continue
		}
		value, err := matcher.ReplaceBytes([]byte(valueRaw), pairs, replaced)
		if err != nil {
			return "", err
		}
		segments[i] = nameRaw + "=" + string(value)
	}
	return strings.Join(segments, "&"), nil
}

func convergeAcceptEncoding(h http.Header) {
	values := h.Values("Accept-Encoding")
	if len(values) == 0 {
		return
	}
	var kept []string
	for _, v := range values {
		for _, part := range strings.Split(v, ",") {
			token := strings.TrimSpace(part)
			if token == "" {
				continue
			}
			base, params, err := mime.ParseMediaType(token)
			if err != nil {
				continue
			}
			if qStr, ok := params["q"]; ok {
				q, err := strconv.ParseFloat(qStr, 64)
				if err != nil || math.IsNaN(q) || math.IsInf(q, 0) || q <= 0 {
					continue
				}
			}
			switch strings.ToLower(base) {
			case "gzip", "deflate", "identity":
				kept = append(kept, token)
			}
		}
	}
	deleteHeaderCI(h, "Accept-Encoding")
	if len(kept) == 0 {
		h.Set("Accept-Encoding", "identity")
		return
	}
	h.Set("Accept-Encoding", strings.Join(kept, ", "))
}

type bodyTracker struct {
	eof atomic.Bool
}

func (t *bodyTracker) markEOF() {
	if t != nil {
		t.eof.Store(true)
	}
}

func (t *bodyTracker) isEOF() bool {
	return t == nil || t.eof.Load()
}

type trackedReadCloser struct {
	rc      io.ReadCloser
	tracker *bodyTracker
}

func (r *trackedReadCloser) Read(p []byte) (int, error) {
	n, err := r.rc.Read(p)
	if errors.Is(err, io.EOF) {
		r.tracker.markEOF()
	}
	return n, err
}

func (r *trackedReadCloser) Close() error {
	return r.rc.Close()
}

type trailerEOFReader struct {
	rc     io.ReadCloser
	ch     <-chan http.Header
	target http.Header
	done   bool
}

func (r *trailerEOFReader) Read(p []byte) (int, error) {
	n, err := r.rc.Read(p)
	if errors.Is(err, io.EOF) && !r.done {
		r.done = true
		if r.ch != nil {
			select {
			case vals := <-r.ch:
				for k, vv := range vals {
					r.target[k] = vv
				}
			default:
			}
		}
	}
	return n, err
}

func (r *trailerEOFReader) Close() error { return r.rc.Close() }

func rewriteTrailerValues(inTrailer http.Header, matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, replaced *vault.ReplacedSet) (http.Header, error) {
	vals := make(http.Header, len(inTrailer))
	for k, vv := range inTrailer {
		outVals := make([]string, 0, len(vv))
		var pairsForHeader []vault.ReplacePair
		if !unsafe && len(candidates) > 0 {
			pairsForHeader = headerPairs(candidates, strings.ToLower(k))
		}
		for _, v := range vv {
			if len(pairsForHeader) > 0 {
				nv, err := matcher.ReplaceBytes([]byte(v), pairsForHeader, replaced)
				if err != nil {
					return nil, err
				}
				v = string(nv)
			}
			outVals = append(outVals, v)
		}
		vals[http.CanonicalHeaderKey(k)] = outVals
	}
	return vals, nil
}

type trailerRewritingReader struct {
	rc         io.ReadCloser
	inTrailer  http.Header
	outTrailer http.Header
	matcher    *vault.Matcher
	candidates []vault.Candidate
	unsafe     bool
	replaced   *vault.ReplacedSet
	done       bool
}

func (r *trailerRewritingReader) Read(p []byte) (int, error) {
	n, err := r.rc.Read(p)
	if errors.Is(err, io.EOF) && !r.done {
		r.done = true
		vals, terr := rewriteTrailerValues(r.inTrailer, r.matcher, r.candidates, r.unsafe, r.replaced)
		if terr != nil {
			return n, terr
		}
		for k, vv := range vals {
			r.outTrailer[k] = vv
		}
	}
	return n, err
}

func (r *trailerRewritingReader) Close() error { return r.rc.Close() }

type incomingRequest struct {
	ctx            context.Context
	scheme         vault.Scheme
	sni            string
	host           string
	normHost       string
	method         string
	rawPath        string
	rawQuery       string
	headers        http.Header
	contentLength  int64
	chunked        bool
	body           io.ReadCloser
	trailer        http.Header
	upgrade        bool
	onContinue     func() error
	expectContinue bool
}

type upstreamPlan struct {
	outReq    *http.Request
	snapshot  *vault.Snapshot
	matcher   *vault.Matcher
	replaced  *vault.ReplacedSet
	potential *vault.ReplacedSet
	bodyDone  *bodyTracker
	transport *http.Transport
	upgrade   bool
	cleanup   func()

	cleanupOnce sync.Once
}

func (p *upstreamPlan) runCleanup() {
	if p != nil && p.cleanup != nil {
		p.cleanupOnce.Do(p.cleanup)
	}
}

// buildUpstreamRequest validates the request host against the snapshot,
// replaces placeholder tokens in headers, query, path and body and returns the
// request to send to dst (VAULT_DESIGN 6.1, 6.2, 6.3, 6.5).
func (s *Server) buildUpstreamRequest(ctx context.Context, dst Addr, in *incomingRequest) (*upstreamPlan, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !dst.IsValid() {
		return nil, errors.New("原始目标地址无效")
	}
	if in.ctx != nil {
		ctx = in.ctx
	}
	snap := s.snapshot()
	if snap == nil {
		return nil, newHTTPError(http.StatusServiceUnavailable, "凭据快照为空")
	}
	matcher, err := snap.Matcher(in.normHost, in.scheme)
	if err != nil {
		return nil, newHTTPError(http.StatusBadRequest, "请求主机名不合法：%v", err)
	}
	unsafe := unsafeRawPath(in.rawPath)
	decodedPath, err := decodeRawPath(in.rawPath)
	if err != nil {
		return nil, err
	}
	var candidates []vault.Candidate
	if !unsafe {
		candidates = matcher.Candidates(decodedPath)
	}
	replaced := matcher.NewReplacedSet()

	var closeBodyOnce sync.Once
	closeInputBody := func() {
		if in.body != nil {
			closeBodyOnce.Do(func() { _ = in.body.Close() })
		}
	}

	if in.expectContinue && in.onContinue != nil {
		if err := in.onContinue(); err != nil {
			closeInputBody()
			return nil, fmt.Errorf("发送 100 Continue 失败：%w", err)
		}
	}

	outHeader := make(http.Header, len(in.headers))
	hopTokens := headerTokens(in.headers, "Connection")
	hopByHop := map[string]struct{}{
		"connection":          {},
		"keep-alive":          {},
		"proxy-connection":    {},
		"proxy-authenticate":  {},
		"proxy-authorization": {},
		"te":                  {},
		"trailer":             {},
		"transfer-encoding":   {},
		"upgrade":             {},
	}
	for rawName, values := range in.headers {
		name := strings.ToLower(rawName)
		switch name {
		case "host", "content-length", "transfer-encoding", "trailer", "expect":
			continue
		}
		if name == "upgrade" || name == "connection" {
			if !in.upgrade {
				continue
			}
		} else if _, hop := hopByHop[name]; hop {
			continue
		} else if _, listed := hopTokens[name]; listed {
			continue
		}
		pairs := headerPairs(candidates, name)
		outVals := make([]string, 0, len(values))
		for _, v := range values {
			if len(pairs) > 0 {
				newV, rerr := matcher.ReplaceBytes([]byte(v), pairs, replaced)
				if rerr != nil {
					closeInputBody()
					return nil, fmt.Errorf("替换请求头 %s 失败：%w", name, rerr)
				}
				v = string(newV)
			}
			outVals = append(outVals, v)
		}
		canonical := http.CanonicalHeaderKey(rawName)
		outHeader[canonical] = append(outHeader[canonical], outVals...)
	}

	// Authorization: Basic replacement is independent of header placements
	// and records the full Base64 string sent upstream (VAULT_DESIGN 5.1, 6.4).
	if !unsafe && len(candidates) > 0 {
		if vals, ok := outHeader["Authorization"]; ok {
			for i, v := range vals {
				newV, changed, berr := matcher.ReplaceBasicAuthorization(v, decodedPath, replaced)
				if berr != nil {
					closeInputBody()
					return nil, fmt.Errorf("替换 Authorization 凭据失败：%w", berr)
				}
				if changed {
					vals[i] = newV
				}
			}
			outHeader["Authorization"] = vals
		}
	}

	rawQuery := in.rawQuery
	if !unsafe && len(candidates) > 0 {
		rawQuery, err = replaceQuery(rawQuery, candidates, matcher, replaced)
		if err != nil {
			closeInputBody()
			return nil, fmt.Errorf("替换查询参数失败：%w", err)
		}
	}

	rawPath := in.rawPath
	if !unsafe && len(candidates) > 0 {
		var pathPairs []vault.ReplacePair
		for _, c := range candidates {
			if c.AllowsPathPlacement() {
				pathPairs = append(pathPairs, c.PathPair())
			}
		}
		if len(pathPairs) > 0 {
			newPath, rerr := matcher.ReplaceBytes([]byte(rawPath), pathPairs, replaced)
			if rerr != nil {
				closeInputBody()
				return nil, fmt.Errorf("替换路径凭据失败：%w", rerr)
			}
			rawPath = string(newPath)
		}
	}
	outDecodedPath, err := decodeRawPath(rawPath)
	if err != nil {
		closeInputBody()
		return nil, err
	}
	upstreamScheme := "http"
	if in.scheme == vault.SchemeHTTPS {
		upstreamScheme = "https"
	}
	u := &url.URL{
		Scheme:   upstreamScheme,
		Host:     in.normHost,
		RawQuery: rawQuery,
	}
	if rawPath == "*" {
		u.Path = "*"
	} else {
		u.Path = outDecodedPath
		u.RawPath = rawPath
	}

	if matcher.HasCandidates() {
		convergeAcceptEncoding(outHeader)
	}

	outReq := &http.Request{
		Method: in.method,
		URL:    u,
		Host:   in.host,
		Header: outHeader,
		Close:  false,
	}
	outReq = outReq.WithContext(ctx)

	plan := &upstreamPlan{
		outReq:   outReq,
		snapshot: snap,
		matcher:  matcher,
		replaced: replaced,
		bodyDone: &bodyTracker{},
		upgrade:  in.upgrade,
		cleanup:  closeInputBody,
	}

	hasBody := in.body != nil && (in.chunked || in.contentLength < 0 || in.contentLength > 0)
	if !hasBody {
		if len(in.trailer) > 0 && in.body != nil {
			if _, rerr := io.Copy(io.Discard, io.LimitReader(in.body, 64<<10)); rerr != nil {
				closeInputBody()
				return nil, newHTTPError(http.StatusBadRequest, "读取请求拖车失败：%v", rerr)
			}
			plan.bodyDone.markEOF()
			closeInputBody()
			outTrailer, terr := rewriteTrailerValues(in.trailer, matcher, candidates, unsafe, replaced)
			if terr != nil {
				return nil, fmt.Errorf("替换请求拖车失败：%w", terr)
			}
			outReq.Trailer = outTrailer
			outReq.Body = io.NopCloser(bytes.NewReader(nil))
			outReq.ContentLength = -1
		} else {
			plan.bodyDone.markEOF()
			outReq.Body = http.NoBody
			outReq.ContentLength = 0
			closeInputBody()
		}
	} else {
		contentType := getHeaderCI(in.headers, "Content-Type")
		coding, codingOK := parseContentEncoding(outHeader)
		var pairs []vault.ReplacePair
		if !unsafe && len(candidates) > 0 {
			pairs = bodyPairs(candidates, contentType)
		}
		scanBody := codingOK && len(pairs) > 0
		if !scanBody {
			tracked := &trackedReadCloser{rc: in.body, tracker: plan.bodyDone}
			plan.outReq.Body = tracked
			plan.outReq.ContentLength = in.contentLength
			if in.chunked {
				plan.outReq.ContentLength = -1
			}
			if len(in.trailer) > 0 {
				potential, perr := buildStreamingPotential(matcher, candidates, unsafe, nil, in.trailer)
				if perr != nil {
					closeInputBody()
					return nil, perr
				}
				plan.potential = potential
				outTrailer := make(http.Header, len(in.trailer))
				for k := range in.trailer {
					outTrailer[http.CanonicalHeaderKey(k)] = nil
				}
				plan.outReq.Trailer = outTrailer
				plan.outReq.Body = &trailerRewritingReader{
					rc:         tracked,
					inTrailer:  in.trailer,
					outTrailer: outTrailer,
					matcher:    matcher,
					candidates: candidates,
					unsafe:     unsafe,
					replaced:   replaced,
				}
			}
		} else {
			if coding == codingIdentity && !in.chunked && len(in.trailer) == 0 &&
				in.contentLength >= 0 && in.contentLength <= int64(s.maxSmallBody) {
				limit := s.maxSmallBody
				data, rerr := io.ReadAll(io.LimitReader(in.body, int64(limit)+1))
				if rerr != nil {
					closeInputBody()
					return nil, newHTTPError(http.StatusBadRequest, "读取请求正文失败：%v", rerr)
				}
				if len(data) <= limit {
					plan.bodyDone.markEOF()
					closeInputBody()
					replacedBody, rerr := matcher.ReplaceBytes(data, pairs, replaced)
					if rerr != nil {
						return nil, fmt.Errorf("替换请求正文失败：%w", rerr)
					}
					outReq.Body = io.NopCloser(bytes.NewReader(replacedBody))
					outReq.ContentLength = int64(len(replacedBody))
					if !bytes.Equal(data, replacedBody) {
						deleteHeaderCI(outHeader, "Content-MD5")
						deleteHeaderCI(outHeader, "Content-Digest")
					}
				} else {
					potential, perr := buildStreamingPotential(matcher, candidates, unsafe, pairs, in.trailer)
					if perr != nil {
						closeInputBody()
						return nil, perr
					}
					plan.potential = potential
					source := io.MultiReader(bytes.NewReader(data), in.body)
					s.prepareStreamingBody(in, plan, matcher, candidates, unsafe, pairs, replaced, coding, source, closeInputBody)
				}
			} else {
				potential, perr := buildStreamingPotential(matcher, candidates, unsafe, pairs, in.trailer)
				if perr != nil {
					closeInputBody()
					return nil, perr
				}
				plan.potential = potential
				s.prepareStreamingBody(in, plan, matcher, candidates, unsafe, pairs, replaced, coding, in.body, closeInputBody)
			}
		}
	}

	key := upstreamKey{
		addr: dst.Addr().Unmap(),
		port: dst.Port(),
		sni:  in.sni,
		host: in.normHost,
	}
	h1Only := in.scheme == vault.SchemeHTTP || in.upgrade
	plan.transport = s.pool.get(key, h1Only)
	return plan, nil
}

func buildStreamingPotential(matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, bodyPairs []vault.ReplacePair, trailer http.Header) (*vault.ReplacedSet, error) {
	potential := matcher.NewReplacedSet()
	if err := potential.RecordPotentialPairs(bodyPairs); err != nil {
		return nil, fmt.Errorf("记录潜在替换凭据失败：%w", err)
	}
	if !unsafe && len(candidates) > 0 {
		for k := range trailer {
			tpairs := headerPairs(candidates, strings.ToLower(k))
			if err := potential.RecordPotentialPairs(tpairs); err != nil {
				return nil, fmt.Errorf("记录潜在拖车替换凭据失败：%w", err)
			}
		}
	}
	return potential, nil
}

func (s *Server) prepareStreamingBody(in *incomingRequest, plan *upstreamPlan, matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, pairs []vault.ReplacePair, replaced *vault.ReplacedSet, coding contentCoding, source io.Reader, closeInputBody func()) {
	outReq := plan.outReq
	outReq.ContentLength = -1
	deleteHeaderCI(outReq.Header, "Content-MD5")
	deleteHeaderCI(outReq.Header, "Content-Digest")

	pr, pw := io.Pipe()
	var trailerCh chan http.Header
	if len(in.trailer) > 0 {
		outTrailer := make(http.Header, len(in.trailer))
		for k := range in.trailer {
			outTrailer[http.CanonicalHeaderKey(k)] = nil
		}
		trailerCh = make(chan http.Header, 1)
		outReq.Trailer = outTrailer
		outReq.Body = &trailerEOFReader{rc: pr, ch: trailerCh, target: outTrailer}
	} else {
		outReq.Body = pr
	}

	go func() {
		var decodeCloser func() error = func() error { return nil }
		var decoded io.Reader
		dbgFmt := deflateZlib
		var err error
		switch coding {
		case codingIdentity:
			decoded = source
		case codingGzip:
			gr, gerr := gzip.NewReader(source)
			if gerr != nil {
				_ = pw.CloseWithError(gerr)
				closeInputBody()
				return
			}
			decoded = gr
			decodeCloser = gr.Close
		case codingDeflate:
			dr, fmt, derr := newDeflateDecoder(source)
			if derr != nil {
				_ = pw.CloseWithError(derr)
				closeInputBody()
				return
			}
			decoded = dr
			dbgFmt = fmt
			decodeCloser = dr.Close
		default:
			_ = pw.CloseWithError(errors.New("不支持的 Content-Encoding"))
			closeInputBody()
			return
		}
		encoder, err := newEncodingWriter(pw, coding, dbgFmt)
		if err != nil {
			_ = decodeCloser()
			_ = pw.CloseWithError(err)
			closeInputBody()
			return
		}
		replacer, err := matcher.NewStreamReplacer(encoder, pairs, replaced)
		if err != nil {
			_ = decodeCloser()
			_ = pw.CloseWithError(err)
			closeInputBody()
			return
		}
		fail := func(e error) {
			_ = decodeCloser()
			_ = pw.CloseWithError(e)
			closeInputBody()
		}
		buf := make([]byte, 32*1024)
		for {
			n, rerr := decoded.Read(buf)
			if n > 0 {
				if _, werr := replacer.Write(buf[:n]); werr != nil {
					fail(werr)
					return
				}
				if ferr := encoder.Flush(); ferr != nil {
					fail(ferr)
					return
				}
			}
			if errors.Is(rerr, io.EOF) {
				break
			}
			if rerr != nil {
				fail(rerr)
				return
			}
		}
		drained := true
		if coding != codingIdentity {
			// A decoder may stop at the end of its compressed stream before the
			// HTTP body framing ends (for example a chunked terminator). Drain
			// the remaining framing bytes so the client connection can stay in
			// sync.
			const maxDrain = 64 * 1024
			n, derr := io.Copy(io.Discard, io.LimitReader(source, maxDrain))
			if derr != nil {
				fail(derr)
				return
			}
			if n >= maxDrain {
				drained = false
			}
		}
		if drained {
			plan.bodyDone.markEOF()
		}
		if ferr := replacer.Flush(); ferr != nil {
			fail(ferr)
			return
		}
		if ferr := encoder.Flush(); ferr != nil {
			fail(ferr)
			return
		}
		if cerr := encoder.Close(); cerr != nil {
			fail(cerr)
			return
		}
		if cerr := decodeCloser(); cerr != nil {
			fail(cerr)
			return
		}
		if trailerCh != nil {
			vals, terr := rewriteTrailerValues(in.trailer, matcher, candidates, unsafe, replaced)
			if terr != nil {
				fail(terr)
				return
			}
			trailerCh <- vals
		}
		closeInputBody()
		_ = pw.Close()
	}()
}
