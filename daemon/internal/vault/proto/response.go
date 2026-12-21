package proto

import (
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"

	"bearbot/daemon/internal/vault"
)

var copyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32*1024)
		return &b
	},
}

func responseBodyAllowed(method string, status int) bool {
	if method == http.MethodHead {
		return false
	}
	if status >= 100 && status < 200 {
		return false
	}
	if status == http.StatusNoContent || status == http.StatusNotModified {
		return false
	}
	return true
}

func writeH1ResponseHead(bw *bufio.Writer, status int, headers http.Header) error {
	text := http.StatusText(status)
	if text == "" {
		text = "Status"
	}
	if _, err := fmt.Fprintf(bw, "HTTP/1.1 %d %s\r\n", status, text); err != nil {
		return err
	}
	keys := make([]string, 0, len(headers))
	for k := range headers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		for _, v := range headers[k] {
			if strings.ContainsAny(v, "\r\n") {
				return fmt.Errorf("响应头 %s 包含非法换行", k)
			}
			if _, err := fmt.Fprintf(bw, "%s: %s\r\n", k, v); err != nil {
				return err
			}
		}
	}
	_, err := bw.WriteString("\r\n")
	return err
}

func copyRawBody(dst io.Writer, src io.Reader, flush func() error) error {
	bp := copyBufPool.Get().(*[]byte)
	buf := *bp
	defer copyBufPool.Put(bp)
	for {
		n, rerr := src.Read(buf)
		if n > 0 {
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
			if flush != nil {
				if ferr := flush(); ferr != nil {
					return ferr
				}
			}
		}
		if errors.Is(rerr, io.EOF) {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

func cleanHeaderValues(src http.Header, replaced *vault.ReplacedSet) (http.Header, error) {
	if len(src) == 0 {
		return nil, nil
	}
	out := make(http.Header, len(src))
	for k, vv := range src {
		vals := make([]string, 0, len(vv))
		for _, v := range vv {
			if replaced != nil && !replaced.Empty() {
				cv, err := vault.CleanBytes([]byte(v), replaced)
				if err != nil {
					return nil, err
				}
				v = string(cv)
			}
			vals = append(vals, v)
		}
		out[k] = vals
	}
	return out, nil
}

func cleanTrailers(trailers http.Header, replaced *vault.ReplacedSet) (http.Header, error) {
	if len(trailers) == 0 {
		return nil, nil
	}
	return cleanHeaderValues(trailers, replaced)
}

func responseHopHeaders(h http.Header) map[string]struct{} {
	out := map[string]struct{}{
		"connection":          {},
		"keep-alive":          {},
		"proxy-authenticate":  {},
		"proxy-authorization": {},
		"proxy-connection":    {},
		"te":                  {},
		"trailer":             {},
		"transfer-encoding":   {},
		"upgrade":             {},
	}
	for _, v := range h.Values("Connection") {
		for _, part := range strings.Split(v, ",") {
			t := strings.ToLower(strings.TrimSpace(part))
			if t != "" {
				out[t] = struct{}{}
			}
		}
	}
	return out
}

func (s *Server) handleH1Request(parentCtx context.Context, conn net.Conn, br *bufio.Reader, bw *bufio.Writer, req *http.Request, rawInfo *rawRequestHeader, params connParams, dst Addr) (h1Result, error) {
	if req.Method == http.MethodConnect {
		writeH1Error(bw, http.StatusBadRequest)
		return h1Result{}, nil
	}
	expectContinue := false
	if vals := req.Header.Values("Expect"); len(vals) > 0 {
		tokens := headerTokens(req.Header, "Expect")
		if len(tokens) != 1 {
			writeH1Error(bw, http.StatusExpectationFailed)
			return h1Result{}, nil
		}
		if _, ok := tokens["100-continue"]; !ok {
			writeH1Error(bw, http.StatusExpectationFailed)
			return h1Result{}, nil
		}
		expectContinue = true
	}
	upgrade := isUpgradeRequest(req.Header)
	continueSent := false
	onContinue := func() error {
		if continueSent {
			return nil
		}
		continueSent = true
		if _, err := bw.WriteString("HTTP/1.1 100 Continue\r\n\r\n"); err != nil {
			return err
		}
		return bw.Flush()
	}
	reqCtx, cancelReq := context.WithCancel(parentCtx)
	defer cancelReq()
	scheme := params.scheme
	in := &incomingRequest{
		ctx:            reqCtx,
		scheme:         scheme,
		sni:            params.sni,
		host:           rawInfo.host,
		normHost:       rawInfo.normHost,
		method:         req.Method,
		rawPath:        rawInfo.rawPath,
		rawQuery:       rawInfo.rawQuery,
		headers:        req.Header,
		contentLength:  req.ContentLength,
		chunked:        len(req.TransferEncoding) > 0,
		body:           &deadlineReadCloser{rc: req.Body, conn: conn, timeout: s.idleTimeout},
		trailer:        req.Trailer,
		upgrade:        upgrade,
		onContinue:     onContinue,
		expectContinue: expectContinue,
	}
	plan, err := s.buildUpstreamRequest(reqCtx, dst, in)
	if err != nil {
		status := statusFromError(err, http.StatusInternalServerError)
		writeH1Error(bw, status)
		return h1Result{}, nil
	}
	defer plan.runCleanup()

	resp, err := plan.transport.RoundTrip(plan.outReq)
	if err != nil {
		writeH1Error(bw, http.StatusBadGateway)
		return h1Result{}, nil
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusSwitchingProtocols {
		if !plan.upgrade {
			writeH1Error(bw, http.StatusBadGateway)
			return h1Result{}, nil
		}
		return s.handleH1Upgrade(parentCtx, conn, br, bw, resp, plan)
	}

	coding, codingOK := parseContentEncoding(resp.Header)
	bodyAllowed := responseBodyAllowed(req.Method, resp.StatusCode)
	cleaning := !plan.replaced.Empty() || !plan.potential.Empty()
	if bodyAllowed && cleaning && !codingOK {
		writeH1Error(bw, http.StatusBadGateway)
		return h1Result{}, nil
	}
	hop := responseHopHeaders(resp.Header)

	outHeaders := make(http.Header)
	for k, vv := range resp.Header {
		lower := strings.ToLower(k)
		if _, hopHdr := hop[lower]; hopHdr {
			continue
		}
		if lower == "content-length" || lower == "content-md5" || lower == "content-digest" || lower == "transfer-encoding" || lower == "trailer" {
			continue
		}
		vals := make([]string, 0, len(vv))
		for _, v := range vv {
			if cleaning {
				cv, cerr := vault.CleanBytes([]byte(v), plan.replaced)
				if cerr != nil {
					return h1Result{}, cerr
				}
				v = string(cv)
			}
			vals = append(vals, v)
		}
		outHeaders[http.CanonicalHeaderKey(k)] = append(outHeaders[http.CanonicalHeaderKey(k)], vals...)
	}
	if !cleaning {
		if cl := resp.Header.Values("Content-Length"); len(cl) > 0 && !bodyAllowed {
			outHeaders["Content-Length"] = append([]string(nil), cl...)
		}
		for _, extra := range []string{"Content-MD5", "Content-Digest"} {
			if vv := resp.Header.Values(extra); len(vv) > 0 {
				outHeaders[http.CanonicalHeaderKey(extra)] = append([]string(nil), vv...)
			}
		}
	}

	chunkedFraming := false
	fixedLen := int64(-1)
	trailers := resp.Trailer
	if bodyAllowed {
		if !cleaning && resp.ContentLength >= 0 && len(trailers) == 0 {
			fixedLen = resp.ContentLength
			outHeaders.Set("Content-Length", strconv.FormatInt(fixedLen, 10))
		} else {
			chunkedFraming = true
		}
		if len(trailers) > 0 {
			if !chunkedFraming {
				chunkedFraming = true
				fixedLen = -1
				deleteHeaderCI(outHeaders, "Content-Length")
			}
			keys := make([]string, 0, len(trailers))
			for k := range trailers {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			outHeaders.Set("Trailer", strings.Join(keys, ", "))
		}
		if chunkedFraming {
			outHeaders.Set("Transfer-Encoding", "chunked")
		}
	}

	keepAlive := !req.Close
	if req.Close {
		outHeaders.Set("Connection", "close")
	}
	if err := writeH1ResponseHead(bw, resp.StatusCode, outHeaders); err != nil {
		return h1Result{}, err
	}
	if err := bw.Flush(); err != nil {
		return h1Result{}, err
	}

	if !bodyAllowed {
		if !plan.bodyDone.isEOF() {
			keepAlive = false
		}
		return h1Result{keepAlive: keepAlive}, nil
	}

	if !cleaning {
		if chunkedFraming {
			cw := &chunkedWriter{w: bw}
			if err := copyRawBody(cw, resp.Body, cw.Flush); err != nil {
				return h1Result{}, err
			}
			if err := cw.finish(resp.Trailer); err != nil {
				return h1Result{}, err
			}
		} else {
			if err := copyRawBody(bw, resp.Body, bw.Flush); err != nil {
				return h1Result{}, err
			}
			if err := bw.Flush(); err != nil {
				return h1Result{}, err
			}
		}
		if !plan.bodyDone.isEOF() {
			keepAlive = false
		}
		return h1Result{keepAlive: keepAlive}, nil
	}

	cw := &chunkedWriter{w: bw}
	isSSE := isSSEContentType(getHeaderCI(resp.Header, "Content-Type"))
	if err := s.streamCleanedBody(cw, cw.Flush, resp.Body, coding, isSSE, plan.replaced, plan.potential); err != nil {
		cancelReq()
		return h1Result{}, err
	}
	cleanedTrailers, err := cleanTrailers(resp.Trailer, plan.replaced)
	if err != nil {
		return h1Result{}, err
	}
	if err := cw.finish(cleanedTrailers); err != nil {
		return h1Result{}, err
	}
	if !plan.bodyDone.isEOF() {
		keepAlive = false
	}
	return h1Result{keepAlive: keepAlive}, nil
}

func (s *Server) handleH1Upgrade(ctx context.Context, conn net.Conn, br *bufio.Reader, bw *bufio.Writer, resp *http.Response, plan *upstreamPlan) (h1Result, error) {
	up, ok := resp.Body.(io.ReadWriteCloser)
	if !ok {
		writeH1Error(bw, http.StatusBadGateway)
		return h1Result{}, nil
	}
	cleaning := !plan.replaced.Empty()
	outHeaders := make(http.Header)
	for k, vv := range resp.Header {
		lower := strings.ToLower(k)
		switch lower {
		case "content-length", "transfer-encoding":
			if cleaning {
				continue
			}
			continue
		case "content-md5", "content-digest":
			if cleaning {
				continue
			}
		}
		if lower != "connection" && lower != "upgrade" {
			hop := responseHopHeaders(resp.Header)
			if _, skip := hop[lower]; skip {
				continue
			}
		}
		vals := make([]string, 0, len(vv))
		for _, v := range vv {
			if cleaning {
				cv, err := vault.CleanBytes([]byte(v), plan.replaced)
				if err != nil {
					return h1Result{}, err
				}
				v = string(cv)
			}
			vals = append(vals, v)
		}
		outHeaders[http.CanonicalHeaderKey(k)] = append(outHeaders[http.CanonicalHeaderKey(k)], vals...)
	}
	if !cleaning {
		for _, extra := range []string{"Content-MD5", "Content-Digest"} {
			if vv := resp.Header.Values(extra); len(vv) > 0 {
				outHeaders[http.CanonicalHeaderKey(extra)] = append([]string(nil), vv...)
			}
		}
	}
	if err := writeH1ResponseHead(bw, resp.StatusCode, outHeaders); err != nil {
		return h1Result{}, err
	}
	if err := bw.Flush(); err != nil {
		return h1Result{}, err
	}
	if err := relayUpgrade(ctx, conn, br, up); err != nil {
		return h1Result{}, err
	}
	return h1Result{hijacked: true}, nil
}

func relayUpgrade(ctx context.Context, conn net.Conn, clientReader io.Reader, upstream io.ReadWriteCloser) error {
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
			_ = upstream.Close()
		case <-done:
		}
	}()
	errCh := make(chan error, 2)
	go func() {
		_, err := io.Copy(upstream, clientReader)
		if err == nil {
			if cw, ok := upstream.(closeWriter); ok {
				_ = cw.CloseWrite()
			}
		}
		errCh <- err
	}()
	go func() {
		_, err := io.Copy(conn, upstream)
		if err == nil {
			if cw, ok := conn.(closeWriter); ok {
				_ = cw.CloseWrite()
			}
		}
		errCh <- err
	}()
	err1 := <-errCh
	if err1 != nil {
		_ = conn.Close()
		_ = upstream.Close()
	}
	err2 := <-errCh
	if err1 != nil {
		return err1
	}
	return err2
}

func (s *Server) streamCleanedBody(dst io.Writer, flush func() error, src io.Reader, coding contentCoding, isSSE bool, replaced, potential *vault.ReplacedSet) error {
	if flush == nil {
		flush = func() error { return nil }
	}
	var decoded io.Reader = src
	var closeDecoder func() error = func() error { return nil }
	deflateFmt := deflateZlib
	switch coding {
	case codingIdentity:
	case codingGzip:
		gr, err := gzip.NewReader(src)
		if err != nil {
			return fmt.Errorf("解压 gzip 响应失败：%w", err)
		}
		decoded = gr
		closeDecoder = gr.Close
	case codingDeflate:
		dr, fmt, err := newDeflateDecoder(src)
		if err != nil {
			return err
		}
		decoded = dr
		deflateFmt = fmt
		closeDecoder = dr.Close
	default:
		return errors.New("不支持的响应 Content-Encoding")
	}
	encoder, err := newEncodingWriter(dst, coding, deflateFmt)
	if err != nil {
		_ = closeDecoder()
		return err
	}
	cleaner, err := vault.NewCleanerWithPotential(encoder, replaced, potential)
	if err != nil {
		_ = closeDecoder()
		return err
	}
	push := func() error {
		if err := encoder.Flush(); err != nil {
			return err
		}
		return flush()
	}
	if isSSE {
		// Stream SSE lines directly through the cleaner and flush the cleaner
		// only at event boundaries (blank lines). This keeps memory bounded and
		// still lets arbitrarily long credentials be matched across reads.
		bufSize := 32 * 1024
		if s.maxSSEEventSize > bufSize {
			bufSize = s.maxSSEEventSize
		}
		br := bufio.NewReaderSize(decoded, bufSize)
		blank := true
		for {
			frag, rerr := br.ReadSlice('\n')
			if len(frag) > 0 {
				if _, werr := cleaner.Write(frag); werr != nil {
					_ = closeDecoder()
					return werr
				}
				for _, b := range frag {
					if b != '\r' && b != '\n' {
						blank = false
						break
					}
				}
				if perr := push(); perr != nil {
					_ = closeDecoder()
					return perr
				}
			}
			if errors.Is(rerr, bufio.ErrBufferFull) {
				continue
			}
			if rerr != nil && !errors.Is(rerr, io.EOF) {
				_ = closeDecoder()
				return rerr
			}
			if len(frag) > 0 && frag[len(frag)-1] == '\n' {
				if blank {
					if coding != codingIdentity {
						const maxDrain = 64 << 10
						n, derr := io.Copy(io.Discard, io.LimitReader(src, maxDrain))
						if derr != nil {
							_ = closeDecoder()
							return derr
						}
						if n >= maxDrain {
							_ = closeDecoder()
							return errors.New("压缩响应末尾存在过多未消费数据")
						}
					}
					if err := cleaner.Flush(); err != nil {
						_ = closeDecoder()
						return err
					}
					if err := push(); err != nil {
						_ = closeDecoder()
						return err
					}
				}
				blank = true
			}
			if errors.Is(rerr, io.EOF) {
				break
			}
		}
	} else {
		buf := make([]byte, cleaner.BufferSize())
		for {
			n, rerr := decoded.Read(buf)
			if n > 0 {
				if _, werr := cleaner.Write(buf[:n]); werr != nil {
					_ = closeDecoder()
					return werr
				}
				if perr := push(); perr != nil {
					_ = closeDecoder()
					return perr
				}
			}
			if errors.Is(rerr, io.EOF) {
				break
			}
			if rerr != nil {
				_ = closeDecoder()
				return rerr
			}
		}
	}
	if coding != codingIdentity {
		const maxDrain = 64 << 10
		n, derr := io.Copy(io.Discard, io.LimitReader(src, maxDrain))
		if derr != nil {
			_ = closeDecoder()
			return derr
		}
		if n >= maxDrain {
			_ = closeDecoder()
			return errors.New("压缩响应末尾存在过多未消费数据")
		}
	}
	if err := cleaner.Flush(); err != nil {
		_ = closeDecoder()
		return err
	}
	if err := encoder.Flush(); err != nil {
		_ = closeDecoder()
		return err
	}
	if err := encoder.Close(); err != nil {
		_ = closeDecoder()
		return err
	}
	if err := closeDecoder(); err != nil {
		return err
	}
	return flush()
}
