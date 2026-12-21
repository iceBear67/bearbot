package proto

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net/http"
	"strings"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http2"
)

// serveH2 serves HTTP/2 on a TLS connection whose ALPN already negotiated h2
// (VAULT_DESIGN 6.3). TLS termination and ALPN selection happen in
// httpsHandler.Serve; golang.org/x/net/http2 handles frames and streams, and
// each stream runs handleH2Request with its own request context.
func (s *Server) serveH2(ctx context.Context, conn *tls.Conn, dst Addr, sni string) error {
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()

	srv := &http2.Server{
		IdleTimeout: s.idleTimeout,
	}
	srv.ServeConn(conn, &http2.ServeConnOpts{
		Context: ctx,
		BaseConfig: &http.Server{
			MaxHeaderBytes: s.maxHeaderBytes,
			IdleTimeout:    s.idleTimeout,
			ErrorLog:       log.New(io.Discard, "", 0),
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			s.handleH2Request(w, r, dst, sni)
		}),
	})
	return nil
}

func (s *Server) handleH2Request(w http.ResponseWriter, r *http.Request, dst Addr, sni string) {
	if r.ProtoMajor != 2 || r.Method == http.MethodConnect {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	normHost, err := vault.NormalizeHost(r.Host)
	if err != nil || normHost != sni {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var hostVals []string
	for k, vv := range r.Header {
		if strings.EqualFold(k, "Host") {
			hostVals = append(hostVals, vv...)
		}
	}
	if len(hostVals) > 1 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(hostVals) == 1 {
		h, herr := vault.NormalizeHost(hostVals[0])
		if herr != nil || h != normHost {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
	}
	rawPath, rawQuery := splitRawPathQuery(r.RequestURI)
	if rawPath == "" {
		rawPath = "/"
	}
	if rawPath != "*" && !strings.HasPrefix(rawPath, "/") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	total := len(r.Method) + len(r.RequestURI) + len(r.Host) + len(r.Proto)
	for k, vv := range r.Header {
		if !validHTTPToken(k) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		total += len(k)
		for _, v := range vv {
			if !validHeaderValue(v) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			total += len(v)
		}
	}
	if total > s.maxHeaderBytes {
		w.WriteHeader(http.StatusRequestHeaderFieldsTooLarge)
		return
	}
	if len(r.Header.Values("Transfer-Encoding")) > 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(r.Header.Values("Upgrade")) > 0 || len(r.Header.Values("Connection")) > 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(r.Header.Values("Expect")) > 0 {
		w.WriteHeader(http.StatusExpectationFailed)
		return
	}

	reqCtx, cancelReq := context.WithCancel(r.Context())
	defer cancelReq()
	in := &incomingRequest{
		ctx:           reqCtx,
		scheme:        vault.SchemeHTTPS,
		sni:           sni,
		host:          r.Host,
		normHost:      normHost,
		method:        r.Method,
		rawPath:       rawPath,
		rawQuery:      rawQuery,
		headers:       r.Header,
		contentLength: r.ContentLength,
		chunked:       false,
		body:          r.Body,
		trailer:       r.Trailer,
		upgrade:       false,
	}
	plan, err := s.buildUpstreamRequest(reqCtx, dst, in)
	if err != nil {
		w.WriteHeader(statusFromError(err, http.StatusInternalServerError))
		return
	}
	defer plan.runCleanup()

	resp, err := plan.transport.RoundTrip(plan.outReq)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusSwitchingProtocols {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	coding, codingOK := parseContentEncoding(resp.Header)
	bodyAllowed := responseBodyAllowed(r.Method, resp.StatusCode)
	cleaning := !plan.replaced.Empty() || !plan.potential.Empty()
	if bodyAllowed && cleaning && !codingOK {
		w.WriteHeader(http.StatusBadGateway)
		return
	}

	hop := responseHopHeaders(resp.Header)
	for k, vv := range resp.Header {
		lower := strings.ToLower(k)
		if _, hopHdr := hop[lower]; hopHdr {
			continue
		}
		switch lower {
		case "transfer-encoding", "trailer":
			continue
		case "content-length":
			if cleaning {
				continue
			}
			w.Header()["Content-Length"] = append([]string(nil), vv...)
			continue
		case "content-md5", "content-digest":
			if cleaning {
				continue
			}
		}
		vals := make([]string, 0, len(vv))
		for _, v := range vv {
			if cleaning {
				cv, cerr := vault.CleanBytes([]byte(v), plan.replaced)
				if cerr != nil {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				v = string(cv)
			}
			vals = append(vals, v)
		}
		key := http.CanonicalHeaderKey(k)
		w.Header()[key] = append(w.Header()[key], vals...)
	}
	w.WriteHeader(resp.StatusCode)
	if !bodyAllowed {
		return
	}
	flusher, _ := w.(http.Flusher)
	flush := func() error {
		if flusher != nil {
			flusher.Flush()
		}
		return nil
	}
	if cleaning {
		isSSE := isSSEContentType(getHeaderCI(resp.Header, "Content-Type"))
		if err := s.streamCleanedBody(w, flush, resp.Body, coding, isSSE, plan.replaced, plan.potential); err != nil {
			cancelReq()
			panic(http.ErrAbortHandler)
		}
		if len(resp.Trailer) > 0 {
			trailers, terr := cleanTrailers(resp.Trailer, plan.replaced)
			if terr != nil {
				panic(http.ErrAbortHandler)
			}
			for k, vv := range trailers {
				for _, v := range vv {
					w.Header().Add(http.TrailerPrefix+k, v)
				}
			}
		}
		return
	}
	if err := copyRawBody(w, resp.Body, flush); err != nil {
		panic(http.ErrAbortHandler)
	}
	for k, vv := range resp.Trailer {
		for _, v := range vv {
			w.Header().Add(http.TrailerPrefix+k, v)
		}
	}
}
