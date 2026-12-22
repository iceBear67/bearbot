package server

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const gzipMinBytes = 1024

func isLongOperation(daemonPath string) bool {
	path := daemonPath
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	switch path {
	case "/ctl/v1/diagnostics/check", "/ctl/v1/repair", "/ctl/v1/resume", "/ctl/v1/rollback", "/ctl/v1/session/action", "/ctl/v1/agent/restart":
		return true
	default:
		return false
	}
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		encoding, params, hasParams := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(encoding), "gzip") {
			continue
		}
		if !hasParams {
			return true
		}
		qZero := false
		for _, param := range strings.Split(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					qZero = true
				}
			}
		}
		if !qZero {
			return true
		}
	}
	return false
}

func writeProxyJSON(w http.ResponseWriter, r *http.Request, status int, raw []byte, noStore bool) {
	if noStore {
		w.Header().Set("Cache-Control", "no-store")
		writeRawJSON(w, status, raw)
		return
	}
	if len(raw) >= gzipMinBytes && acceptsGzip(r) {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		if _, err := gz.Write(raw); err != nil {
			panic(err)
		}
		if err := gz.Close(); err != nil {
			panic(err)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Add("Vary", "Accept-Encoding")
		w.WriteHeader(status)
		_, _ = w.Write(buf.Bytes())
		return
	}
	writeRawJSON(w, status, raw)
}

func (s *Server) proxyToDaemon(w http.ResponseWriter, r *http.Request, method, daemonPath string, body io.Reader, noStore bool) {
	var (
		status int
		data   []byte
		err    error
	)
	if isLongOperation(daemonPath) {
		status, data, err = s.ctl.DoRawLong(r.Context(), method, daemonPath, body)
	} else {
		status, data, err = s.ctl.DoRaw(r.Context(), method, daemonPath, body)
	}
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "无法连接 bearbotd："+err.Error())
		return
	}
	writeProxyJSON(w, r, status, data, noStore)
}

func (s *Server) proxySimple(daemonPath string, noStore bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		target := daemonPath
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		var body io.Reader
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodDelete {
			body = io.LimitReader(r.Body, 4<<20)
		}
		s.proxyToDaemon(w, r, r.Method, target, body, noStore)
	}
}

func (s *Server) proxyWithParam(paramName, prefix, suffix string, noStore bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		val := url.PathEscape(r.PathValue(paramName))
		target := prefix + val + suffix
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		var body io.Reader
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodDelete {
			body = io.LimitReader(r.Body, 4<<20)
		}
		s.proxyToDaemon(w, r, r.Method, target, body, noStore)
	}
}
