package proto

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net/http"
	"strings"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http/httpguts"
	"golang.org/x/net/http2"
)

func (s *Server) serveH2(ctx context.Context, conn *tls.Conn, dst Addr, sni string) error {
	defer context.AfterFunc(ctx, func() { _ = conn.Close() })()
	srv := &http2.Server{IdleTimeout: s.idleTimeout}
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

func validateH2Request(r *http.Request, sni string, maxHeaderBytes int) (normHost, rawPath, rawQuery string, status int) {
	if r.ProtoMajor != 2 || r.Method == http.MethodConnect {
		return "", "", "", http.StatusBadRequest
	}
	normHost, err := vault.NormalizeHost(r.Host)
	if err != nil || normHost != sni {
		return "", "", "", http.StatusBadRequest
	}
	var hostVals []string
	total := len(r.Method) + len(r.RequestURI) + len(r.Host) + len(r.Proto)
	for k, vv := range r.Header {
		if !httpguts.ValidHeaderFieldName(k) {
			return "", "", "", http.StatusBadRequest
		}
		if strings.EqualFold(k, "Host") {
			hostVals = append(hostVals, vv...)
		}
		total += len(k)
		for _, v := range vv {
			if !httpguts.ValidHeaderFieldValue(v) {
				return "", "", "", http.StatusBadRequest
			}
			total += len(v)
		}
	}
	if total > maxHeaderBytes {
		return "", "", "", http.StatusRequestHeaderFieldsTooLarge
	}
	if len(hostVals) > 1 {
		return "", "", "", http.StatusBadRequest
	}
	if len(hostVals) == 1 {
		if h, herr := vault.NormalizeHost(hostVals[0]); herr != nil || h != normHost {
			return "", "", "", http.StatusBadRequest
		}
	}
	rawPath, rawQuery, _ = strings.Cut(r.RequestURI, "?")
	if rawPath == "" {
		rawPath = "/"
	}
	if (rawPath != "*" && !strings.HasPrefix(rawPath, "/")) ||
		len(r.Header.Values("Transfer-Encoding")) > 0 ||
		len(r.Header.Values("Upgrade")) > 0 ||
		len(r.Header.Values("Connection")) > 0 {
		return "", "", "", http.StatusBadRequest
	}
	if len(r.Header.Values("Expect")) > 0 {
		return "", "", "", http.StatusExpectationFailed
	}
	return normHost, rawPath, rawQuery, 0
}

func (s *Server) handleH2Request(w http.ResponseWriter, r *http.Request, dst Addr, sni string) {
	normHost, rawPath, rawQuery, badStatus := validateH2Request(r, sni, s.maxHeaderBytes)
	if badStatus != 0 {
		w.WriteHeader(badStatus)
		return
	}

	reqCtx, cancelReq := context.WithCancel(r.Context())
	defer cancelReq()
	ex, errStatus := s.executeUpstream(reqCtx, dst, &incomingRequest{
		scheme: vault.SchemeHTTPS, sni: sni,
		host: r.Host, normHost: normHost, method: r.Method,
		rawPath: rawPath, rawQuery: rawQuery, headers: r.Header,
		contentLength: r.ContentLength, body: r.Body, trailer: r.Trailer,
	})
	if errStatus != 0 {
		w.WriteHeader(errStatus)
		return
	}
	defer ex.close()

	outHeaders, err := prepareResponseHeaders(ex.resp.Header, ex.plan.replaced, ex.cleaning, false, !ex.cleaning)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	for k, vv := range outHeaders {
		w.Header()[k] = append(w.Header()[k], vv...)
	}
	w.WriteHeader(ex.resp.StatusCode)
	if !ex.bodyAllowed {
		return
	}
	var flush func() error
	if flusher, ok := w.(http.Flusher); ok {
		flush = func() error { flusher.Flush(); return nil }
	}
	trailers, err := s.writeResponseBody(w, flush, ex, cancelReq)
	if err != nil {
		panic(http.ErrAbortHandler)
	}
	for k, vv := range trailers {
		for _, v := range vv {
			w.Header().Add(http.TrailerPrefix+k, v)
		}
	}
}
