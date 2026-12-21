package server

import (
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
