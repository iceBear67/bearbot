package e2e

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"
	"golang.org/x/net/websocket"
	_ "modernc.org/sqlite"

	"bearbot/daemon/internal/testenv"
)

var (
	uiBinOnce sync.Once
	uiBinDir  string
	uiBinPath string
	uiBinErr  error
)

func sharedUIBinary(t *testing.T) string {
	t.Helper()
	uiBinOnce.Do(func() {
		uiBinDir, uiBinErr = os.MkdirTemp("", "bearbot-ui-bin")
		if uiBinErr != nil {
			return
		}
		uiBinPath, uiBinErr = testenv.BuildUI(uiBinDir)
	})
	if uiBinErr != nil {
		t.Fatalf("BuildUI: %v", uiBinErr)
	}
	return uiBinPath
}

func cleanupUIBin() {
	if uiBinDir != "" {
		_ = os.RemoveAll(uiBinDir)
	}
}

func pickFreePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	return port
}

type e2eAuthenticator struct {
	key    *ecdsa.PrivateKey
	credID []byte
	signCt uint32
}

func newE2EAuthenticator(t *testing.T) *e2eAuthenticator {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	credID := make([]byte, 32)
	if _, err := rand.Read(credID); err != nil {
		t.Fatal(err)
	}
	return &e2eAuthenticator{key: key, credID: credID}
}

func (a *e2eAuthenticator) regResponse(t *testing.T, rpID, origin, challengeB64 string) []byte {
	t.Helper()
	clientData, _ := json.Marshal(map[string]any{"type": "webauthn.create", "challenge": challengeB64, "origin": origin})
	rpHash := sha256.Sum256([]byte(rpID))
	x, y := make([]byte, 32), make([]byte, 32)
	a.key.PublicKey.X.FillBytes(x)
	a.key.PublicKey.Y.FillBytes(y)
	coseKey, err := cbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: x, -3: y})
	if err != nil {
		t.Fatal(err)
	}
	var authData []byte
	authData = append(authData, rpHash[:]...)
	authData = append(authData, 0x45)
	var ct [4]byte
	binary.BigEndian.PutUint32(ct[:], a.signCt)
	authData = append(authData, ct[:]...)
	var aaguid [16]byte
	authData = append(authData, aaguid[:]...)
	var idLen [2]byte
	binary.BigEndian.PutUint16(idLen[:], uint16(len(a.credID)))
	authData = append(authData, idLen[:]...)
	authData = append(authData, a.credID...)
	authData = append(authData, coseKey...)

	attObj, err := cbor.Marshal(map[string]any{"fmt": "none", "attStmt": map[string]any{}, "authData": authData})
	if err != nil {
		t.Fatal(err)
	}
	idB64 := base64.RawURLEncoding.EncodeToString(a.credID)
	payload, _ := json.Marshal(map[string]any{
		"id": idB64, "rawId": idB64, "type": "public-key",
		"response": map[string]any{
			"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
			"attestationObject": base64.RawURLEncoding.EncodeToString(attObj),
		},
	})
	return payload
}

func (a *e2eAuthenticator) assertResponse(t *testing.T, rpID, origin, challengeB64 string) []byte {
	t.Helper()
	a.signCt++
	clientData, _ := json.Marshal(map[string]any{"type": "webauthn.get", "challenge": challengeB64, "origin": origin})
	rpHash := sha256.Sum256([]byte(rpID))
	var authData []byte
	authData = append(authData, rpHash[:]...)
	authData = append(authData, 0x05)
	var ct [4]byte
	binary.BigEndian.PutUint32(ct[:], a.signCt)
	authData = append(authData, ct[:]...)

	clientHash := sha256.Sum256(clientData)
	signed := append(append([]byte{}, authData...), clientHash[:]...)
	digest := sha256.Sum256(signed)
	sig, err := ecdsa.SignASN1(rand.Reader, a.key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	idB64 := base64.RawURLEncoding.EncodeToString(a.credID)
	payload, _ := json.Marshal(map[string]any{
		"id": idB64, "rawId": idB64, "type": "public-key",
		"response": map[string]any{
			"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
			"authenticatorData": base64.RawURLEncoding.EncodeToString(authData),
			"signature":         base64.RawURLEncoding.EncodeToString(sig),
		},
	})
	return payload
}

func uiDo(t *testing.T, client *http.Client, origin, method, fullURL string, rawBody []byte) (int, []byte, http.Header) {
	t.Helper()
	var body io.Reader
	if rawBody != nil {
		body = bytes.NewReader(rawBody)
	}
	req, err := http.NewRequest(method, fullURL, body)
	if err != nil {
		t.Fatal(err)
	}
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("X-Bearbot-UI", "1")
		req.Header.Set("Origin", origin)
		if rawBody != nil {
			req.Header.Set("Content-Type", "application/json")
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, fullURL, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, data, resp.Header
}

func waitUIReady(baseURL string, uiLogPath string) error {
	client := &http.Client{Timeout: time.Second}
	deadline := time.Now().Add(30 * time.Second)
	var lastErr error
	for {
		resp, err := client.Get(baseURL + "/ui/api/v1/auth/config")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
		} else {
			lastErr = err
		}
		if data, rerr := os.ReadFile(uiLogPath); rerr == nil && strings.Contains(string(data), "address already in use") {
			return fmt.Errorf("address already in use: %w", lastErr)
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("bearbot-ui at %s not ready within 30s (last err: %v)", baseURL, lastErr)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func startUIBed(t *testing.T, host string, passkey bool, prepare ...func(*testenv.Env)) (*bed, string, int) {
	t.Helper()
	uiBin := sharedUIBinary(t)
	var lastErr error
	for range 3 {
		port := pickFreePort(t)
		baseURL := fmt.Sprintf("http://%s:%d", host, port)
		b := newBed(t, func(e *testenv.Env, cfg *testenv.Config) {
			e.InstallUIBinary(t, uiBin)
			cfg.UIEnabled = true
			cfg.UIListen = fmt.Sprintf("127.0.0.1:%d", port)
			cfg.UIBaseURL = baseURL
			cfg.UIPasskey = passkey
			for _, fn := range prepare {
				fn(e)
			}
		})
		b.startRunning(false)
		err := waitUIReady(baseURL, b.env.Paths.UILog)
		if err == nil {
			return b, baseURL, port
		}
		lastErr = err
		if !strings.Contains(err.Error(), "address already in use") {
			t.Fatal(err)
		}
		b.d.Stop(t)
	}
	t.Fatalf("failed to start bearbot-ui after port retries: %v", lastErr)
	return nil, "", 0
}

func assertSecurityHeaders(t *testing.T, hdr http.Header) {
	t.Helper()
	if got := hdr.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := hdr.Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("X-Frame-Options = %q, want DENY", got)
	}
	if got := hdr.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	csp := hdr.Get("Content-Security-Policy")
	if !strings.Contains(csp, "default-src 'self'") || !strings.Contains(csp, "script-src 'self'") {
		t.Fatalf("Content-Security-Policy = %q", csp)
	}
}

func assertSessionCookieAttributes(t *testing.T, hdr http.Header) {
	t.Helper()
	cookies := (&http.Response{Header: hdr}).Cookies()
	for _, c := range cookies {
		if c.Name == "bbui_session" {
			if c.Value == "" {
				t.Fatal("bbui_session cookie value is empty")
			}
			if !c.HttpOnly {
				t.Fatalf("bbui_session HttpOnly = false: %+v", c)
			}
			if c.SameSite != http.SameSiteLaxMode {
				t.Fatalf("bbui_session SameSite = %v, want Lax", c.SameSite)
			}
			if c.Path != "/ui" {
				t.Fatalf("bbui_session Path = %q, want /ui", c.Path)
			}
			return
		}
	}
	t.Fatalf("missing bbui_session Set-Cookie header: %v", hdr.Values("Set-Cookie"))
}

func postUIIngest(t *testing.T, sockPath, path string, payload any) int {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
			},
		},
	}
	defer client.CloseIdleConnections()
	resp, err := client.Post("http://unix"+path, "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST %s -> %s: %v", sockPath, path, err)
	}
	defer resp.Body.Close()
	_, _ = io.ReadAll(resp.Body)
	return resp.StatusCode
}

func assertPeerCredRejected(t *testing.T, sockPath string) {
	t.Helper()
	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
			},
		},
	}
	defer client.CloseIdleConnections()
	for _, ep := range []string{"/ctl/v1/overview", "/ctl/v1/admins"} {
		resp, err := client.Get("http://unix" + ep)
		if err == nil {
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			t.Fatalf("unauthorized peer dialing %s %s got HTTP %d %s, want connection rejected", sockPath, ep, resp.StatusCode, body)
		}
	}
}

func TestWebUIPasskeyEndToEnd(t *testing.T) {
	t.Parallel()
	b, baseURL, port := startUIBed(t, "localhost", true)

	// 1. Check GET / redirects with 307 to /ui and includes security headers
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	code, _, hdr := uiDo(t, noRedirect, baseURL, http.MethodGet, baseURL+"/", nil)
	if code != http.StatusTemporaryRedirect || hdr.Get("Location") != "/ui" {
		t.Fatalf("GET / = %d Location=%q, want 307 /ui", code, hdr.Get("Location"))
	}
	assertSecurityHeaders(t, hdr)

	// Direct dial from this test process (PID != bearbot-ui PID) must be rejected by SO_PEERCRED.
	assertPeerCredRejected(t, b.env.Paths.UICtlSock)

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 30 * time.Second}

	// Unauthenticated /ui/api/v1/auth/me reports authenticated=false.
	code, body, hdr := uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/me", nil)
	if code != http.StatusOK {
		t.Fatalf("unauthenticated /auth/me = %d %s", code, body)
	}
	assertSecurityHeaders(t, hdr)
	var meUnauth struct {
		Authenticated bool `json:"authenticated"`
	}
	if err := json.Unmarshal(body, &meUnauth); err != nil || meUnauth.Authenticated {
		t.Fatalf("unauthenticated /auth/me body = %s err=%v", body, err)
	}

	// 2. Register new Passkey device via CLI approval
	code, body, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/register/challenge", []byte(`{"deviceName":"E2E Device"}`))
	if code != http.StatusOK {
		t.Fatalf("register challenge = %d %s", code, body)
	}
	var ch struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &ch); err != nil || !strings.HasPrefix(ch.Token, "bbui-") {
		t.Fatalf("unexpected challenge: %s", body)
	}

	// CLI approve
	out, errOut, exitCode := b.cli("ui", "approve", ch.Token)
	if exitCode != 0 || !strings.Contains(out, "E2E Device") {
		t.Fatalf("ui approve = exit %d stdout=%q stderr=%q", exitCode, out, errOut)
	}

	// Wait returns approved
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"approved"`) {
		t.Fatalf("wait = %d %s", code, body)
	}

	// Begin + Finish real ECDSA P-256 registration
	code, body, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/register/begin", []byte(fmt.Sprintf(`{"challengeId":%q}`, ch.ID)))
	if code != http.StatusOK {
		t.Fatalf("register begin = %d %s", code, body)
	}
	var regOpts struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(body, &regOpts); err != nil || regOpts.Challenge == "" {
		t.Fatalf("bad reg options: %s", body)
	}
	auth := newE2EAuthenticator(t)
	code, body, hdr = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/register/finish", auth.regResponse(t, "localhost", baseURL, regOpts.Challenge))
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("register finish = %d %s", code, body)
	}
	assertSessionCookieAttributes(t, hdr)
	var regDone struct {
		Passkey struct {
			KeyID string `json:"keyId"`
		} `json:"passkey"`
	}
	if err := json.Unmarshal(body, &regDone); err != nil || regDone.Passkey.KeyID == "" {
		t.Fatalf("register finish decode: %s (%v)", body, err)
	}

	// 3. Logout and re-login via Passkey WITHOUT any token
	code, _, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/logout", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("logout = %d", code)
	}
	code, _, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("overview after logout = %d, want 401", code)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/login/begin", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("login begin = %d %s", code, body)
	}
	var loginOpts struct {
		Challenge string `json:"challenge"`
	}
	_ = json.Unmarshal(body, &loginOpts)
	code, body, hdr = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/login/finish", auth.assertResponse(t, "localhost", baseURL, loginOpts.Challenge))
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("login finish = %d %s", code, body)
	}
	assertSessionCookieAttributes(t, hdr)

	// Authenticated /ui/api/v1/auth/me reports session details.
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/me", nil)
	if code != http.StatusOK {
		t.Fatalf("authenticated /auth/me = %d %s", code, body)
	}
	var meAuth struct {
		Authenticated bool   `json:"authenticated"`
		KeyID         string `json:"keyId"`
		DeviceName    string `json:"deviceName"`
		ExpiresAt     int64  `json:"expiresAt"`
	}
	if err := json.Unmarshal(body, &meAuth); err != nil || !meAuth.Authenticated || meAuth.KeyID != regDone.Passkey.KeyID || meAuth.DeviceName != "E2E Device" || meAuth.ExpiresAt <= 0 {
		t.Fatalf("authenticated /auth/me = %+v (%s, %v)", meAuth, body, err)
	}

	// 4. Verify removed telemetry/subagent/workflow routes return 404 on agent.sock,
	//    and report directly via bearbot-ui ingest.sock.
	for _, removed := range []string{"/v1/telemetry/usage", "/v1/telemetry/turn", "/v1/telemetry/live", "/v1/subagents/event", "/v1/workflows/event"} {
		if code := b.call(http.MethodPost, removed, map[string]any{}, nil); code != http.StatusNotFound {
			t.Fatalf("agent.sock POST %s = %d, want 404", removed, code)
		}
	}
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/telemetry/usage", map[string]any{
		"provider": "anthropic", "model": "claude-test", "thinkingLevel": "medium",
		"inputTokens": 300, "outputTokens": 120, "cacheReadTokens": 50, "cacheWriteTokens": 30,
		"costUsd": 0.008, "threadId": "console:main",
	}); code != http.StatusOK {
		t.Fatalf("ingest POST /v1/telemetry/usage = %d", code)
	}
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/telemetry/turn", map[string]any{
		"threadId": "console:main", "channelId": "console:main",
		"totalMs": 950, "modelMs": 600, "toolMs": 200, "queueWaitMs": 10, "classifierMs": 5, "settleMs": 15, "sendMs": 20,
		"toolCalls": 1, "status": "completed",
	}); code != http.StatusOK {
		t.Fatalf("ingest POST /v1/telemetry/turn = %d", code)
	}
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/subagents/event", map[string]any{
		"runId": "sa-e2e", "ts": time.Now().UnixMilli(), "kind": "started", "agent": "worker", "task": "check", "origin": "console:main",
	}); code != http.StatusOK {
		t.Fatalf("ingest POST /v1/subagents/event = %d", code)
	}
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/workflows/event", map[string]any{
		"workflowId": "wf-e2e", "ts": time.Now().UnixMilli(), "kind": "started", "name": "e2e-flow", "origin": "console:main",
	}); code != http.StatusOK {
		t.Fatalf("ingest POST /v1/workflows/event = %d", code)
	}
	if _, err := os.Stat(b.env.Paths.TelemetryDB); err != nil {
		t.Fatalf("expected telemetry.db at %s: %v", b.env.Paths.TelemetryDB, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":500`) {
		t.Fatalf("overview = %d %s", code, body)
	}
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/subagents", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"id":"sa-e2e"`) {
		t.Fatalf("subagents = %d %s", code, body)
	}
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/workflows", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"id":"wf-e2e"`) {
		t.Fatalf("workflows = %d %s", code, body)
	}

	// Verify threads, session, incidents, snapshots, logs, diagnostics, admins payloads
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/threads", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /threads = %d %s", code, body)
	}
	var threadsResp struct {
		TotalThreads int               `json:"totalThreads"`
		Threads      []json.RawMessage `json:"threads"`
	}
	if err := json.Unmarshal(body, &threadsResp); err != nil || threadsResp.Threads == nil || threadsResp.TotalThreads < 0 {
		t.Fatalf("bad /threads payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/session", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /session = %d %s", code, body)
	}
	var sessionResp struct {
		Status struct {
			State string `json:"state"`
		} `json:"status"`
		Events      []json.RawMessage `json:"events"`
		StartOffset int64             `json:"startOffset"`
		NextOffset  int64             `json:"nextOffset"`
	}
	if err := json.Unmarshal(body, &sessionResp); err != nil || sessionResp.Status.State != "running" || sessionResp.Events == nil || sessionResp.NextOffset < sessionResp.StartOffset {
		t.Fatalf("bad /session payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/incidents", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /incidents = %d %s", code, body)
	}
	var incidentsResp struct {
		Incidents []json.RawMessage `json:"incidents"`
	}
	if err := json.Unmarshal(body, &incidentsResp); err != nil || incidentsResp.Incidents == nil {
		t.Fatalf("bad /incidents payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/snapshots", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /snapshots = %d %s", code, body)
	}
	var snapshotsResp struct {
		Entries []struct {
			Ref string `json:"Ref"`
		} `json:"Entries"`
		Running string `json:"Running"`
	}
	if err := json.Unmarshal(body, &snapshotsResp); err != nil || len(snapshotsResp.Entries) == 0 || snapshotsResp.Running == "" {
		t.Fatalf("bad /snapshots payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/logs?target=daemon&n=10", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /logs = %d %s", code, body)
	}
	var logsResp struct {
		Target string   `json:"target"`
		Lines  []string `json:"lines"`
	}
	if err := json.Unmarshal(body, &logsResp); err != nil || logsResp.Target != "daemon" || len(logsResp.Lines) == 0 {
		t.Fatalf("bad /logs payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/diagnostics/checks", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /diagnostics/checks = %d %s", code, body)
	}
	var checksResp struct {
		Checks []json.RawMessage `json:"checks"`
	}
	if err := json.Unmarshal(body, &checksResp); err != nil || checksResp.Checks == nil {
		t.Fatalf("bad /diagnostics/checks payload: %s (%v)", body, err)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/admins", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /admins = %d %s", code, body)
	}
	var adminsResp struct {
		Admins []json.RawMessage `json:"admins"`
	}
	if err := json.Unmarshal(body, &adminsResp); err != nil || adminsResp.Admins == nil {
		t.Fatalf("bad /admins payload: %s (%v)", body, err)
	}

	// 5. Connect WebSocket, subscribe to overview, receive live sysmon push
	wsCfg, err := websocket.NewConfig(fmt.Sprintf("ws://localhost:%d/ui/api/v1/ws", port), baseURL)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := http.NewRequest(http.MethodGet, baseURL+"/ui", nil)
	var cookiePairs []string
	for _, c := range jar.Cookies(u.URL) {
		cookiePairs = append(cookiePairs, c.Name+"="+c.Value)
	}
	wsCfg.Header.Set("Cookie", strings.Join(cookiePairs, "; "))
	wsConn, err := websocket.DialConfig(wsCfg)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close()
	if err := websocket.Message.Send(wsConn, `{"type":"subscribe","topics":["overview"]}`); err != nil {
		t.Fatal(err)
	}
	_ = wsConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var wsMsg string
	if err := websocket.Message.Receive(wsConn, &wsMsg); err != nil {
		t.Fatalf("ws receive overview event: %v", err)
	}
	if !strings.Contains(wsMsg, `"topic":"overview"`) {
		t.Fatalf("unexpected ws message: %s", wsMsg)
	}

	// 6. CLI passkey list + revoke invalidates session & closes WebSocket
	out, errOut, exitCode = b.cli("ui", "passkey", "list")
	if exitCode != 0 || !strings.Contains(out, regDone.Passkey.KeyID) {
		t.Fatalf("ui passkey list = exit %d out=%q err=%q", exitCode, out, errOut)
	}
	out, errOut, exitCode = b.cli("ui", "passkey", "revoke", regDone.Passkey.KeyID)
	if exitCode != 0 || !strings.Contains(out, regDone.Passkey.KeyID) {
		t.Fatalf("ui passkey revoke = exit %d out=%q err=%q", exitCode, out, errOut)
	}

	// Active WebSocket must be closed by server upon passkey revocation.
	_ = wsConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		var msg string
		err := websocket.Message.Receive(wsConn, &msg)
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				t.Fatalf("WebSocket stayed open after passkey revoke: %v", err)
			}
			break
		}
	}

	// Active session must now fail with 401
	b.waitFor("session invalidated after passkey revoke", 5*time.Second, func() bool {
		c, _, _ := uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
		return c == http.StatusUnauthorized
	})

	// CLI status and ui logs work
	out, _, exitCode = b.cli("status")
	if exitCode != 0 || !strings.Contains(out, "Web UI：已启用") {
		t.Fatalf("status missing Web UI: %q", out)
	}
	out, _, exitCode = b.cli("logs", "ui", "-n", "20")
	if exitCode != 0 || !strings.Contains(out, "bearbot-ui") {
		t.Fatalf("logs ui = exit %d out=%q", exitCode, out)
	}
}

func TestWebUITokenOnlyMode(t *testing.T) {
	t.Parallel()
	b, baseURL, _ := startUIBed(t, "127.0.0.1", false)

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 30 * time.Second}

	// Passkey endpoints must return 403
	code, _, _ := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/login/begin", []byte("{}"))
	if code != http.StatusForbidden {
		t.Fatalf("passkey login in token mode = %d, want 403", code)
	}

	// Create token challenge -> CLI approve -> wait gets session
	code, body, _ := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("token challenge = %d %s", code, body)
	}
	var ch struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	_ = json.Unmarshal(body, &ch)

	_, _, exitCode := b.cli("ui", "approve", ch.Token)
	if exitCode != 0 {
		t.Fatalf("ui approve failed: %d", exitCode)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("token wait = %d %s", code, body)
	}

	code, _, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	if code != http.StatusOK {
		t.Fatalf("authenticated overview in token mode = %d", code)
	}
}

func TestWebUILegacyTelemetryMigration(t *testing.T) {
	t.Parallel()
	today := time.Now().Local().Format("2006-01-02")
	nowMs := time.Now().UnixMilli()
	var legacyPath string

	b, baseURL, _ := startUIBed(t, "127.0.0.1", false, func(e *testenv.Env) {
		if err := os.MkdirAll(e.Paths.DaemonDir, 0o700); err != nil {
			t.Fatal(err)
		}
		legacyPath = filepath.Join(e.Paths.DaemonDir, "telemetry.db")
		db, err := sql.Open("sqlite", legacyPath)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`
			CREATE TABLE usage_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts INTEGER NOT NULL,
				date_local TEXT NOT NULL,
				provider TEXT NOT NULL,
				model TEXT NOT NULL,
				thinking_level TEXT NOT NULL,
				input_tokens INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL,
				cache_read_tokens INTEGER NOT NULL,
				cache_write_tokens INTEGER NOT NULL,
				total_tokens INTEGER NOT NULL,
				cost_usd REAL NOT NULL,
				thread_id TEXT NOT NULL
			);
			INSERT INTO usage_events (ts, date_local, provider, model, thinking_level, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, thread_id)
			VALUES (?, ?, 'anthropic', 'claude-legacy', 'high', 700, 300, 0, 0, 1000, 0.02, 'console:main');
		`, nowMs, today)
		if err != nil {
			db.Close()
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	})

	if _, err := os.Lstat(legacyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("legacy telemetry.db still present at %s: %v", legacyPath, err)
	}
	if _, err := os.Lstat(b.env.Paths.TelemetryDB); err != nil {
		t.Fatalf("migrated telemetry.db missing at %s: %v", b.env.Paths.TelemetryDB, err)
	}

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 30 * time.Second}
	code, body, _ := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("token challenge = %d %s", code, body)
	}
	var ch struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	_ = json.Unmarshal(body, &ch)
	if _, _, exitCode := b.cli("ui", "approve", ch.Token); exitCode != 0 {
		t.Fatalf("ui approve failed: %d", exitCode)
	}
	if code, body, _ := uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil); code != http.StatusOK {
		t.Fatalf("token wait = %d %s", code, body)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/telemetry/summary", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":1000`) {
		t.Fatalf("migrated telemetry summary = %d %s", code, body)
	}
}
