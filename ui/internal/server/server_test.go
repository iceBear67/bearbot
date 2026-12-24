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
	"testing"
	"time"

	"github.com/coder/websocket"

	"bearbot/ui/internal/ctlclient"
)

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
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/auth/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"passkeyEnabled": false})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"id": "ch1", "token": "bbui-aaaaaaaaaaaaaaaaaaaaaaaaaa", "purpose": "token_login", "status": "pending",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge/ch1/wait", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"id": "ch1", "purpose": "token_login", "deviceName": "TestBrowser", "status": "approved",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/token/consume", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "ch1", "deviceName": "TestBrowser"})
	})
	mux.HandleFunc("GET /ctl/v1/overview", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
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

	// GET / -> 307 /ui
	resp, err := noRedirect.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/ui" {
		t.Fatalf("GET / = %d Location=%q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// HEAD / -> 307 /ui
	resp, err = noRedirect.Head(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/ui" {
		t.Fatalf("HEAD / = %d Location=%q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// Unmatched root path -> 404
	resp, err = noRedirect.Get(ts.URL + "/other")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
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
	if _, statErr := fs.Stat(embeddedDist, "dist/index.html"); statErr == nil {
		if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") {
			t.Fatalf("GET /ui = %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
		}
	} else if resp.StatusCode != http.StatusInternalServerError || !strings.Contains(string(uiBody), "UI assets not built") {
		t.Fatalf("GET /ui without assets = %d %q", resp.StatusCode, string(uiBody))
	}

	// Unauthenticated protected API -> 401
	resp, err = noRedirect.Get(ts.URL + "/ui/api/v1/overview")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth overview = %d, want 401", resp.StatusCode)
	}

	// Missing X-Bearbot-UI header on POST -> 403
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/auth/token/challenge", strings.NewReader("{}"))
	req.Header.Set("Origin", "http://localhost:18080")
	resp, err = noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing csrf header = %d, want 403", resp.StatusCode)
	}

	// Wrong Origin -> 403
	req, _ = http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/auth/token/challenge", strings.NewReader("{}"))
	req.Header.Set("X-Bearbot-UI", "1")
	req.Header.Set("Origin", "http://evil.example")
	resp, err = noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad origin = %d, want 403", resp.StatusCode)
	}

	// Valid challenge -> wait -> gets bbui_session cookie
	req, _ = http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/auth/token/challenge", strings.NewReader("{}"))
	req.Header.Set("X-Bearbot-UI", "1")
	req.Header.Set("Origin", "http://localhost:18080")
	resp, err = noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	chCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(chCookies) == 0 {
		t.Fatalf("create challenge = %d cookies=%v", resp.StatusCode, chCookies)
	}

	waitReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/auth/challenges/ch1/wait", nil)
	for _, c := range chCookies {
		waitReq.AddCookie(c)
	}
	resp, err = noRedirect.Do(waitReq)
	if err != nil {
		t.Fatal(err)
	}
	sessCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("wait challenge = %d", resp.StatusCode)
	}
	var sessionCookie *http.Cookie
	for _, c := range sessCookies {
		if c.Name == "bbui_session" && c.Value != "" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatalf("missing bbui_session cookie in %v", sessCookies)
	}

	// Authenticated overview -> 200
	ovReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/overview", nil)
	ovReq.AddCookie(sessionCookie)
	resp, err = noRedirect.Do(ovReq)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("auth overview = %d", resp.StatusCode)
	}

	// Internal daemon endpoints and unlisted methods remain blocked (404).
	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/ui/api/v1/events"},
		{http.MethodGet, "/ui/api/v1/logs/stream"},
		{http.MethodGet, "/ui/api/v1/auth/challenge"},
		{http.MethodDelete, "/ui/api/v1/overview"},
	} {
		r, _ := http.NewRequest(tc.method, ts.URL+tc.path, nil)
		r.AddCookie(sessionCookie)
		if tc.method != http.MethodGet {
			r.Header.Set("X-Bearbot-UI", "1")
			r.Header.Set("Origin", "http://localhost:18080")
		}
		if res, err := noRedirect.Do(r); err != nil {
			t.Fatal(err)
		} else {
			res.Body.Close()
			if res.StatusCode != http.StatusNotFound {
				t.Fatalf("%s %s = %d, want 404", tc.method, tc.path, res.StatusCode)
			}
		}
	}

	// WebSocket subscribe & event push
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Origin": {"http://localhost:18080"},
			"Cookie": {sessionCookie.String()},
		},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	subPayload, _ := json.Marshal(map[string]any{"type": "subscribe", "topics": []string{"overview"}})
	if err := wsConn.Write(ctx, websocket.MessageText, subPayload); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)

	srv.HandleDaemonEvent(ctlclient.Event{
		Topic: "overview",
		TS:    time.Now().UnixMilli(),
		Data:  json.RawMessage(`{"kind":"ping_test"}`),
	})

	_, msgBytes, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("ws read: %v", err)
	}
	if !strings.Contains(string(msgBytes), "ping_test") {
		t.Fatalf("unexpected ws message: %s", msgBytes)
	}
}

func TestProxyGzipCompression(t *testing.T) {
	largeText := strings.Repeat("session-event-payload-", 200)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/session", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"events": []map[string]string{{"text": largeText}}})
	})
	mux.HandleFunc("POST /ctl/v1/vault/credentials/secret/reveal", func(w http.ResponseWriter, r *http.Request) {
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
	if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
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
	revealReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/vault/credentials/secret/reveal", strings.NewReader("{}"))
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
