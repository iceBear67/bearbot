package server

import (
	"io"
	"net/http"
	"net/url"
	"strings"
)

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
	if noStore {
		w.Header().Set("Cache-Control", "no-store")
	}
	writeRawJSON(w, status, data)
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
