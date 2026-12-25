package server

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"bearbot/ui/internal/ctlclient"
)

const gzipMinBytes = 1024

func isLongOperation(daemonPath string) bool {
	path, _, _ := strings.Cut(daemonPath, "?")
	switch path {
	case "/ctl/v1/diagnostics/check", "/ctl/v1/repair", "/ctl/v1/resume", "/ctl/v1/rollback", "/ctl/v1/session/action", "/ctl/v1/agent/restart":
		return true
	default:
		return false
	}
}

func acceptsGzip(r *http.Request) bool {
	for part := range strings.SplitSeq(r.Header.Get("Accept-Encoding"), ",") {
		enc, params, _ := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(enc), "gzip") {
			continue
		}
		disabled := false
		for p := range strings.SplitSeq(params, ";") {
			k, v, ok := strings.Cut(p, "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					disabled = true
				}
			}
		}
		if !disabled {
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

func writeDaemonError(w http.ResponseWriter, err error) {
	if errors.Is(err, ctlclient.ErrResponseTooLarge) {
		writeJSON(w, http.StatusBadGateway, map[string]string{
			"code":  "daemon_response_too_large",
			"error": ctlclient.ErrResponseTooLarge.Error(),
		})
		return
	}
	writeJSONError(w, http.StatusBadGateway, "无法连接 bearbotd："+err.Error())
}

func (s *Server) proxyToDaemon(w http.ResponseWriter, r *http.Request, method, daemonPath string, body io.Reader, noStore bool) {
	do := s.ctl.DoRaw
	if isLongOperation(daemonPath) {
		do = s.ctl.DoRawLong
	}
	status, data, err := do(r.Context(), method, daemonPath, body)
	if err != nil {
		writeDaemonError(w, err)
		return
	}
	writeProxyJSON(w, r, status, data, noStore)
}

func (s *Server) proxyPassThrough(noStore bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		target := "/ctl" + strings.TrimPrefix(r.URL.EscapedPath(), "/ui/api")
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
