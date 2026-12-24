package proto

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"slices"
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
	return method != http.MethodHead &&
		(status < 100 || status >= 200) &&
		status != http.StatusNoContent &&
		status != http.StatusNotModified
}

func writeH1ResponseHead(bw *bufio.Writer, status int, headers http.Header) error {
	text := http.StatusText(status)
	if text == "" {
		text = "Status"
	}
	if _, err := fmt.Fprintf(bw, "HTTP/1.1 %d %s\r\n", status, text); err != nil {
		return err
	}
	if err := writeSortedHeaders(bw, headers, true); err != nil {
		return err
	}
	_, err := bw.WriteString("\r\n")
	return err
}

func copyFlushing(dst io.Writer, src io.Reader, buf []byte, flush func() error) error {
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

func copyRawBody(dst io.Writer, src io.Reader, flush func() error) error {
	bp := copyBufPool.Get().(*[]byte)
	defer copyBufPool.Put(bp)
	return copyFlushing(dst, src, *bp, flush)
}

func cleanValues(vv []string, replaced *vault.ReplacedSet) ([]string, error) {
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
	return vals, nil
}

func cleanHeaderValues(src http.Header, replaced *vault.ReplacedSet) (http.Header, error) {
	if len(src) == 0 {
		return nil, nil
	}
	out := make(http.Header, len(src))
	for k, vv := range src {
		vals, err := cleanValues(vv, replaced)
		if err != nil {
			return nil, err
		}
		out[k] = vals
	}
	return out, nil
}

func prepareResponseHeaders(src http.Header, replaced *vault.ReplacedSet, cleaning, keepUpgrade, keepCL bool) (http.Header, error) {
	hop := hopByHopSet(src)
	out := make(http.Header, len(src))
	for k, vv := range src {
		lower := strings.ToLower(k)
		if lower == "transfer-encoding" || lower == "trailer" {
			continue
		}
		if lower == "content-length" {
			if keepCL {
				out["Content-Length"] = slices.Clone(vv)
			}
			continue
		}
		if cleaning && (lower == "content-md5" || lower == "content-digest") {
			continue
		}
		if !(keepUpgrade && (lower == "connection" || lower == "upgrade")) {
			if _, skip := hop[lower]; skip {
				continue
			}
		}
		vals := vv
		if cleaning {
			var err error
			if vals, err = cleanValues(vv, replaced); err != nil {
				return nil, err
			}
		} else {
			vals = slices.Clone(vv)
		}
		key := http.CanonicalHeaderKey(k)
		out[key] = append(out[key], vals...)
	}
	return out, nil
}

type upstreamExchange struct {
	server      *Server
	plan        *upstreamPlan
	resp        *http.Response
	coding      contentCoding
	bodyAllowed bool
	cleaning    bool
}

func (ex *upstreamExchange) close() {
	ex.server.auditReplaced(ex.plan.host, ex.plan.replaced)
	_ = ex.resp.Body.Close()
	ex.plan.cleanup()
}

func (s *Server) executeUpstream(ctx context.Context, dst Addr, in *incomingRequest) (*upstreamExchange, int) {
	plan, errStatus := s.buildUpstreamRequest(ctx, dst, in)
	if errStatus != 0 {
		return nil, errStatus
	}
	s.auditReplaced(plan.host, plan.replaced)
	resp, err := plan.transport.RoundTrip(plan.outReq)
	if err != nil {
		plan.cleanup()
		return nil, http.StatusBadGateway
	}
	s.auditReplaced(plan.host, plan.replaced)
	if resp.StatusCode == http.StatusSwitchingProtocols {
		if !plan.upgrade {
			_ = resp.Body.Close()
			plan.cleanup()
			return nil, http.StatusBadGateway
		}
		return &upstreamExchange{server: s, plan: plan, resp: resp}, 0
	}
	coding, codingOK := parseContentEncoding(resp.Header)
	bodyAllowed := responseBodyAllowed(in.method, resp.StatusCode)
	cleaning := plan.replaced.HasCleanable() || plan.potential.HasCleanable()
	if bodyAllowed && cleaning && !codingOK {
		_ = resp.Body.Close()
		plan.cleanup()
		return nil, http.StatusBadGateway
	}
	return &upstreamExchange{server: s, plan: plan, resp: resp, coding: coding, bodyAllowed: bodyAllowed, cleaning: cleaning}, 0
}

func (s *Server) writeResponseBody(dst io.Writer, flush func() error, ex *upstreamExchange, cancelReq context.CancelFunc) (http.Header, error) {
	if !ex.cleaning {
		if err := copyRawBody(dst, ex.resp.Body, flush); err != nil {
			return nil, err
		}
		return ex.resp.Trailer, nil
	}
	isSSE := isSSEContentType(ex.resp.Header.Get("Content-Type"))
	if err := s.streamCleanedBody(dst, flush, ex.resp.Body, ex.coding, isSSE, ex.plan.replaced, ex.plan.potential); err != nil {
		cancelReq()
		return nil, err
	}
	return cleanHeaderValues(ex.resp.Trailer, ex.plan.replaced)
}

func (s *Server) handleH1Request(parentCtx context.Context, conn net.Conn, br *bufio.Reader, bw *bufio.Writer, req *http.Request, rawInfo *rawRequestHeader, params connParams, dst Addr) (h1Result, error) {
	if req.Method == http.MethodConnect {
		writeH1Error(bw, http.StatusBadRequest)
		return h1Result{}, nil
	}
	expectContinue := false
	if len(req.Header.Values("Expect")) > 0 {
		tokens := headerTokens(req.Header, "Expect")
		if _, ok := tokens["100-continue"]; len(tokens) != 1 || !ok {
			writeH1Error(bw, http.StatusExpectationFailed)
			return h1Result{}, nil
		}
		expectContinue = true
	}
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
	ex, errStatus := s.executeUpstream(reqCtx, dst, &incomingRequest{
		scheme: params.scheme, sni: params.sni,
		host: rawInfo.host, normHost: rawInfo.normHost,
		method: req.Method, rawPath: rawInfo.rawPath, rawQuery: rawInfo.rawQuery,
		headers: req.Header, contentLength: req.ContentLength,
		chunked: len(req.TransferEncoding) > 0,
		body:    &deadlineReadCloser{rc: req.Body, conn: conn, timeout: defaultIdleTimeout},
		trailer: req.Trailer, upgrade: isUpgradeRequest(req.Header),
		onContinue: onContinue, expectContinue: expectContinue,
	})
	if errStatus != 0 {
		writeH1Error(bw, errStatus)
		return h1Result{}, nil
	}
	defer ex.close()

	if ex.resp.StatusCode == http.StatusSwitchingProtocols {
		return s.handleH1Upgrade(parentCtx, conn, br, bw, ex.resp, ex.plan)
	}
	outHeaders, err := prepareResponseHeaders(ex.resp.Header, ex.plan.replaced, ex.cleaning, false, !ex.cleaning && !ex.bodyAllowed)
	if err != nil {
		return h1Result{}, err
	}
	chunkedFraming := false
	if ex.bodyAllowed {
		if !ex.cleaning && ex.resp.ContentLength >= 0 && len(ex.resp.Trailer) == 0 {
			outHeaders.Set("Content-Length", strconv.FormatInt(ex.resp.ContentLength, 10))
		} else {
			chunkedFraming = true
			outHeaders.Set("Transfer-Encoding", "chunked")
		}
		if len(ex.resp.Trailer) > 0 {
			outHeaders.Set("Trailer", strings.Join(slices.Sorted(maps.Keys(ex.resp.Trailer)), ", "))
		}
	}
	if req.Close {
		outHeaders.Set("Connection", "close")
	}
	if err := writeH1ResponseHead(bw, ex.resp.StatusCode, outHeaders); err != nil {
		return h1Result{}, err
	}
	if err := bw.Flush(); err != nil {
		return h1Result{}, err
	}
	if ex.bodyAllowed {
		var bodyDst io.Writer = bw
		var cw io.WriteCloser
		if chunkedFraming {
			cw = httputil.NewChunkedWriter(bw)
			bodyDst = cw
		}
		trailers, err := s.writeResponseBody(bodyDst, bw.Flush, ex, cancelReq)
		if err != nil {
			return h1Result{}, err
		}
		if cw != nil {
			if err := cw.Close(); err != nil {
				return h1Result{}, err
			}
			if err := writeSortedHeaders(bw, trailers, false); err != nil {
				return h1Result{}, err
			}
			if _, err := bw.WriteString("\r\n"); err != nil {
				return h1Result{}, err
			}
		}
		if err := bw.Flush(); err != nil {
			return h1Result{}, err
		}
	}
	return h1Result{keepAlive: !req.Close && ex.plan.bodyDone.Load()}, nil
}

func (s *Server) handleH1Upgrade(ctx context.Context, conn net.Conn, br *bufio.Reader, bw *bufio.Writer, resp *http.Response, plan *upstreamPlan) (h1Result, error) {
	up, ok := resp.Body.(io.ReadWriteCloser)
	if !ok {
		writeH1Error(bw, http.StatusBadGateway)
		return h1Result{}, nil
	}
	outHeaders, err := prepareResponseHeaders(resp.Header, plan.replaced, plan.replaced.HasCleanable(), true, false)
	if err != nil {
		return h1Result{}, err
	}
	if err := writeH1ResponseHead(bw, resp.StatusCode, outHeaders); err != nil {
		return h1Result{}, err
	}
	if err := bw.Flush(); err != nil {
		return h1Result{}, err
	}
	if err := relayConns(ctx, conn, br, up); err != nil {
		return h1Result{}, err
	}
	return h1Result{hijacked: true}, nil
}

func drainResponseTail(src io.Reader, coding contentCoding) error {
	drained, err := drainCompressedTail(src, coding)
	if err != nil {
		return err
	}
	if !drained {
		return errors.New("压缩响应末尾存在过多未消费数据")
	}
	return nil
}

func (s *Server) streamCleanedBody(dst io.Writer, flush func() error, src io.Reader, coding contentCoding, isSSE bool, replaced, potential *vault.ReplacedSet) error {
	if flush == nil {
		flush = func() error { return nil }
	}
	decoded, closeDecoder, deflateFmt, err := newCodingDecoder(src, coding)
	if err != nil {
		return err
	}
	closed := false
	defer func() {
		if !closed {
			_ = closeDecoder()
		}
	}()
	encoder, err := newEncodingWriter(dst, coding, deflateFmt)
	if err != nil {
		return err
	}
	cleaner, err := vault.NewCleanerWithPotential(encoder, replaced, potential)
	if err != nil {
		return err
	}
	push := func() error {
		if err := encoder.Flush(); err != nil {
			return err
		}
		return flush()
	}
	if isSSE {
		// Bounded memory while still matching long credentials across reads.
		br := bufio.NewReaderSize(decoded, max(32*1024, defaultMaxSSEEventSize))
		for blank := true; ; {
			frag, rerr := br.ReadSlice('\n')
			if len(frag) > 0 {
				if _, werr := cleaner.Write(frag); werr != nil {
					return werr
				}
				if blank && slices.ContainsFunc(frag, func(b byte) bool { return b != '\r' && b != '\n' }) {
					blank = false
				}
				if perr := push(); perr != nil {
					return perr
				}
			}
			if errors.Is(rerr, bufio.ErrBufferFull) {
				continue
			}
			if rerr != nil && !errors.Is(rerr, io.EOF) {
				return rerr
			}
			if len(frag) > 0 && frag[len(frag)-1] == '\n' {
				if blank {
					if err := drainResponseTail(src, coding); err != nil {
						return err
					}
					if err := cleaner.Flush(); err != nil {
						return err
					}
					if err := push(); err != nil {
						return err
					}
				}
				blank = true
			}
			if errors.Is(rerr, io.EOF) {
				break
			}
		}
	} else if err := copyFlushing(cleaner, decoded, make([]byte, cleaner.BufferSize()), push); err != nil {
		return err
	}
	if err := drainResponseTail(src, coding); err != nil {
		return err
	}
	for _, fn := range []func() error{cleaner.Flush, encoder.Flush, encoder.Close} {
		if err := fn(); err != nil {
			return err
		}
	}
	closed = true
	if err := closeDecoder(); err != nil {
		return err
	}
	return flush()
}
