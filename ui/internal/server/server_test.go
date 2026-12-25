package server

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"bearbot/ui/internal/ctlclient"
)

const expectedCSP = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'"

func startTestDaemonCtl(t *testing.T, h http.Handler) string {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "ui-ctl.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(ln)
	t.Cleanup(func() {
		srv.Close()
		ln.Close()
	})
	return sock
}

func assertSecurityHeaders(t *testing.T, h http.Header) {
	t.Helper()
	if got := h.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := h.Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("X-Frame-Options = %q, want DENY", got)
	}
	if got := h.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	if got := h.Get("Content-Security-Policy"); got != expectedCSP {
		t.Fatalf("Content-Security-Policy = %q, want %q", got, expectedCSP)
	}
}

func assertCookieFlags(t *testing.T, c *http.Cookie, wantSecure bool) {
	t.Helper()
	if c.Path != "/ui" {
		t.Fatalf("cookie %s Path = %q, want /ui", c.Name, c.Path)
	}
	if !c.HttpOnly {
		t.Fatalf("cookie %s HttpOnly = false, want true", c.Name)
	}
	if c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("cookie %s SameSite = %v, want Lax", c.Name, c.SameSite)
	}
	if c.Secure != wantSecure {
		t.Fatalf("cookie %s Secure = %v, want %v", c.Name, c.Secure, wantSecure)
	}
}

func findCookie(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func wsSyncPing(t *testing.T, ctx context.Context, conn *websocket.Conn) [][]byte {
	t.Helper()
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("ws write ping: %v", err)
	}
	var prior [][]byte
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read waiting for pong: %v", err)
		}
		var msg struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &msg) == nil && msg.Type == "pong" {
			return prior
		}
		prior = append(prior, raw)
	}
}

func wsSubscribeAndSync(t *testing.T, ctx context.Context, conn *websocket.Conn, topics ...string) [][]byte {
	t.Helper()
	subPayload, err := json.Marshal(map[string]any{"type": "subscribe", "topics": topics})
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.Write(ctx, websocket.MessageText, subPayload); err != nil {
		t.Fatalf("ws write subscribe: %v", err)
	}
	return wsSyncPing(t, ctx, conn)
}

func TestRevalidateSessions(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/auth/passkeys", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"passkeys": []any{}})
	})
	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-11111111", "TestBrowser")
	if srv.sessions.Validate(token) == nil {
		t.Fatal("created session not valid")
	}
	srv.RevalidateSessions()
	if srv.sessions.Validate(token) != nil {
		t.Fatal("session for missing passkey remains valid")
	}
}

func TestRoutingRedirectCSRFAndWebSocketRevocation(t *testing.T) {
	var savedBrowserSecret string
	var internalEventsHit atomic.Int32

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
		internalEventsHit.Add(1)
		writeJSON(w, http.StatusOK, map[string]any{"leaked": true})
	})
	mux.HandleFunc("GET /ctl/v1/auth/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"passkeyEnabled": false})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Purpose       string `json:"purpose"`
			DeviceName    string `json:"deviceName"`
			BrowserSecret string `json:"browserSecret"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode challenge req: %v", err)
			writeJSONError(w, http.StatusBadRequest, "bad json")
			return
		}
		if req.Purpose != "token_login" || req.DeviceName != "TestBrowser" || req.BrowserSecret == "" {
			t.Errorf("unexpected challenge req: %+v", req)
		}
		savedBrowserSecret = req.BrowserSecret
		writeJSON(w, http.StatusOK, map[string]any{
			"id": "ch1", "token": "bbui-aaaaaaaaaaaaaaaaaaaaaaaaaa", "purpose": "token_login", "status": "pending",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge/ch1/wait", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			BrowserSecret string `json:"browserSecret"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.BrowserSecret != savedBrowserSecret {
			t.Errorf("wait browserSecret = %q, want %q (err=%v)", req.BrowserSecret, savedBrowserSecret, err)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"id": "ch1", "purpose": "token_login", "deviceName": "TestBrowser", "status": "approved",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/token/consume", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID            string `json:"id"`
			BrowserSecret string `json:"browserSecret"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ID != "ch1" || req.BrowserSecret != savedBrowserSecret {
			t.Errorf("consume req = %+v (err=%v)", req, err)
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": "ch1", "deviceName": "TestBrowser"})
	})
	mux.HandleFunc("GET /ctl/v1/overview", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "agent": "running"})
	})
	var sawEscapedPaths []string
	mux.HandleFunc("GET /ctl/v1/incidents/{id}", func(w http.ResponseWriter, r *http.Request) {
		sawEscapedPaths = append(sawEscapedPaths, r.URL.EscapedPath())
		writeJSONError(w, http.StatusBadRequest, "invalid incident id")
	})
	mux.HandleFunc("GET /ctl/v1/threads/{id}/messages", func(w http.ResponseWriter, r *http.Request) {
		sawEscapedPaths = append(sawEscapedPaths, r.URL.EscapedPath())
		writeJSONError(w, http.StatusNotFound, "thread not found")
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	noRedirect := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}

	// GET / -> 307 /ui with all security headers
	resp, err := noRedirect.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/ui" {
		t.Fatalf("GET / = %d Location=%q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// HEAD / -> 307 /ui
	resp, err = noRedirect.Head(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/ui" {
		t.Fatalf("HEAD / = %d Location=%q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// Unmatched root path -> 404 with security headers
	resp, err = noRedirect.Get(ts.URL + "/other")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /other = %d, want 404", resp.StatusCode)
	}

	// GET /ui 在构建过前端资源时返回 200 HTML，在干净检出（只有 .gitkeep）时返回明确的 500 错误。
	resp, err = noRedirect.Get(ts.URL + "/ui")
	if err != nil {
		t.Fatal(err)
	}
	uiBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if _, statErr := fs.Stat(embeddedDist, "dist/index.html"); statErr == nil {
		if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") {
			t.Fatalf("GET /ui = %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
		}
	} else if resp.StatusCode != http.StatusInternalServerError || !strings.Contains(string(uiBody), "UI assets not built") {
		t.Fatalf("GET /ui without assets = %d %q", resp.StatusCode, string(uiBody))
	}

	// Unauthenticated protected API -> 401 with security headers
	resp, err = noRedirect.Get(ts.URL + "/ui/api/v1/overview")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth overview = %d, want 401", resp.StatusCode)
	}

	// CSRF checks across POST, PUT, DELETE: missing/wrong X-Bearbot-UI and missing/wrong Origin
	for _, tc := range []struct {
		name   string
		method string
		path   string
		uiHdr  string
		origin string
	}{
		{"POST missing X-Bearbot-UI", http.MethodPost, "/ui/api/v1/auth/token/challenge", "", "http://localhost:18080"},
		{"POST wrong X-Bearbot-UI", http.MethodPost, "/ui/api/v1/auth/token/challenge", "0", "http://localhost:18080"},
		{"POST missing Origin", http.MethodPost, "/ui/api/v1/auth/token/challenge", "1", ""},
		{"POST wrong Origin", http.MethodPost, "/ui/api/v1/auth/token/challenge", "1", "http://evil.example"},
		{"PUT missing X-Bearbot-UI", http.MethodPut, "/ui/api/v1/threads/t1/name", "", "http://localhost:18080"},
		{"PUT wrong X-Bearbot-UI", http.MethodPut, "/ui/api/v1/threads/t1/name", "0", "http://localhost:18080"},
		{"PUT missing Origin", http.MethodPut, "/ui/api/v1/threads/t1/name", "1", ""},
		{"PUT wrong Origin", http.MethodPut, "/ui/api/v1/threads/t1/name", "1", "http://evil.example"},
		{"DELETE missing X-Bearbot-UI", http.MethodDelete, "/ui/api/v1/admins/tg:1", "", "http://localhost:18080"},
		{"DELETE wrong X-Bearbot-UI", http.MethodDelete, "/ui/api/v1/admins/tg:1", "0", "http://localhost:18080"},
		{"DELETE missing Origin", http.MethodDelete, "/ui/api/v1/admins/tg:1", "1", ""},
		{"DELETE wrong Origin", http.MethodDelete, "/ui/api/v1/admins/tg:1", "1", "http://evil.example"},
	} {
		req, _ := http.NewRequest(tc.method, ts.URL+tc.path, strings.NewReader("{}"))
		if tc.uiHdr != "" {
			req.Header.Set("X-Bearbot-UI", tc.uiHdr)
		}
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		res, err := noRedirect.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		res.Body.Close()
		assertSecurityHeaders(t, res.Header)
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s = %d, want 403", tc.name, res.StatusCode)
		}
	}

	// Valid challenge -> wait -> gets bbui_session cookie & clears bbui_challenge
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/auth/token/challenge", strings.NewReader(`{"deviceName":"TestBrowser"}`))
	req.Header.Set("X-Bearbot-UI", "1")
	req.Header.Set("Origin", "http://localhost:18080")
	resp, err = noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	chCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create challenge = %d", resp.StatusCode)
	}
	chCookie := findCookie(chCookies, "bbui_challenge")
	if chCookie == nil || chCookie.Value != savedBrowserSecret {
		t.Fatalf("bbui_challenge cookie = %v, want value %q", chCookie, savedBrowserSecret)
	}
	assertCookieFlags(t, chCookie, false)

	waitReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/auth/challenges/ch1/wait", nil)
	waitReq.AddCookie(chCookie)
	resp, err = noRedirect.Do(waitReq)
	if err != nil {
		t.Fatal(err)
	}
	waitBody, _ := io.ReadAll(resp.Body)
	sessCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("wait challenge = %d %s", resp.StatusCode, waitBody)
	}
	sessionCookie := findCookie(sessCookies, "bbui_session")
	if sessionCookie == nil || sessionCookie.Value == "" {
		t.Fatalf("missing bbui_session cookie in %v", sessCookies)
	}
	assertCookieFlags(t, sessionCookie, false)
	clearedChallenge := findCookie(sessCookies, "bbui_challenge")
	if clearedChallenge == nil || clearedChallenge.MaxAge != -1 {
		t.Fatalf("bbui_challenge clear cookie = %v, want MaxAge=-1", clearedChallenge)
	}
	assertCookieFlags(t, clearedChallenge, false)

	// Authenticated overview -> 200 with exact proxied JSON body
	ovReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/overview", nil)
	ovReq.AddCookie(sessionCookie)
	resp, err = noRedirect.Do(ovReq)
	if err != nil {
		t.Fatal(err)
	}
	ovBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(ovBody), `"agent":"running"`) {
		t.Fatalf("auth overview = %d %s", resp.StatusCode, ovBody)
	}

	// Internal daemon endpoints, unlisted methods, and unescaped path traversal remain blocked (404).
	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/ui/api/v1/events"},
		{http.MethodGet, "/ui/api/v1/logs/stream"},
		{http.MethodGet, "/ui/api/v1/auth/challenge"},
		{http.MethodPost, "/ui/api/v1/auth/challenge"},
		{http.MethodPost, "/ui/api/v1/auth/token/consume"},
		{http.MethodPost, "/ui/api/v1/auth/challenge/x/wait"},
		{http.MethodDelete, "/ui/api/v1/overview"},
		{http.MethodGet, "/ui/api/v1/subagents/../events"},
		{http.MethodGet, "/ui/api/v1/threads/../../events/messages"},
	} {
		r, _ := http.NewRequest(tc.method, ts.URL+tc.path, nil)
		r.AddCookie(sessionCookie)
		if tc.method != http.MethodGet {
			r.Header.Set("X-Bearbot-UI", "1")
			r.Header.Set("Origin", "http://localhost:18080")
		}
		res, err := noRedirect.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode == http.StatusMovedPermanently || res.StatusCode == http.StatusTemporaryRedirect {
			// Follow ServeMux canonical redirect to verify target is still 404.
			loc := res.Header.Get("Location")
			r2, _ := http.NewRequest(tc.method, ts.URL+loc, nil)
			r2.AddCookie(sessionCookie)
			res2, err := noRedirect.Do(r2)
			if err != nil {
				t.Fatal(err)
			}
			res2.Body.Close()
			if res2.StatusCode != http.StatusNotFound {
				t.Fatalf("%s %s redirected to %s -> %d, want 404", tc.method, tc.path, loc, res2.StatusCode)
			}
		} else if res.StatusCode != http.StatusNotFound {
			t.Fatalf("%s %s = %d, want 404", tc.method, tc.path, res.StatusCode)
		}
	}

	// Local subagent route rejects escaped-slash traversal directly with 400 without hitting daemon.
	badSubReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/subagents/..%2Fevents", nil)
	badSubReq.AddCookie(sessionCookie)
	badSubResp, err := noRedirect.Do(badSubReq)
	if err != nil {
		t.Fatal(err)
	}
	badSubResp.Body.Close()
	if badSubResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET /ui/api/v1/subagents/..%%2Fevents = %d, want 400", badSubResp.StatusCode)
	}

	// Escaped-slash traversal keeps %2F intact via EscapedPath() so daemon routes strictly inside the allowlisted resource, never /ctl/v1/events.
	for _, tc := range []struct {
		path           string
		wantDaemonPath string
		wantStatus     int
	}{
		{"/ui/api/v1/incidents/..%2Fevents", "/ctl/v1/incidents/..%2Fevents", http.StatusBadRequest},
		{"/ui/api/v1/threads/..%2F..%2Fevents/messages", "/ctl/v1/threads/..%2F..%2Fevents/messages", http.StatusNotFound},
	} {
		before := len(sawEscapedPaths)
		r, _ := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
		r.AddCookie(sessionCookie)
		res, err := noRedirect.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != tc.wantStatus {
			t.Fatalf("GET %s = %d, want %d", tc.path, res.StatusCode, tc.wantStatus)
		}
		if len(sawEscapedPaths) != before+1 || sawEscapedPaths[before] != tc.wantDaemonPath {
			t.Fatalf("GET %s daemon escaped path = %v, want %q", tc.path, sawEscapedPaths[before:], tc.wantDaemonPath)
		}
	}
	if internalEventsHit.Load() != 0 {
		t.Fatalf("internal /ctl/v1/events was reached %d times", internalEventsHit.Load())
	}

	// WebSocket subscribe, broadcast, and targeted passkey revocation (session A revoked, session B stays open)
	tokA, _ := srv.sessions.Create("pk-a", "MacBook-A")
	tokB, _ := srv.sessions.Create("pk-b", "MacBook-B")

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dialWS := func(tok string) *websocket.Conn {
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Origin": {"http://localhost:18080"},
				"Cookie": {(&http.Cookie{Name: "bbui_session", Value: tok}).String()},
			},
		})
		if err != nil {
			t.Fatalf("ws dial: %v", err)
		}
		return c
	}

	wsA := dialWS(tokA)
	defer wsA.Close(websocket.StatusNormalClosure, "")
	wsB := dialWS(tokB)
	defer wsB.Close(websocket.StatusNormalClosure, "")

	wsSubscribeAndSync(t, ctx, wsA, "overview")
	wsSubscribeAndSync(t, ctx, wsB, "overview")

	srv.HandleDaemonEvent(ctlclient.Event{
		Topic: "overview",
		TS:    time.Now().UnixMilli(),
		Data:  json.RawMessage(`{"kind":"before_revoke"}`),
	})

	for name, conn := range map[string]*websocket.Conn{"wsA": wsA, "wsB": wsB} {
		_, msgBytes, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("%s read before revoke: %v", name, err)
		}
		if !strings.Contains(string(msgBytes), "before_revoke") {
			t.Fatalf("%s unexpected ws message: %s", name, msgBytes)
		}
	}

	// Revoke pk-a -> wsA must close with 1008 PolicyViolation while wsB stays connected.
	srv.HandleDaemonEvent(ctlclient.Event{
		Topic: "auth",
		TS:    time.Now().UnixMilli(),
		Data:  json.RawMessage(`{"kind":"auth_revoked","keyId":"pk-a"}`),
	})

	_, _, errA := wsA.Read(ctx)
	if code := websocket.CloseStatus(errA); code != websocket.StatusPolicyViolation {
		t.Fatalf("wsA close status = %v (err=%v), want 1008 StatusPolicyViolation", code, errA)
	}
	if srv.sessions.Validate(tokA) != nil {
		t.Fatal("revoked session A still valid")
	}
	if srv.sessions.Validate(tokB) == nil {
		t.Fatal("unrelated session B invalidated by pk-a revocation")
	}

	srv.HandleDaemonEvent(ctlclient.Event{
		Topic: "overview",
		TS:    time.Now().UnixMilli(),
		Data:  json.RawMessage(`{"kind":"after_revoke"}`),
	})
	_, msgB, err := wsB.Read(ctx)
	if err != nil {
		t.Fatalf("wsB read after pk-a revoke: %v", err)
	}
	if !strings.Contains(string(msgB), "after_revoke") {
		t.Fatalf("wsB unexpected message after revoke: %s", msgB)
	}
}

func TestProxyGzipCompression(t *testing.T) {
	largeText := strings.Repeat("session-event-payload-", 200)
	var sawSessionQuery string
	var sawRevealBody string

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/session", func(w http.ResponseWriter, r *http.Request) {
		sawSessionQuery = r.URL.RawQuery
		writeJSON(w, http.StatusOK, map[string]any{"events": []map[string]string{{"text": largeText}}})
	})
	mux.HandleFunc("POST /ctl/v1/vault/credentials/secret/reveal", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		sawRevealBody = string(b)
		writeJSON(w, http.StatusOK, map[string]any{"name": "secret", "secret": largeText})
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
	})
	token, _ := srv.sessions.Create("pk-gzip-test", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	rawClient := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}

	// Normal large JSON endpoint is gzip-compressed when client accepts gzip
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/session?limit=60", nil)
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	req.Header.Set("Accept-Encoding", "gzip, deflate")
	resp, err := rawClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /session = %d", resp.StatusCode)
	}
	if sawSessionQuery != "limit=60" {
		t.Fatalf("daemon session query = %q, want limit=60", sawSessionQuery)
	}
	if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	if got := resp.Header.Get("Vary"); !strings.Contains(got, "Accept-Encoding") {
		t.Fatalf("Vary = %q, want Accept-Encoding", got)
	}
	gz, err := gzip.NewReader(resp.Body)
	if err != nil {
		resp.Body.Close()
		t.Fatalf("gzip reader: %v", err)
	}
	decoded, err := io.ReadAll(gz)
	gz.Close()
	resp.Body.Close()
	if err != nil {
		t.Fatalf("read gzip body: %v", err)
	}
	if !strings.Contains(string(decoded), largeText) {
		t.Fatalf("decoded gzip payload missing expected text")
	}

	// Sensitive noStore endpoint (credential reveal) is never gzip-compressed
	revealReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/vault/credentials/secret/reveal", strings.NewReader(`{"confirm":true}`))
	revealReq.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	revealReq.Header.Set("Accept-Encoding", "gzip")
	revealReq.Header.Set("X-Bearbot-UI", "1")
	revealReq.Header.Set("Origin", "http://localhost:18080")
	revealResp, err := rawClient.Do(revealReq)
	if err != nil {
		t.Fatal(err)
	}
	revealBody, _ := io.ReadAll(revealResp.Body)
	revealResp.Body.Close()
	if revealResp.StatusCode != http.StatusOK {
		t.Fatalf("reveal = %d %s", revealResp.StatusCode, revealBody)
	}
	if sawRevealBody != `{"confirm":true}` {
		t.Fatalf("daemon reveal body = %q, want %q", sawRevealBody, `{"confirm":true}`)
	}
	if got := revealResp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("sensitive endpoint Content-Encoding = %q, want empty", got)
	}
	if got := revealResp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("sensitive endpoint Cache-Control = %q, want no-store", got)
	}
	if !strings.Contains(string(revealBody), largeText) {
		t.Fatalf("reveal body missing expected text")
	}
}

func TestPWAStaticAssetsHeaders(t *testing.T) {
	if _, err := fs.Stat(embeddedDist, "dist/manifest.webmanifest"); err != nil {
		t.Skip("前端尚未构建，跳过 PWA 静态资源头校验")
	}
	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/ui/manifest.webmanifest")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("manifest status = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/manifest+json") {
		t.Fatalf("manifest Content-Type = %q", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("manifest Cache-Control = %q, want no-cache", cc)
	}
	if !strings.Contains(string(body), `"/ui/"`) {
		t.Fatalf("manifest body missing /ui/ scope: %s", body)
	}

	resp, err = http.Get(ts.URL + "/ui/sw.js")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sw.js status = %d", resp.StatusCode)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("sw.js Cache-Control = %q, want no-cache", cc)
	}
	if swa := resp.Header.Get("Service-Worker-Allowed"); swa != "/ui/" {
		t.Fatalf("sw.js Service-Worker-Allowed = %q, want /ui/", swa)
	}
}
