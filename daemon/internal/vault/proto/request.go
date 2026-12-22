package proto

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"bearbot/daemon/internal/vault"
)

var baseHopByHop = map[string]struct{}{
	"connection": {}, "keep-alive": {}, "proxy-authenticate": {},
	"proxy-authorization": {}, "proxy-connection": {}, "te": {},
	"trailer": {}, "transfer-encoding": {}, "upgrade": {},
}

func hopByHopSet(h http.Header) map[string]struct{} {
	out := maps.Clone(baseHopByHop)
	maps.Copy(out, headerTokens(h, "Connection"))
	return out
}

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
	if strings.ContainsAny(rawPath, "\x00\\") {
		return true
	}
	lower := strings.ToLower(rawPath)
	for _, bad := range []string{"%2e", "%2f", "%5c", "%00"} {
		if strings.Contains(lower, bad) {
			return true
		}
	}
	return slices.ContainsFunc(strings.Split(rawPath, "/"), func(seg string) bool {
		return seg == "." || seg == ".."
	})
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
		return "/", nil
	}
	return decoded, nil
}

func headerTokens(h http.Header, name string) map[string]struct{} {
	out := make(map[string]struct{})
	for _, v := range h.Values(name) {
		for _, part := range strings.Split(v, ",") {
			if t := strings.ToLower(strings.TrimSpace(part)); t != "" {
				out[t] = struct{}{}
			}
		}
	}
	return out
}

func isUpgradeRequest(h http.Header) bool {
	if h.Get("Upgrade") == "" {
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

func replaceAuthorizationValues(values []string, candidates []vault.Candidate, matcher *vault.Matcher, replaced *vault.ReplacedSet) ([]string, error) {
	out := make([]string, 0, len(values))
	for _, v := range values {
		scheme, rest, ok := strings.Cut(v, " ")
		bearer := ok && strings.EqualFold(scheme, "Bearer") && strings.TrimSpace(rest) != ""
		var pairs []vault.ReplacePair
		for _, c := range candidates {
			if c.AllowsHeader("authorization") || (bearer && c.AllowsBearerAuth()) {
				pairs = append(pairs, c.HeaderPair())
			}
		}
		if len(pairs) > 0 {
			nv, err := matcher.ReplaceBytes([]byte(v), pairs, replaced)
			if err != nil {
				return nil, err
			}
			v = string(nv)
		}
		out = append(out, v)
	}
	return out, nil
}

func replaceValues(values []string, pairs []vault.ReplacePair, matcher *vault.Matcher, replaced *vault.ReplacedSet) ([]string, error) {
	out := make([]string, 0, len(values))
	for _, v := range values {
		if len(pairs) > 0 {
			nv, err := matcher.ReplaceBytes([]byte(v), pairs, replaced)
			if err != nil {
				return nil, err
			}
			v = string(nv)
		}
		out = append(out, v)
	}
	return out, nil
}

func replaceQuery(rawQuery string, candidates []vault.Candidate, matcher *vault.Matcher, replaced *vault.ReplacedSet) (string, error) {
	if rawQuery == "" || len(candidates) == 0 {
		return rawQuery, nil
	}
	segments := strings.Split(rawQuery, "&")
	for i, seg := range segments {
		nameRaw, valueRaw, hasEq := strings.Cut(seg, "=")
		if !hasEq {
			continue
		}
		name, err := url.QueryUnescape(nameRaw)
		if err != nil {
			name = nameRaw
		}
		var pairs []vault.ReplacePair
		for _, c := range candidates {
			if c.AllowsQuery(name) {
				pairs = append(pairs, c.QueryPair())
			}
		}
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
			base, params, err := mime.ParseMediaType(token)
			if token == "" || err != nil {
				continue
			}
			if qStr, ok := params["q"]; ok {
				if q, err := strconv.ParseFloat(qStr, 64); err != nil || math.IsNaN(q) || math.IsInf(q, 0) || q <= 0 {
					continue
				}
			}
			switch strings.ToLower(base) {
			case "gzip", "deflate", "identity":
				kept = append(kept, token)
			}
		}
	}
	h.Del("Accept-Encoding")
	if len(kept) == 0 {
		h.Set("Accept-Encoding", "identity")
		return
	}
	h.Set("Accept-Encoding", strings.Join(kept, ", "))
}

type eofHookReadCloser struct {
	rc    io.ReadCloser
	onEOF func() error
	done  bool
}

func (r *eofHookReadCloser) Read(p []byte) (int, error) {
	n, err := r.rc.Read(p)
	if errors.Is(err, io.EOF) && !r.done {
		r.done = true
		if r.onEOF != nil {
			if hookErr := r.onEOF(); hookErr != nil {
				return n, hookErr
			}
		}
	}
	return n, err
}

func (r *eofHookReadCloser) Close() error { return r.rc.Close() }

func rewriteTrailerValues(inTrailer http.Header, matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, replaced *vault.ReplacedSet) (http.Header, error) {
	vals := make(http.Header, len(inTrailer))
	for k, vv := range inTrailer {
		var (
			outVals []string
			err     error
		)
		if !unsafe && len(candidates) > 0 && strings.EqualFold(k, "authorization") {
			outVals, err = replaceAuthorizationValues(vv, candidates, matcher, replaced)
		} else {
			var pairs []vault.ReplacePair
			if !unsafe && len(candidates) > 0 {
				pairs = headerPairs(candidates, strings.ToLower(k))
			}
			outVals, err = replaceValues(vv, pairs, matcher, replaced)
		}
		if err != nil {
			return nil, err
		}
		vals[http.CanonicalHeaderKey(k)] = outVals
	}
	return vals, nil
}

func emptyTrailerMap(inTrailer http.Header) http.Header {
	out := make(http.Header, len(inTrailer))
	for k := range inTrailer {
		out[http.CanonicalHeaderKey(k)] = nil
	}
	return out
}

type incomingRequest struct {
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
	host      string
	replaced  *vault.ReplacedSet
	potential *vault.ReplacedSet
	bodyDone  atomic.Bool
	transport *http.Transport
	upgrade   bool
	cleanup   func()
}

func (s *Server) buildUpstreamRequest(ctx context.Context, dst Addr, in *incomingRequest) (*upstreamPlan, error) {
	if !dst.IsValid() {
		return nil, errors.New("原始目标地址无效")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var closeOnce sync.Once
	closeInputBody := func() {
		if in.body != nil {
			closeOnce.Do(func() { _ = in.body.Close() })
		}
	}
	succeeded := false
	defer func() {
		if !succeeded {
			closeInputBody()
		}
	}()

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

	if in.expectContinue && in.onContinue != nil {
		if err := in.onContinue(); err != nil {
			return nil, fmt.Errorf("发送 100 Continue 失败：%w", err)
		}
	}

	outHeader := make(http.Header, len(in.headers))
	hop := hopByHopSet(in.headers)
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
		} else if _, skip := hop[name]; skip {
			continue
		}
		var (
			outVals []string
			rerr    error
		)
		if name == "authorization" {
			outVals, rerr = replaceAuthorizationValues(values, candidates, matcher, replaced)
		} else {
			outVals, rerr = replaceValues(values, headerPairs(candidates, name), matcher, replaced)
		}
		if rerr != nil {
			return nil, fmt.Errorf("替换请求头 %s 失败：%w", name, rerr)
		}
		canonical := http.CanonicalHeaderKey(rawName)
		outHeader[canonical] = append(outHeader[canonical], outVals...)
	}

	// Records the full Base64 string sent upstream so the response cleaner can also remove it.
	if !unsafe && len(candidates) > 0 {
		for i, v := range outHeader["Authorization"] {
			newV, changed, berr := matcher.ReplaceBasicAuthorization(v, decodedPath, replaced)
			if berr != nil {
				return nil, fmt.Errorf("替换 Authorization 凭据失败：%w", berr)
			}
			if changed {
				outHeader["Authorization"][i] = newV
			}
		}
	}

	rawQuery, rawPath := in.rawQuery, in.rawPath
	if !unsafe && len(candidates) > 0 {
		if rawQuery, err = replaceQuery(rawQuery, candidates, matcher, replaced); err != nil {
			return nil, fmt.Errorf("替换查询参数失败：%w", err)
		}
		var pathPairs []vault.ReplacePair
		for _, c := range candidates {
			if c.AllowsPathPlacement() {
				pathPairs = append(pathPairs, c.PathPair())
			}
		}
		if len(pathPairs) > 0 {
			newPath, rerr := matcher.ReplaceBytes([]byte(rawPath), pathPairs, replaced)
			if rerr != nil {
				return nil, fmt.Errorf("替换路径凭据失败：%w", rerr)
			}
			rawPath = string(newPath)
		}
	}
	outDecodedPath, err := decodeRawPath(rawPath)
	if err != nil {
		return nil, err
	}
	upstreamScheme := "http"
	if in.scheme == vault.SchemeHTTPS {
		upstreamScheme = "https"
	}
	u := &url.URL{Scheme: upstreamScheme, Host: in.normHost, RawQuery: rawQuery, Path: outDecodedPath}
	if rawPath != "*" {
		u.RawPath = rawPath
	}
	if matcher.HasCleanCandidates() {
		convergeAcceptEncoding(outHeader)
	}

	outReq := (&http.Request{Method: in.method, URL: u, Host: in.host, Header: outHeader}).WithContext(ctx)
	plan := &upstreamPlan{outReq: outReq, host: in.normHost, replaced: replaced, upgrade: in.upgrade, cleanup: closeInputBody}

	hasBody := in.body != nil && (in.chunked || in.contentLength < 0 || in.contentLength > 0)
	if !hasBody {
		if len(in.trailer) > 0 && in.body != nil {
			if _, rerr := io.Copy(io.Discard, io.LimitReader(in.body, 64<<10)); rerr != nil {
				return nil, newHTTPError(http.StatusBadRequest, "读取请求拖车失败：%v", rerr)
			}
			plan.bodyDone.Store(true)
			closeInputBody()
			outTrailer, terr := rewriteTrailerValues(in.trailer, matcher, candidates, unsafe, replaced)
			if terr != nil {
				return nil, fmt.Errorf("替换请求拖车失败：%w", terr)
			}
			outReq.Trailer = outTrailer
			outReq.Body = io.NopCloser(bytes.NewReader(nil))
			outReq.ContentLength = -1
		} else {
			plan.bodyDone.Store(true)
			outReq.Body = http.NoBody
			outReq.ContentLength = 0
			closeInputBody()
		}
	} else {
		coding, codingOK := parseContentEncoding(outHeader)
		var pairs []vault.ReplacePair
		if !unsafe && len(candidates) > 0 {
			ct := in.headers.Get("Content-Type")
			for _, c := range candidates {
				if c.AllowsBody() {
					if pair, ok := c.BodyPair(ct); ok {
						pairs = append(pairs, pair)
					}
				}
			}
		}
		if !codingOK || len(pairs) == 0 {
			outReq.ContentLength = in.contentLength
			if in.chunked {
				outReq.ContentLength = -1
			}
			onEOF := func() error { plan.bodyDone.Store(true); return nil }
			if len(in.trailer) > 0 {
				potential, perr := buildStreamingPotential(matcher, candidates, unsafe, nil, in.trailer)
				if perr != nil {
					return nil, perr
				}
				plan.potential = potential
				outTrailer := emptyTrailerMap(in.trailer)
				outReq.Trailer = outTrailer
				onEOF = func() error {
					plan.bodyDone.Store(true)
					vals, terr := rewriteTrailerValues(in.trailer, matcher, candidates, unsafe, replaced)
					if terr != nil {
						return terr
					}
					maps.Copy(outTrailer, vals)
					return nil
				}
			}
			outReq.Body = &eofHookReadCloser{rc: in.body, onEOF: onEOF}
		} else {
			var source io.Reader = in.body
			bufferedSmall := false
			if coding == codingIdentity && !in.chunked && len(in.trailer) == 0 &&
				in.contentLength >= 0 && in.contentLength <= int64(s.maxSmallBody) {
				data, rerr := io.ReadAll(io.LimitReader(in.body, int64(s.maxSmallBody)+1))
				if rerr != nil {
					return nil, newHTTPError(http.StatusBadRequest, "读取请求正文失败：%v", rerr)
				}
				if len(data) <= s.maxSmallBody {
					plan.bodyDone.Store(true)
					closeInputBody()
					replacedBody, rerr := matcher.ReplaceBytes(data, pairs, replaced)
					if rerr != nil {
						return nil, fmt.Errorf("替换请求正文失败：%w", rerr)
					}
					outReq.Body = io.NopCloser(bytes.NewReader(replacedBody))
					outReq.ContentLength = int64(len(replacedBody))
					if !bytes.Equal(data, replacedBody) {
						outHeader.Del("Content-MD5")
						outHeader.Del("Content-Digest")
					}
					bufferedSmall = true
				} else {
					source = io.MultiReader(bytes.NewReader(data), in.body)
				}
			}
			if !bufferedSmall {
				potential, perr := buildStreamingPotential(matcher, candidates, unsafe, pairs, in.trailer)
				if perr != nil {
					return nil, perr
				}
				plan.potential = potential
				prepareStreamingBody(in, plan, matcher, candidates, unsafe, pairs, coding, source)
			}
		}
	}

	key := upstreamKey{addr: dst.Addr().Unmap(), port: dst.Port(), sni: in.sni, host: in.normHost}
	plan.transport = s.pool.get(key, in.scheme == vault.SchemeHTTP || in.upgrade)
	succeeded = true
	return plan, nil
}

func buildStreamingPotential(matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, bodyPairs []vault.ReplacePair, trailer http.Header) (*vault.ReplacedSet, error) {
	potential := matcher.NewReplacedSet()
	if err := potential.RecordPotentialPairs(bodyPairs); err != nil {
		return nil, fmt.Errorf("记录潜在替换凭据失败：%w", err)
	}
	if !unsafe && len(candidates) > 0 {
		for k := range trailer {
			if err := potential.RecordPotentialPairs(headerPairs(candidates, strings.ToLower(k))); err != nil {
				return nil, fmt.Errorf("记录潜在拖车替换凭据失败：%w", err)
			}
		}
	}
	return potential, nil
}

func prepareStreamingBody(in *incomingRequest, plan *upstreamPlan, matcher *vault.Matcher, candidates []vault.Candidate, unsafe bool, pairs []vault.ReplacePair, coding contentCoding, source io.Reader) {
	outReq := plan.outReq
	outReq.ContentLength = -1
	outReq.Header.Del("Content-MD5")
	outReq.Header.Del("Content-Digest")

	pr, pw := io.Pipe()
	var trailerCh chan http.Header
	if len(in.trailer) > 0 {
		outTrailer := emptyTrailerMap(in.trailer)
		trailerCh = make(chan http.Header, 1)
		outReq.Trailer = outTrailer
		outReq.Body = &eofHookReadCloser{
			rc: pr,
			onEOF: func() error {
				select {
				case vals := <-trailerCh:
					maps.Copy(outTrailer, vals)
				default:
				}
				return nil
			},
		}
	} else {
		outReq.Body = pr
	}

	go func() {
		decodeCloser := func() error { return nil }
		fail := func(e error) {
			_ = decodeCloser()
			_ = pw.CloseWithError(e)
			plan.cleanup()
		}
		decoded, closer, deflateFmt, err := newCodingDecoder(source, coding)
		if err != nil {
			fail(err)
			return
		}
		decodeCloser = closer
		encoder, err := newEncodingWriter(pw, coding, deflateFmt)
		if err != nil {
			fail(err)
			return
		}
		replacer, err := matcher.NewStreamReplacer(encoder, pairs, plan.replaced)
		if err != nil {
			fail(err)
			return
		}
		if err := copyRawBody(replacer, decoded, encoder.Flush); err != nil {
			fail(err)
			return
		}
		drained, derr := drainCompressedTail(source, coding)
		if derr != nil {
			fail(derr)
			return
		}
		if drained {
			plan.bodyDone.Store(true)
		}
		for _, fn := range []func() error{replacer.Flush, encoder.Flush, encoder.Close, decodeCloser} {
			if err := fn(); err != nil {
				fail(err)
				return
			}
		}
		if trailerCh != nil {
			vals, terr := rewriteTrailerValues(in.trailer, matcher, candidates, unsafe, plan.replaced)
			if terr != nil {
				fail(terr)
				return
			}
			trailerCh <- vals
		}
		plan.cleanup()
		_ = pw.Close()
	}()
}
