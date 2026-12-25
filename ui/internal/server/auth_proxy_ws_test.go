package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"bearbot/ui/internal/ctlclient"
	"bearbot/ui/internal/telemetry"
)

func TestAuthHandlersFullCoverage(t *testing.T) {
	var consumeCalls atomic.Int32
	var finishCalls atomic.Int32
	var lastLoginCeremonyID, lastLoginCeremonySecret string
	var lastRegCeremonyID, lastRegCeremonySecret string
	var lastRegChallengeID, lastRegBrowserSecret string

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/auth/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"passkeyEnabled": true, "hasPasskeys": true, "passkeyCount": 1, "rpName": "bearbot",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		writeJSON(w, http.StatusOK, map[string]any{
			"id": "ch-reg", "purpose": body["purpose"], "deviceName": body["deviceName"], "status": "pending",
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge/{id}/wait", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		switch id {
		case "ch-reg":
			writeJSON(w, http.StatusOK, map[string]any{
				"id": id, "purpose": "passkey_register", "deviceName": "MacBook", "status": "approved",
			})
		case "ch-pending":
			writeJSON(w, http.StatusOK, map[string]any{
				"id": id, "purpose": "token_login", "status": "pending",
			})
		case "ch-expired":
			writeJSON(w, http.StatusOK, map[string]any{
				"id": id, "purpose": "token_login", "status": "expired",
			})
		case "ch-missing":
			writeJSONError(w, http.StatusNotFound, "challenge not found")
		case "ch-consume-fail":
			writeJSON(w, http.StatusOK, map[string]any{
				"id": id, "purpose": "token_login", "deviceName": "FailConsume", "status": "approved",
			})
		default:
			writeJSONError(w, http.StatusBadRequest, "unexpected id")
		}
	})
	mux.HandleFunc("POST /ctl/v1/auth/token/consume", func(w http.ResponseWriter, r *http.Request) {
		consumeCalls.Add(1)
		var body struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.ID == "ch-consume-fail" {
			writeJSONError(w, http.StatusConflict, "token already consumed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": "unexpected"})
	})
	mux.HandleFunc("POST /ctl/v1/auth/passkey/login/begin", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			CeremonySecret string `json:"ceremonySecret"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		lastLoginCeremonyID = "cer-login-1"
		lastLoginCeremonySecret = body.CeremonySecret
		writeJSON(w, http.StatusOK, map[string]any{
			"ceremonyId": lastLoginCeremonyID,
			"options":    map[string]any{"challenge": "login-chal"},
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/passkey/login/finish", func(w http.ResponseWriter, r *http.Request) {
		finishCalls.Add(1)
		var body struct {
			CeremonyID     string          `json:"ceremonyId"`
			CeremonySecret string          `json:"ceremonySecret"`
			Response       json.RawMessage `json:"response"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode login finish: %v", err)
			writeJSONError(w, http.StatusBadRequest, "bad json")
			return
		}
		if body.CeremonyID != lastLoginCeremonyID || body.CeremonySecret != lastLoginCeremonySecret {
			t.Errorf("login finish ceremony mismatch: got (%q, %q)", body.CeremonyID, body.CeremonySecret)
		}
		if !json.Valid(body.Response) {
			t.Errorf("login finish response invalid json: %s", body.Response)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"keyId": "pk-login", "name": "LoginKey", "createdAt": 100, "lastUsedAt": 200,
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/passkey/register/begin", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ChallengeID    string `json:"challengeId"`
			BrowserSecret  string `json:"browserSecret"`
			CeremonySecret string `json:"ceremonySecret"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		lastRegChallengeID = body.ChallengeID
		lastRegBrowserSecret = body.BrowserSecret
		lastRegCeremonyID = "cer-reg-1"
		lastRegCeremonySecret = body.CeremonySecret
		writeJSON(w, http.StatusOK, map[string]any{
			"ceremonyId": lastRegCeremonyID,
			"options":    map[string]any{"challenge": "reg-chal"},
		})
	})
	mux.HandleFunc("POST /ctl/v1/auth/passkey/register/finish", func(w http.ResponseWriter, r *http.Request) {
		finishCalls.Add(1)
		var body struct {
			CeremonyID     string          `json:"ceremonyId"`
			CeremonySecret string          `json:"ceremonySecret"`
			Response       json.RawMessage `json:"response"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode register finish: %v", err)
			writeJSONError(w, http.StatusBadRequest, "bad json")
			return
		}
		if body.CeremonyID != lastRegCeremonyID || body.CeremonySecret != lastRegCeremonySecret {
			t.Errorf("register finish ceremony mismatch")
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"keyId": "pk-reg", "name": "NewKey", "createdAt": 300, "lastUsedAt": 300,
		})
	})

	sock := startTestDaemonCtl(t, mux)
	const baseURL = "https://console.example.com"
	srv := New(Options{BaseURL: baseURL, SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doReq := func(method, path, body string, cookies ...*http.Cookie) *http.Response {
		t.Helper()
		var reader io.Reader
		if body != "" {
			reader = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, ts.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		if method != http.MethodGet && method != http.MethodHead {
			req.Header.Set("Origin", baseURL)
			req.Header.Set("X-Bearbot-UI", "1")
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// handleAuthConfig
	resp := doReq(http.MethodGet, "/ui/api/v1/auth/config", "")
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"passkeyEnabled":true`) {
		t.Fatalf("auth/config = %d %s", resp.StatusCode, body)
	}

	// handleAuthMe unauthenticated
	resp = doReq(http.MethodGet, "/ui/api/v1/auth/me", "")
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"authenticated":false`) {
		t.Fatalf("unauth /auth/me = %d %s", resp.StatusCode, body)
	}

	// handleCreateChallenge invalid JSON -> 400
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/challenge", `{bad-json`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid challenge json = %d, want 400", resp.StatusCode)
	}

	// handleCreateChallenge valid -> sets Secure=true cookie on https:// BaseURL
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/challenge", `{"deviceName":"MacBook"}`)
	chCookie := findCookie(resp.Cookies(), "bbui_challenge")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || chCookie == nil || chCookie.MaxAge != 3600 {
		t.Fatalf("create register challenge = %d cookie=%v", resp.StatusCode, chCookie)
	}
	assertCookieFlags(t, chCookie, true)

	// handleChallengeWait missing cookie -> 403
	resp = doReq(http.MethodGet, "/ui/api/v1/auth/challenges/ch-reg/wait", "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("challenge wait without cookie = %d, want 403", resp.StatusCode)
	}

	// handleChallengeWait passkey_register approved -> raw JSON without creating session or consuming token
	resp = doReq(http.MethodGet, "/ui/api/v1/auth/challenges/ch-reg/wait", "", chCookie)
	body, _ = io.ReadAll(resp.Body)
	cookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"passkey_register"`) {
		t.Fatalf("passkey_register wait = %d %s", resp.StatusCode, body)
	}
	if findCookie(cookies, "bbui_session") != nil || consumeCalls.Load() != 0 {
		t.Fatalf("passkey_register wait unexpectedly created session or consumed token")
	}

	// handleChallengeWait pending & expired passthrough, plus daemon 404 passthrough
	for _, tc := range []struct {
		id         string
		wantStatus int
		wantSubstr string
	}{
		{"ch-pending", http.StatusOK, `"pending"`},
		{"ch-expired", http.StatusOK, `"expired"`},
		{"ch-missing", http.StatusNotFound, `"challenge not found"`},
	} {
		r := doReq(http.MethodGet, "/ui/api/v1/auth/challenges/"+tc.id+"/wait", "", chCookie)
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != tc.wantStatus || !strings.Contains(string(b), tc.wantSubstr) {
			t.Fatalf("wait %s = %d %s, want %d containing %s", tc.id, r.StatusCode, b, tc.wantStatus, tc.wantSubstr)
		}
	}

	// handleChallengeWait token_login when daemon consume fails -> forwards error and sets no session cookie
	resp = doReq(http.MethodGet, "/ui/api/v1/auth/challenges/ch-consume-fail/wait", "", chCookie)
	body, _ = io.ReadAll(resp.Body)
	consumeFailCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(body), "token already consumed") {
		t.Fatalf("consume failure wait = %d %s, want 409", resp.StatusCode, body)
	}
	if findCookie(consumeFailCookies, "bbui_session") != nil {
		t.Fatalf("consume failure unexpectedly issued session cookie: %v", consumeFailCookies)
	}

	// handlePasskeyBegin register: missing cookie -> 403, invalid JSON -> 400
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/begin", `{"challengeId":"ch-reg"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("register begin without cookie = %d, want 403", resp.StatusCode)
	}
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/begin", `{not-json`, chCookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("register begin invalid json = %d, want 400", resp.StatusCode)
	}

	// handlePasskeyBegin register success -> ceremony cookie id.secret, MaxAge=180, Secure=true
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/begin", `{"challengeId":"ch-reg"}`, chCookie)
	body, _ = io.ReadAll(resp.Body)
	regCeremonyCookie := findCookie(resp.Cookies(), "bbui_ceremony")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"reg-chal"`) {
		t.Fatalf("register begin = %d %s", resp.StatusCode, body)
	}
	if regCeremonyCookie == nil || regCeremonyCookie.MaxAge != 180 || regCeremonyCookie.Value != lastRegCeremonyID+"."+lastRegCeremonySecret {
		t.Fatalf("register ceremony cookie = %v", regCeremonyCookie)
	}
	if lastRegChallengeID != "ch-reg" || lastRegBrowserSecret != chCookie.Value {
		t.Fatalf("register begin forwarded (%q, %q)", lastRegChallengeID, lastRegBrowserSecret)
	}
	assertCookieFlags(t, regCeremonyCookie, true)

	// handlePasskeyFinish malformed/missing ceremony cookies -> 403
	for _, badVal := range []string{"", "abc", ".sec", "id."} {
		var ck []*http.Cookie
		if badVal != "" {
			ck = []*http.Cookie{{Name: "bbui_ceremony", Value: badVal}}
		}
		r := doReq(http.MethodPost, "/ui/api/v1/auth/passkey/login/finish", `{"id":"cred"}`, ck...)
		r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("finish with ceremony cookie %q = %d, want 403", badVal, r.StatusCode)
		}
	}

	// handlePasskeyFinish empty / whitespace / malformed JSON -> 400 (without calling daemon)
	beforeFinish := finishCalls.Load()
	for _, badBody := range []string{"", "   \n\t ", "{broken", "not-json"} {
		r := doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/finish", badBody, regCeremonyCookie)
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("finish with body %q = %d, want 400", badBody, r.StatusCode)
		}
	}

	// handlePasskeyFinish oversized (> 1 MiB) -> 413 Request Entity Too Large (without calling daemon)
	oversized := `{"pad":"` + strings.Repeat("a", 1<<20) + `"}`
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/finish", oversized, regCeremonyCookie)
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized finish = %d, want 413", resp.StatusCode)
	}
	if finishCalls.Load() != beforeFinish {
		t.Fatalf("invalid/oversized finish called daemon %d times, want 0", finishCalls.Load()-beforeFinish)
	}

	// handlePasskeyFinish register success -> sets bbui_session, clears BOTH bbui_ceremony and bbui_challenge
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/register/finish", `{"id":"cred-reg"}`, regCeremonyCookie)
	body, _ = io.ReadAll(resp.Body)
	regCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"pk-reg"`) {
		t.Fatalf("register finish = %d %s", resp.StatusCode, body)
	}
	regSessCookie := findCookie(regCookies, "bbui_session")
	clearedRegCeremony := findCookie(regCookies, "bbui_ceremony")
	clearedRegChallenge := findCookie(regCookies, "bbui_challenge")
	if regSessCookie == nil || regSessCookie.Value == "" || clearedRegCeremony == nil || clearedRegCeremony.MaxAge != -1 || clearedRegChallenge == nil || clearedRegChallenge.MaxAge != -1 {
		t.Fatalf("register finish cookies = %v", regCookies)
	}
	assertCookieFlags(t, regSessCookie, true)
	assertCookieFlags(t, clearedRegCeremony, true)
	assertCookieFlags(t, clearedRegChallenge, true)

	// handlePasskeyBegin login & finish login -> clears bbui_ceremony (not bbui_challenge), sets bbui_session
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/login/begin", "")
	body, _ = io.ReadAll(resp.Body)
	loginCeremonyCookie := findCookie(resp.Cookies(), "bbui_ceremony")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"login-chal"`) || loginCeremonyCookie == nil || loginCeremonyCookie.MaxAge != 180 {
		t.Fatalf("login begin = %d %s cookie=%v", resp.StatusCode, body, loginCeremonyCookie)
	}
	assertCookieFlags(t, loginCeremonyCookie, true)

	resp = doReq(http.MethodPost, "/ui/api/v1/auth/passkey/login/finish", `{"id":"cred-login"}`, loginCeremonyCookie)
	body, _ = io.ReadAll(resp.Body)
	loginCookies := resp.Cookies()
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"pk-login"`) {
		t.Fatalf("login finish = %d %s", resp.StatusCode, body)
	}
	loginSessCookie := findCookie(loginCookies, "bbui_session")
	if loginSessCookie == nil || findCookie(loginCookies, "bbui_ceremony").MaxAge != -1 || findCookie(loginCookies, "bbui_challenge") != nil {
		t.Fatalf("login finish cookies = %v", loginCookies)
	}
	assertCookieFlags(t, loginSessCookie, true)

	// handleAuthMe authenticated
	resp = doReq(http.MethodGet, "/ui/api/v1/auth/me", "", loginSessCookie)
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) || !strings.Contains(string(body), `"pk-login"`) || !strings.Contains(string(body), `"LoginKey"`) {
		t.Fatalf("auth /auth/me = %d %s", resp.StatusCode, body)
	}

	// CSRF protection on POST /ui/api/v1/auth/logout: missing header or bad Origin -> 403, session stays valid
	for _, tc := range []struct {
		name   string
		uiHdr  string
		origin string
	}{
		{"logout missing X-Bearbot-UI", "", baseURL},
		{"logout wrong Origin", "1", "https://evil.example"},
	} {
		csrfReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/auth/logout", nil)
		csrfReq.AddCookie(loginSessCookie)
		if tc.uiHdr != "" {
			csrfReq.Header.Set("X-Bearbot-UI", tc.uiHdr)
		}
		if tc.origin != "" {
			csrfReq.Header.Set("Origin", tc.origin)
		}
		csrfResp, err := http.DefaultClient.Do(csrfReq)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		csrfResp.Body.Close()
		if csrfResp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s = %d, want 403", tc.name, csrfResp.StatusCode)
		}
		if srv.sessions.Validate(loginSessCookie.Value) == nil {
			t.Fatalf("%s invalidated session despite CSRF rejection", tc.name)
		}
	}

	// handleLogout disconnects active WS bound to that session and clears cookie
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Origin": {baseURL},
			"Cookie": {loginSessCookie.String()},
		},
	})
	if err != nil {
		t.Fatalf("ws dial before logout: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	wsSyncPing(t, ctx, wsConn)

	resp = doReq(http.MethodPost, "/ui/api/v1/auth/logout", "", loginSessCookie)
	logoutCookie := findCookie(resp.Cookies(), "bbui_session")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || logoutCookie == nil || logoutCookie.MaxAge != -1 {
		t.Fatalf("logout = %d cookie=%v", resp.StatusCode, logoutCookie)
	}
	assertCookieFlags(t, logoutCookie, true)
	_, _, wsErr := wsConn.Read(ctx)
	if code := websocket.CloseStatus(wsErr); code != websocket.StatusPolicyViolation {
		t.Fatalf("ws close code on logout = %v (err=%v), want 1008", code, wsErr)
	}
	if srv.sessions.Validate(loginSessCookie.Value) != nil {
		t.Fatal("logged out session still valid")
	}

	// handleLogout idempotent without cookie
	resp = doReq(http.MethodPost, "/ui/api/v1/auth/logout", "")
	body, _ = io.ReadAll(resp.Body)
	logoutNoCookie := findCookie(resp.Cookies(), "bbui_session")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"ok":true`) || logoutNoCookie == nil || logoutNoCookie.MaxAge != -1 {
		t.Fatalf("idempotent logout = %d %s cookie=%v", resp.StatusCode, body, logoutNoCookie)
	}

	// Daemon unreachable -> 502 Bad Gateway on callDaemonJSON
	deadSrv := New(Options{
		BaseURL:    baseURL,
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(filepath.Join(t.TempDir(), "missing.sock")),
	})
	deadTS := httptest.NewServer(deadSrv.Handler())
	defer deadTS.Close()
	deadReq, _ := http.NewRequest(http.MethodGet, deadTS.URL+"/ui/api/v1/auth/challenges/ch1/wait", nil)
	deadReq.AddCookie(&http.Cookie{Name: "bbui_challenge", Value: "secret"})
	deadResp, err := http.DefaultClient.Do(deadReq)
	if err != nil {
		t.Fatal(err)
	}
	deadResp.Body.Close()
	if deadResp.StatusCode != http.StatusBadGateway {
		t.Fatalf("unreachable daemon challenge wait = %d, want 502", deadResp.StatusCode)
	}
}

func TestWebSocketLifecycleStreamsAndLimits(t *testing.T) {
	const baseURL = "http://localhost:18080"

	var notFoundHits atomic.Int32
	var mu sync.Mutex
	activeLogTargets := make(map[string]int)
	streamOpened := make(chan string, 32)
	streamClosed := make(chan string, 32)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/logs/stream", func(w http.ResponseWriter, r *http.Request) {
		target := r.URL.Query().Get("target")
		if target == "missing" {
			notFoundHits.Add(1)
			writeJSONError(w, http.StatusNotFound, "no such log")
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, "{\"line\":\"hello-%s\"}\n", target)
		flusher.Flush()

		mu.Lock()
		activeLogTargets[target]++
		mu.Unlock()
		streamOpened <- target
		defer func() {
			mu.Lock()
			activeLogTargets[target]--
			mu.Unlock()
			streamClosed <- target
		}()
		<-r.Context().Done()
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: baseURL, SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"

	// Bad / missing Origin -> 403
	for _, origin := range []string{"", "http://evil.example"} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/ws", nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("ws origin %q = %d, want 403", origin, resp.StatusCode)
		}
	}

	// Missing / unknown session -> 401
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/ws", nil)
	req.Header.Set("Origin", baseURL)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("ws missing session = %d, want 401", resp.StatusCode)
	}

	// Session expiry closes active WS with 1008 PolicyViolation
	shortSrv := New(Options{BaseURL: baseURL, SessionTTL: 150 * time.Millisecond, Ctl: ctlclient.New(sock)})
	shortTS := httptest.NewServer(shortSrv.Handler())
	defer shortTS.Close()
	shortTok, _ := shortSrv.sessions.Create("pk-short", "Short")
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shortCancel()
	shortConn, _, err := websocket.Dial(shortCtx, "ws"+strings.TrimPrefix(shortTS.URL, "http")+"/ui/api/v1/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Origin": {baseURL},
			"Cookie": {(&http.Cookie{Name: "bbui_session", Value: shortTok}).String()},
		},
	})
	if err != nil {
		t.Fatalf("short ws dial: %v", err)
	}
	defer shortConn.Close(websocket.StatusNormalClosure, "")
	_, _, expErr := shortConn.Read(shortCtx)
	if code := websocket.CloseStatus(expErr); code != websocket.StatusPolicyViolation {
		t.Fatalf("expired ws close code = %v (err=%v), want 1008", code, expErr)
	}

	// Multi-client topic filtering, malformed JSON resilience, heartbeat suppression, unsubscribe
	tok1, _ := srv.sessions.Create("pk-1", "C1")
	tok2, _ := srv.sessions.Create("pk-2", "C2")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dial := func(tok string) *websocket.Conn {
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Origin": {baseURL},
				"Cookie": {(&http.Cookie{Name: "bbui_session", Value: tok}).String()},
			},
		})
		if err != nil {
			t.Fatalf("ws dial: %v", err)
		}
		return c
	}

	c1 := dial(tok1)
	defer c1.Close(websocket.StatusNormalClosure, "")
	c2 := dial(tok2)
	defer c2.Close(websocket.StatusNormalClosure, "")

	// Malformed JSON is ignored without closing the connection
	if err := c1.Write(ctx, websocket.MessageText, []byte(`{malformed-json`)); err != nil {
		t.Fatal(err)
	}
	wsSubscribeAndSync(t, ctx, c1, "overview", "heartbeat")
	wsSubscribeAndSync(t, ctx, c2, "session")

	// Heartbeat is suppressed by HandleDaemonEvent even if subscribed
	srv.HandleDaemonEvent(ctlclient.Event{Topic: "heartbeat", TS: 1, Data: json.RawMessage(`{"ok":true}`)})
	srv.HandleDaemonEvent(ctlclient.Event{Topic: "overview", TS: 2, Data: json.RawMessage(`{"v":"ov1"}`)})
	srv.HandleDaemonEvent(ctlclient.Event{Topic: "session", TS: 3, Data: json.RawMessage(`{"v":"sess1"}`)})

	_, raw1, err := c1.Read(ctx)
	if err != nil || !strings.Contains(string(raw1), `"ov1"`) || strings.Contains(string(raw1), "heartbeat") {
		t.Fatalf("c1 got (%q, %v), want ov1 (and no heartbeat)", raw1, err)
	}
	_, raw2, err := c2.Read(ctx)
	if err != nil || !strings.Contains(string(raw2), `"sess1"`) {
		t.Fatalf("c2 got (%q, %v), want sess1", raw2, err)
	}

	// Unsubscribe stops further broadcasts on that topic
	if err := c1.Write(ctx, websocket.MessageText, []byte(`{"type":"unsubscribe","topics":["overview"]}`)); err != nil {
		t.Fatal(err)
	}
	wsSyncPing(t, ctx, c1)
	srv.HandleDaemonEvent(ctlclient.Event{Topic: "overview", TS: 4, Data: json.RawMessage(`{"v":"ov2-dropped"}`)})
	if err := c1.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	_, nextC1, err := c1.Read(ctx)
	if err != nil || !strings.Contains(string(nextC1), `"pong"`) {
		t.Fatalf("expected pong (with ov2-dropped suppressed), got (%q, %v)", nextC1, err)
	}

	// logs:missing -> daemon 404 does not retry
	wsSubscribeAndSync(t, ctx, c1, "logs:missing")
	deadline := time.Now().Add(2 * time.Second)
	for notFoundHits.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if notFoundHits.Load() != 1 {
		t.Fatalf("404 log target hit count = %d, want 1", notFoundHits.Load())
	}
	// Wait longer than initial 500ms reconnect backoff to prove no retry occurs on 4xx.
	time.Sleep(650 * time.Millisecond)
	if notFoundHits.Load() != 1 {
		t.Fatalf("404 log target retried: hits = %d, want 1", notFoundHits.Load())
	}

	// logs:<target> streaming + maxLogStreamsPerClient (8) cap + cancel on unsubscribe
	topics := make([]string, maxLogStreamsPerClient)
	for i := range maxLogStreamsPerClient {
		topics[i] = fmt.Sprintf("logs:s%d", i)
	}
	earlyMsgs := wsSubscribeAndSync(t, ctx, c1, topics...)

	openedSet := make(map[string]bool)
	for len(openedSet) < maxLogStreamsPerClient {
		select {
		case tgt := <-streamOpened:
			openedSet[tgt] = true
		case <-ctx.Done():
			t.Fatalf("timed out waiting for %d log streams (got %d)", maxLogStreamsPerClient, len(openedSet))
		}
	}

	// Read all 8 initial lines from c1 (including any that arrived before the sync pong)
	seenLines := make(map[string]bool)
	recordLogLine := func(raw []byte) {
		var ev struct {
			Topic string            `json:"topic"`
			Data  map[string]string `json:"data"`
		}
		if json.Unmarshal(raw, &ev) == nil && strings.HasPrefix(ev.Topic, "logs:s") {
			seenLines[ev.Data["line"]] = true
		}
	}
	for _, raw := range earlyMsgs {
		recordLogLine(raw)
	}
	for len(seenLines) < maxLogStreamsPerClient {
		_, raw, err := c1.Read(ctx)
		if err != nil {
			t.Fatalf("read log event: %v", err)
		}
		recordLogLine(raw)
	}

	// 9th concurrent log stream exceeds maxLogStreamsPerClient and must be ignored.
	wsSubscribeAndSync(t, ctx, c1, "logs:s8")
	select {
	case tgt := <-streamOpened:
		t.Fatalf("9th log stream %q was opened despite cap %d", tgt, maxLogStreamsPerClient)
	case <-time.After(120 * time.Millisecond):
	}

	// Unsubscribing logs:s0 cancels its daemon stream and frees a slot so logs:s8 succeeds.
	if err := c1.Write(ctx, websocket.MessageText, []byte(`{"type":"unsubscribe","topics":["logs:s0"]}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case closed := <-streamClosed:
		if closed != "s0" {
			t.Fatalf("closed stream = %q, want s0", closed)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for logs:s0 daemon stream cancel on unsubscribe")
	}

	wsSubscribeAndSync(t, ctx, c1, "logs:s8")
	select {
	case opened := <-streamOpened:
		if opened != "s8" {
			t.Fatalf("opened stream = %q, want s8", opened)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for logs:s8 to open after freeing slot")
	}

	// CloseAll sends 1001 GoingAway to all clients and cancels remaining active log streams on disconnect.
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		srv.Hub().CloseAll()
	}()
	for name, conn := range map[string]*websocket.Conn{"c1": c1, "c2": c2} {
		for {
			_, _, err := conn.Read(ctx)
			if err != nil {
				if code := websocket.CloseStatus(err); code != websocket.StatusGoingAway {
					t.Fatalf("%s CloseAll status = %v (err=%v), want 1001", name, code, err)
				}
				break
			}
		}
	}
	select {
	case <-closeDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for CloseAll to return")
	}
	for i := 0; i < maxLogStreamsPerClient; i++ {
		select {
		case <-streamClosed:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for remaining log streams to close on disconnect (%d/%d closed)", i, maxLogStreamsPerClient)
		}
	}
}

func TestProxyHeadersLongOpGzipAndErrors(t *testing.T) {
	largeToken := strings.Repeat("tok-", 400)
	var gotThreadEscapedPath, gotThreadBody string
	var gotAdminEscapedPath string
	var gotVaultPostBody string
	var gotRestartCalled bool

	mux := http.NewServeMux()
	mux.HandleFunc("POST /ctl/v1/admins/token", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"token": largeToken})
	})
	mux.HandleFunc("GET /ctl/v1/overview", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("POST /ctl/v1/agent/restart", func(w http.ResponseWriter, r *http.Request) {
		gotRestartCalled = true
		writeJSON(w, http.StatusOK, map[string]any{"text": "restarted"})
	})
	mux.HandleFunc("POST /ctl/v1/vault/credentials", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotVaultPostBody = string(b)
		writeJSON(w, http.StatusCreated, map[string]any{"created": true})
	})
	mux.HandleFunc("PUT /ctl/v1/threads/{id}/name", func(w http.ResponseWriter, r *http.Request) {
		gotThreadEscapedPath = r.URL.EscapedPath()
		b, _ := io.ReadAll(r.Body)
		gotThreadBody = string(b)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("DELETE /ctl/v1/admins/{identity}", func(w http.ResponseWriter, r *http.Request) {
		gotAdminEscapedPath = r.URL.EscapedPath()
		writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
	})

	const baseURL = "http://localhost:18080"
	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: baseURL, SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-proxy", "ProxyBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	doAuth := func(method, path, body, acceptEncoding string) (*http.Response, []byte) {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, ts.URL+path, r)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
		if acceptEncoding != "" {
			req.Header.Set("Accept-Encoding", acceptEncoding)
		}
		if method != http.MethodGet && method != http.MethodHead {
			req.Header.Set("Origin", baseURL)
			req.Header.Set("X-Bearbot-UI", "1")
		}
		resp, err := rawClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, data
	}

	// POST /ui/api/v1/admins/token MUST set Cache-Control: no-store and NEVER gzip-compress
	resp, data := doAuth(http.MethodPost, "/ui/api/v1/admins/token", `{}`, "gzip")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admins/token = %d %s", resp.StatusCode, data)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("admins/token Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("admins/token Content-Encoding = %q, want uncompressed", got)
	}
	if !strings.Contains(string(data), largeToken) {
		t.Fatalf("admins/token missing token payload")
	}

	// Small response (< 1024B) stays uncompressed even with Accept-Encoding: gzip
	resp, _ = doAuth(http.MethodGet, "/ui/api/v1/overview", "", "gzip")
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("small overview compressed unexpectedly: status=%d ce=%q", resp.StatusCode, resp.Header.Get("Content-Encoding"))
	}

	// Long operation route succeeds through DoRawLong
	resp, data = doAuth(http.MethodPost, "/ui/api/v1/agent/restart", `{}`, "")
	if resp.StatusCode != http.StatusOK || !gotRestartCalled || !strings.Contains(string(data), "restarted") {
		t.Fatalf("restart = %d %s called=%v", resp.StatusCode, data, gotRestartCalled)
	}

	// Mutating routes & URL-escaped IDs forwarded verbatim
	resp, _ = doAuth(http.MethodPost, "/ui/api/v1/vault/credentials", `{"name":"gh"}`, "")
	if resp.StatusCode != http.StatusCreated || gotVaultPostBody != `{"name":"gh"}` {
		t.Fatalf("vault POST = %d body=%q", resp.StatusCode, gotVaultPostBody)
	}

	resp, _ = doAuth(http.MethodPut, "/ui/api/v1/threads/qq:group%2F123/name", `{"name":"dev"}`, "")
	if resp.StatusCode != http.StatusOK || gotThreadEscapedPath != "/ctl/v1/threads/qq:group%2F123/name" || gotThreadBody != `{"name":"dev"}` {
		t.Fatalf("thread PUT = %d path=%q body=%q", resp.StatusCode, gotThreadEscapedPath, gotThreadBody)
	}

	resp, _ = doAuth(http.MethodDelete, "/ui/api/v1/admins/telegram:123", "", "")
	if resp.StatusCode != http.StatusOK || gotAdminEscapedPath != "/ctl/v1/admins/telegram:123" {
		t.Fatalf("admin DELETE = %d path=%q", resp.StatusCode, gotAdminEscapedPath)
	}

	// Unreachable daemon socket -> 502 Bad Gateway
	deadSrv := New(Options{
		BaseURL:    baseURL,
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(filepath.Join(t.TempDir(), "nope.sock")),
	})
	deadTok, _ := deadSrv.sessions.Create("pk-dead", "Dead")
	deadTS := httptest.NewServer(deadSrv.Handler())
	defer deadTS.Close()
	req, _ := http.NewRequest(http.MethodGet, deadTS.URL+"/ui/api/v1/overview", nil)
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: deadTok})
	deadResp, err := rawClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	deadResp.Body.Close()
	if deadResp.StatusCode != http.StatusBadGateway {
		t.Fatalf("unreachable daemon proxy = %d, want 502", deadResp.StatusCode)
	}
}

func TestStaticHandlerRoutingSecurityAndHeaders(t *testing.T) {
	if _, err := fs.Stat(embeddedDist, "dist/index.html"); err != nil {
		t.Skip("前端尚未构建，跳过静态资源测试")
	}

	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	noRedirect := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}

	// POST /ui/overview -> 405 Method Not Allowed
	resp, err := noRedirect.Post(ts.URL+"/ui/overview", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /ui/overview = %d, want 405", resp.StatusCode)
	}

	// HEAD /ui -> 200 HTML headers with empty body
	resp, err = noRedirect.Head(ts.URL + "/ui")
	if err != nil {
		t.Fatal(err)
	}
	headBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	assertSecurityHeaders(t, resp.Header)
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") || resp.Header.Get("Cache-Control") != "no-cache" || len(headBody) != 0 {
		t.Fatalf("HEAD /ui = %d ct=%q cc=%q len=%d", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"), len(headBody))
	}

	// SPA fallback & directory fallback return index.html with Cache-Control: no-cache
	for _, p := range []string{"/ui/overview", "/ui/subagents/sa-1", "/ui/assets", "/ui/icons"} {
		r, err := noRedirect.Get(ts.URL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		assertSecurityHeaders(t, r.Header)
		if r.StatusCode != http.StatusOK || !strings.Contains(r.Header.Get("Content-Type"), "text/html") || r.Header.Get("Cache-Control") != "no-cache" || !strings.Contains(string(b), "<div id=\"root\">") {
			t.Fatalf("GET %s = %d ct=%q cc=%q", p, r.StatusCode, r.Header.Get("Content-Type"), r.Header.Get("Cache-Control"))
		}
	}

	// Path traversal attempts never leak host or source files
	for _, p := range []string{"/ui/../../etc/passwd", "/ui/%2e%2e/server.go", "/ui/..%2f..%2fetc/passwd"} {
		r, err := noRedirect.Get(ts.URL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		bodyStr := string(b)
		if strings.Contains(bodyStr, "root:") || strings.Contains(bodyStr, "package server") {
			t.Fatalf("path traversal %s leaked content: %s", p, bodyStr)
		}
	}

	// Specific cache & MIME headers for theme-init.js, locale-init.js, icons/*, and built assets/*
	for _, script := range []string{"theme-init.js", "locale-init.js"} {
		resp, err = noRedirect.Get(ts.URL + "/ui/" + script)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/javascript") || resp.Header.Get("Cache-Control") != "no-cache" {
			t.Fatalf("%s = %d ct=%q cc=%q", script, resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"))
		}
	}

	resp, err = noRedirect.Get(ts.URL + "/ui/icons/icon-192.png")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Cache-Control") != "public, max-age=604800" {
		t.Fatalf("icons/icon-192.png = %d cc=%q", resp.StatusCode, resp.Header.Get("Cache-Control"))
	}

	entries, err := fs.ReadDir(embeddedDist, "dist/assets")
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected built files under dist/assets: %v", err)
	}
	var assetName string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".js") {
			assetName = e.Name()
			break
		}
	}
	if assetName == "" {
		t.Fatal("no built .js file found under dist/assets")
	}
	resp, err = noRedirect.Get(ts.URL + "/ui/assets/" + assetName)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("assets/%s = %d cc=%q", assetName, resp.StatusCode, resp.Header.Get("Cache-Control"))
	}
}

func TestWSClientEnqueueSaturationFrameLimitAndLogRetry(t *testing.T) {
	// 1. wsClient.enqueue 256-slot buffer saturation, expired drop, and closed drop.
	client := &wsClient{
		expiresAt: time.Now().Add(time.Hour),
		send:      make(chan []byte, 256),
		closed:    make(chan struct{}),
	}
	for i := range 300 {
		client.enqueue([]byte(fmt.Sprintf("msg-%d", i)))
	}
	if got := len(client.send); got != 256 {
		t.Fatalf("send queue len after saturation = %d, want 256", got)
	}
	if first := string(<-client.send); first != "msg-0" {
		t.Fatalf("first queued msg = %q, want msg-0", first)
	}
	// Expired client drops messages without enqueuing.
	client.expiresAt = time.Now().Add(-time.Second)
	client.enqueue([]byte("expired"))
	if got := len(client.send); got != 255 {
		t.Fatalf("expired client enqueued msg: len = %d, want 255", got)
	}
	// Closed client drops messages without enqueuing.
	client.expiresAt = time.Now().Add(time.Hour)
	close(client.closed)
	client.enqueue([]byte("after-close"))
	if got := len(client.send); got != 255 {
		t.Fatalf("closed client enqueued msg: len = %d, want 255", got)
	}

	// 2. >64 KiB inbound frame limit + pumpLogStream transient 5xx and early EOF retry.
	const baseURL = "http://localhost:18080"
	var flakyAttempts atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/logs/stream", func(w http.ResponseWriter, r *http.Request) {
		attempt := flakyAttempts.Add(1)
		switch attempt {
		case 1:
			writeJSONError(w, http.StatusServiceUnavailable, "daemon reloading")
			return
		case 2:
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(http.StatusOK)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			// Return immediately to trigger early EOF.
			return
		default:
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "{\"line\":\"recovered-after-retry\"}\n")
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			<-r.Context().Done()
		}
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    baseURL,
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
		Logger:     log.New(io.Discard, "", 0),
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"

	tok, _ := srv.sessions.Create("pk-ws", "WSClient")
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	dial := func() *websocket.Conn {
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Origin": {baseURL},
				"Cookie": {(&http.Cookie{Name: "bbui_session", Value: tok}).String()},
			},
		})
		if err != nil {
			t.Fatalf("ws dial: %v", err)
		}
		return c
	}

	// Oversized (>64 KiB) inbound frame must be rejected by server read limit.
	bigConn := dial()
	defer bigConn.Close(websocket.StatusNormalClosure, "")
	oversized := []byte(`{"type":"ping","pad":"` + strings.Repeat("x", 65*1024) + `"}`)
	_ = bigConn.Write(ctx, websocket.MessageText, oversized)
	_, _, bigErr := bigConn.Read(ctx)
	if bigErr == nil {
		t.Fatal("oversized (>64 KiB) inbound WS frame did not close connection")
	}
	if code := websocket.CloseStatus(bigErr); code != websocket.StatusMessageTooBig && code != -1 {
		t.Fatalf("oversized frame close code = %v (err=%v), want 1009 StatusMessageTooBig", code, bigErr)
	}

	// Transient 503 then early EOF on logs:flaky must retry and eventually deliver lines.
	retryConn := dial()
	defer retryConn.Close(websocket.StatusNormalClosure, "")
	wsSubscribeAndSync(t, ctx, retryConn, "logs:flaky")
	for {
		_, raw, err := retryConn.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for retried log line: %v", err)
		}
		if strings.Contains(string(raw), "recovered-after-retry") {
			break
		}
	}
	if got := flakyAttempts.Load(); got < 3 {
		t.Fatalf("flaky log stream attempts = %d, want >= 3", got)
	}
}

func TestRevalidateSessionsErrorPreservationAndWSDisconnect(t *testing.T) {
	const baseURL = "http://localhost:18080"
	var failDaemon atomic.Bool
	failDaemon.Store(true)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/auth/passkeys", func(w http.ResponseWriter, _ *http.Request) {
		if failDaemon.Load() {
			writeJSONError(w, http.StatusInternalServerError, "temporary error")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"passkeys": []map[string]string{{"keyId": "pk-keep"}},
		})
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    baseURL,
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
		Logger:     log.New(io.Discard, "", 0),
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"

	tokKeep, _ := srv.sessions.Create("pk-keep", "KeepDevice")
	tokDrop, _ := srv.sessions.Create("pk-drop", "DropDevice")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	dial := func(tok string) *websocket.Conn {
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Origin": {baseURL},
				"Cookie": {(&http.Cookie{Name: "bbui_session", Value: tok}).String()},
			},
		})
		if err != nil {
			t.Fatalf("ws dial: %v", err)
		}
		return c
	}

	wsKeep := dial(tokKeep)
	defer wsKeep.Close(websocket.StatusNormalClosure, "")
	wsDrop := dial(tokDrop)
	defer wsDrop.Close(websocket.StatusNormalClosure, "")
	wsSyncPing(t, ctx, wsKeep)
	wsSyncPing(t, ctx, wsDrop)

	// Daemon 500 preserves both sessions and leaves both WS connections open.
	srv.RevalidateSessions()
	if srv.sessions.Validate(tokKeep) == nil || srv.sessions.Validate(tokDrop) == nil {
		t.Fatal("RevalidateSessions revoked sessions despite daemon 500 error")
	}
	wsSyncPing(t, ctx, wsKeep)
	wsSyncPing(t, ctx, wsDrop)

	// Daemon 200 with only pk-keep revokes pk-drop and disconnects wsDrop with 1008.
	failDaemon.Store(false)
	srv.RevalidateSessions()
	if srv.sessions.Validate(tokDrop) != nil {
		t.Fatal("revoked session pk-drop still valid")
	}
	if srv.sessions.Validate(tokKeep) == nil {
		t.Fatal("valid session pk-keep was revoked")
	}
	_, _, dropErr := wsDrop.Read(ctx)
	if code := websocket.CloseStatus(dropErr); code != websocket.StatusPolicyViolation {
		t.Fatalf("wsDrop close code = %v (err=%v), want 1008", code, dropErr)
	}
	wsSyncPing(t, ctx, wsKeep)

	// Unreachable daemon socket also preserves existing sessions.
	deadSrv := New(Options{
		BaseURL:    baseURL,
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(filepath.Join(t.TempDir(), "missing.sock")),
		Logger:     log.New(io.Discard, "", 0),
	})
	deadTok, _ := deadSrv.sessions.Create("pk-alive", "Alive")
	deadSrv.RevalidateSessions()
	if deadSrv.sessions.Validate(deadTok) == nil {
		t.Fatal("RevalidateSessions revoked session when daemon was unreachable")
	}
}

func TestLocalHandlersSingleDateQueryAndFetchDaemonObjectErrors(t *testing.T) {
	tel, err := telemetry.OpenStore(filepath.Join(t.TempDir(), "telemetry.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Close() })

	loc := time.Now().Location()
	d1 := time.Date(2026, 6, 14, 12, 0, 0, 0, loc)
	d2 := time.Date(2026, 6, 15, 12, 0, 0, 0, loc)
	if err := tel.RecordUsage(telemetry.UsageEvent{
		TS: d1.UnixMilli(), DateLocal: "2026-06-14", Provider: "p", Model: "m", InputTokens: 100, OutputTokens: 50,
	}); err != nil {
		t.Fatal(err)
	}
	if err := tel.RecordUsage(telemetry.UsageEvent{
		TS: d2.UnixMilli(), DateLocal: "2026-06-15", Provider: "p", Model: "m", InputTokens: 300, OutputTokens: 120,
	}); err != nil {
		t.Fatal(err)
	}

	var overviewMode atomic.Int32 // 0=ok, 1=bad-json, 2=null-json, 3=503
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/overview", func(w http.ResponseWriter, _ *http.Request) {
		switch overviewMode.Load() {
		case 1:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{not-json`)
		case 2:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `null`)
		case 3:
			writeJSONError(w, http.StatusServiceUnavailable, "daemon busy")
		default:
			writeJSON(w, http.StatusOK, map[string]any{"agent": map[string]any{"state": "running"}})
		}
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
		Telemetry:  tel,
		Logger:     log.New(io.Discard, "", 0),
	})
	tok, _ := srv.sessions.Create("pk-local-err", "Browser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	get := func(path string) (int, []byte) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.AddCookie(&http.Cookie{Name: "bbui_session", Value: tok})
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, b
	}

	// Single-day date= query on telemetry summary & overview.
	code, body := get("/ui/api/v1/telemetry/summary?date=2026-06-15")
	if code != http.StatusOK || !strings.Contains(string(body), `"start":"2026-06-15"`) || !strings.Contains(string(body), `"end":"2026-06-15"`) || !strings.Contains(string(body), `"totalTokens":420`) {
		t.Fatalf("telemetry date=2026-06-15 = %d %s", code, body)
	}
	code, body = get("/ui/api/v1/overview?date=2026-06-15")
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":420`) || !strings.Contains(string(body), `"state":"running"`) {
		t.Fatalf("overview date=2026-06-15 = %d %s", code, body)
	}

	// fetchDaemonObject error handling: malformed JSON -> 502, null JSON -> 502, non-200 -> passthrough.
	overviewMode.Store(1)
	if code, body = get("/ui/api/v1/overview"); code != http.StatusBadGateway {
		t.Fatalf("malformed daemon JSON overview = %d %s, want 502", code, body)
	}
	overviewMode.Store(2)
	if code, body = get("/ui/api/v1/overview"); code != http.StatusBadGateway {
		t.Fatalf("null daemon JSON overview = %d %s, want 502", code, body)
	}
	overviewMode.Store(3)
	if code, body = get("/ui/api/v1/overview"); code != http.StatusServiceUnavailable || !strings.Contains(string(body), "daemon busy") {
		t.Fatalf("daemon 503 passthrough = %d %s, want 503", code, body)
	}
}
