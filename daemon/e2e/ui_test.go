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
	"syscall"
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

	// Security headers on public auth config endpoint.
	code, _, hdr := uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/config", nil)
	if code != http.StatusOK {
		t.Fatalf("auth/config = %d, want 200", code)
	}
	assertSecurityHeaders(t, hdr)

	// CSRF rejection: missing X-Bearbot-UI header and wrong Origin must both return 403.
	reqNoHdr, _ := http.NewRequest(http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", bytes.NewReader([]byte("{}")))
	reqNoHdr.Header.Set("Origin", baseURL)
	reqNoHdr.Header.Set("Content-Type", "application/json")
	respNoHdr, err := client.Do(reqNoHdr)
	if err != nil {
		t.Fatal(err)
	}
	respNoHdr.Body.Close()
	if respNoHdr.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without X-Bearbot-UI = %d, want 403", respNoHdr.StatusCode)
	}
	assertSecurityHeaders(t, respNoHdr.Header)

	code, _, _ = uiDo(t, client, "http://evil.example", http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", []byte("{}"))
	if code != http.StatusForbidden {
		t.Fatalf("POST with evil Origin = %d, want 403", code)
	}

	// Passkey endpoints must return 403.
	code, _, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/login/begin", []byte("{}"))
	if code != http.StatusForbidden {
		t.Fatalf("passkey login in token mode = %d, want 403", code)
	}

	// Create token challenge -> CLI approve -> wait gets session cookie with strict attributes.
	code, body, chHdr := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("token challenge = %d %s", code, body)
	}
	var challengeCookie *http.Cookie
	for _, c := range (&http.Response{Header: chHdr}).Cookies() {
		if c.Name == "bbui_challenge" {
			challengeCookie = c
		}
	}
	if challengeCookie == nil || challengeCookie.Value == "" {
		t.Fatalf("missing bbui_challenge Set-Cookie header: %v", chHdr.Values("Set-Cookie"))
	}
	var ch struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &ch); err != nil || ch.ID == "" || !strings.HasPrefix(ch.Token, "bbui-") {
		t.Fatalf("unexpected token challenge: %s (%v)", body, err)
	}

	_, _, exitCode := b.cli("ui", "approve", ch.Token)
	if exitCode != 0 {
		t.Fatalf("ui approve failed: %d", exitCode)
	}

	code, body, hdr = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("token wait = %d %s", code, body)
	}
	assertSecurityHeaders(t, hdr)
	assertSessionCookieAttributes(t, hdr)

	// Token replay rejection:
	// 1) Re-approving the same token via CLI fails.
	if _, _, replayExit := b.cli("ui", "approve", ch.Token); replayExit == 0 {
		t.Fatal("re-approving consumed token unexpectedly succeeded")
	}
	// 2) Re-polling with the same client fails with 403 because consumption cleared bbui_challenge.
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusForbidden {
		t.Fatalf("replay wait after cookie clear = %d %s, want 403", code, body)
	}
	// 3) Replaying the captured bbui_challenge cookie on a fresh client returns consumed without issuing a session.
	replayReq, err := http.NewRequest(http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if err != nil {
		t.Fatal(err)
	}
	replayReq.AddCookie(challengeCookie)
	freshClient := &http.Client{Timeout: 30 * time.Second}
	replayResp, err := freshClient.Do(replayReq)
	if err != nil {
		t.Fatal(err)
	}
	replayBody, _ := io.ReadAll(replayResp.Body)
	replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusOK || strings.Contains(string(replayBody), `"authenticated":true`) || !strings.Contains(string(replayBody), `"consumed"`) {
		t.Fatalf("replayed challenge cookie wait = %d %s, want 200 consumed without authenticated:true", replayResp.StatusCode, replayBody)
	}
	for _, c := range replayResp.Cookies() {
		if c.Name == "bbui_session" && c.Value != "" {
			t.Fatalf("replay wait unexpectedly issued bbui_session cookie: %+v", c)
		}
	}
	// 4) Unbound client without challenge cookie is rejected with 403.
	code, body, _ = uiDo(t, freshClient, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusForbidden {
		t.Fatalf("unbound client replay wait = %d %s, want 403", code, body)
	}

	code, _, hdr = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	if code != http.StatusOK {
		t.Fatalf("authenticated overview in token mode = %d", code)
	}
	assertSecurityHeaders(t, hdr)
}

func loginTokenOnly(t *testing.T, b *bed, client *http.Client, baseURL string) {
	t.Helper()
	code, body, _ := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/token/challenge", []byte("{}"))
	if code != http.StatusOK {
		t.Fatalf("token challenge = %d %s", code, body)
	}
	var ch struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &ch); err != nil || ch.ID == "" || ch.Token == "" {
		t.Fatalf("decode token challenge: %s (%v)", body, err)
	}
	if out, errOut, exitCode := b.cli("ui", "approve", ch.Token); exitCode != 0 {
		t.Fatalf("ui approve failed: exit=%d out=%q err=%q", exitCode, out, errOut)
	}
	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/auth/challenges/"+ch.ID+"/wait", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("token wait = %d %s", code, body)
	}
}

func TestWebUIDaemonResponseLimit(t *testing.T) {
	t.Parallel()
	b, baseURL, _ := startUIBed(t, "127.0.0.1", false)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 2 * time.Minute}
	loginTokenOnly(t, b, client, baseURL)

	const limit = 32 << 20
	diagnosticsURL := baseURL + "/ui/api/v1/diagnostics"
	runCheck := func(extraBytes int) (int, []byte) {
		t.Helper()
		// Each '<' takes six bytes in the JSON report (\u003c).
		b.ext("large-error.ts", fmt.Sprintf(`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    throw new Error("trial error" + "<".repeat(%d) + "x".repeat(%d));
  });
}
`, extraBytes/6, extraBytes%6))
		code, body, _ := uiDo(t, client, baseURL, http.MethodPost, diagnosticsURL+"/check", []byte("{}"))
		return code, body
	}
	code, baseline := runCheck(0)
	if code != http.StatusOK || !bytes.Contains(baseline, []byte(`"error":"trial error"`)) {
		t.Fatalf("initial check = %d %s", code, baseline)
	}
	code, report := runCheck(limit - len(baseline))
	if code != http.StatusOK || len(report) != limit {
		t.Fatalf("check at limit = HTTP %d, %d bytes", code, len(report))
	}
	var result struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(report, &result); err != nil || result.ID == "" {
		t.Fatalf("check report id = %q, err = %v", result.ID, err)
	}
	code, saved, _ := uiDo(t, client, baseURL, http.MethodGet, diagnosticsURL+"/checks/"+result.ID, nil)
	if code != http.StatusOK || !bytes.Equal(saved, report) {
		t.Fatalf("saved check at limit = HTTP %d, %d bytes", code, len(saved))
	}

	assertTooLarge := func(code int, body []byte) {
		t.Helper()
		var failure struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		if code != http.StatusBadGateway || json.Unmarshal(body, &failure) != nil ||
			failure.Code != "daemon_response_too_large" || failure.Error != "守护进程响应体超过 32 MiB" {
			t.Fatalf("oversized response = HTTP %d, %.200s", code, body)
		}
	}
	code, body, _ := uiDo(t, client, baseURL, http.MethodGet, diagnosticsURL+"/checks", nil)
	assertTooLarge(code, body)
	assertTooLarge(runCheck(limit + 1 - len(baseline)))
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
		// Seed a real SQLite WAL-mode database in a staging dir with uncheckpointed -wal/-shm
		// containing rows across both usage_events and turn_metrics, then copy all three files
		// before closing the staging connection so real WAL frames are migrated.
		stagingDir := t.TempDir()
		stagingDB := filepath.Join(stagingDir, "telemetry.db")
		db, err := sql.Open("sqlite", stagingDB)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`
			PRAGMA journal_mode=WAL;
			PRAGMA wal_autocheckpoint=0;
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
			CREATE TABLE turn_metrics (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts INTEGER NOT NULL,
				thread_id TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				total_ms INTEGER NOT NULL,
				model_ms INTEGER NOT NULL,
				tool_ms INTEGER NOT NULL,
				queue_wait_ms INTEGER NOT NULL,
				classifier_ms INTEGER NOT NULL,
				settle_ms INTEGER NOT NULL,
				send_ms INTEGER NOT NULL,
				tool_calls INTEGER NOT NULL,
				status TEXT NOT NULL
			);
			INSERT INTO usage_events (ts, date_local, provider, model, thinking_level, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, thread_id)
			VALUES (?, ?, 'anthropic', 'claude-legacy', 'high', 700, 300, 0, 0, 1000, 0.02, 'console:main');
			INSERT INTO turn_metrics (ts, thread_id, channel_id, total_ms, model_ms, tool_ms, queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status)
			VALUES (?, 'console:main', 'console:main', 1234, 800, 200, 10, 5, 19, 200, 2, 'completed');
		`, nowMs, today, nowMs)
		if err != nil {
			db.Close()
			t.Fatal(err)
		}

		legacyPath = filepath.Join(e.Paths.DaemonDir, "telemetry.db")
		for _, sfx := range []string{"", "-wal", "-shm"} {
			data, rerr := os.ReadFile(stagingDB + sfx)
			if rerr != nil {
				db.Close()
				t.Fatalf("read staging telemetry%s: %v", sfx, rerr)
			}
			if sfx == "-wal" && len(data) == 0 {
				db.Close()
				t.Fatal("expected non-empty staging -wal file")
			}
			if werr := os.WriteFile(legacyPath+sfx, data, 0o600); werr != nil {
				db.Close()
				t.Fatal(werr)
			}
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	})

	for _, sfx := range []string{"", "-wal", "-shm"} {
		if _, err := os.Lstat(legacyPath + sfx); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("legacy telemetry.db%s still present at %s: %v", sfx, legacyPath+sfx, err)
		}
	}
	if _, err := os.Lstat(b.env.Paths.TelemetryDB); err != nil {
		t.Fatalf("migrated telemetry.db missing at %s: %v", b.env.Paths.TelemetryDB, err)
	}

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 30 * time.Second}
	loginTokenOnly(t, b, client, baseURL)

	type telemetrySummary struct {
		Total struct {
			TotalTokens int64 `json:"totalTokens"`
		} `json:"total"`
		Latencies struct {
			SampleCount int `json:"sampleCount"`
		} `json:"latencies"`
		RecentTurns []struct {
			TotalMs int64 `json:"totalMs"`
		} `json:"recentTurns"`
	}

	code, body, _ := uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/telemetry/summary", nil)
	var sum telemetrySummary
	if code != http.StatusOK || json.Unmarshal(body, &sum) != nil {
		t.Fatalf("migrated telemetry summary = %d %s", code, body)
	}
	if sum.Total.TotalTokens != 1000 || sum.Latencies.SampleCount != 1 || len(sum.RecentTurns) != 1 || sum.RecentTurns[0].TotalMs != 1234 {
		t.Fatalf("unexpected migrated telemetry summary: %+v (%s)", sum, body)
	}

	// Post-migration writes through ingest.sock must succeed and persist alongside migrated rows.
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/telemetry/usage", map[string]any{
		"provider": "anthropic", "model": "claude-new", "thinkingLevel": "medium",
		"inputTokens": 200, "outputTokens": 50, "cacheReadTokens": 0, "cacheWriteTokens": 0,
		"costUsd": 0.005, "threadId": "console:main",
	}); code != http.StatusOK {
		t.Fatalf("post-migration ingest usage = %d", code)
	}
	if code := postUIIngest(t, b.env.Paths.UIIngestSock, "/v1/telemetry/turn", map[string]any{
		"threadId": "console:main", "channelId": "console:main",
		"totalMs": 555, "modelMs": 300, "toolMs": 100, "queueWaitMs": 5, "classifierMs": 5, "settleMs": 10, "sendMs": 15,
		"toolCalls": 1, "status": "completed",
	}); code != http.StatusOK {
		t.Fatalf("post-migration ingest turn = %d", code)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/telemetry/summary", nil)
	var sumAfter telemetrySummary
	if code != http.StatusOK || json.Unmarshal(body, &sumAfter) != nil {
		t.Fatalf("post-migration telemetry summary = %d %s", code, body)
	}
	if sumAfter.Total.TotalTokens != 1250 || sumAfter.Latencies.SampleCount != 2 || len(sumAfter.RecentTurns) != 2 {
		t.Fatalf("unexpected post-migration telemetry summary: %+v (%s)", sumAfter, body)
	}
}

func TestWebUICrashRestartAndPeerCredSwitchover(t *testing.T) {
	t.Parallel()
	b, baseURL, port := startUIBed(t, "127.0.0.1", false)

	jar1, _ := cookiejar.New(nil)
	client1 := &http.Client{Jar: jar1, Timeout: 30 * time.Second}
	loginTokenOnly(t, b, client1, baseURL)

	type overviewUI struct {
		UI struct {
			Running  bool `json:"running"`
			PID      int  `json:"pid"`
			Starts   int  `json:"starts"`
			Restarts int  `json:"restarts"`
		} `json:"ui"`
	}

	code, body, _ := uiDo(t, client1, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	var before overviewUI
	if code != http.StatusOK || json.Unmarshal(body, &before) != nil {
		t.Fatalf("initial overview = %d %s", code, body)
	}
	if !before.UI.Running || before.UI.PID <= 0 || before.UI.Restarts != 0 {
		t.Fatalf("unexpected initial UI info: %+v (%s)", before.UI, body)
	}
	oldPID := before.UI.PID

	// Crash bearbot-ui with SIGKILL and wait for SupervisedChild to restart it with a new PID.
	if err := syscall.Kill(oldPID, syscall.SIGKILL); err != nil {
		t.Fatalf("SIGKILL bearbot-ui pid %d: %v", oldPID, err)
	}
	b.waitFor("bearbot-ui restarted with new PID", 30*time.Second, func() bool {
		out, _, exitCode := b.cli("status")
		if exitCode != 0 || !strings.Contains(out, "Web UI：已启用") {
			return false
		}
		if strings.Contains(out, fmt.Sprintf("PID %d", oldPID)) {
			return false
		}
		return strings.Contains(out, "进程：运行中（PID ")
	})
	if err := waitUIReady(baseURL, b.env.Paths.UILog); err != nil {
		t.Fatalf("bearbot-ui did not recover after SIGKILL: %v", err)
	}

	// Authenticate against the restarted bearbot-ui (proves ui-ctl.sock SO_PEERCRED accepts the new PID).
	jar2, _ := cookiejar.New(nil)
	client2 := &http.Client{Jar: jar2, Timeout: 30 * time.Second}
	loginTokenOnly(t, b, client2, baseURL)

	code, body, _ = uiDo(t, client2, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	var after overviewUI
	if code != http.StatusOK || json.Unmarshal(body, &after) != nil {
		t.Fatalf("post-restart overview = %d %s", code, body)
	}
	if !after.UI.Running || after.UI.PID <= 0 || after.UI.PID == oldPID || after.UI.Restarts < 1 {
		t.Fatalf("unexpected post-restart UI info: before=%+v after=%+v", before.UI, after.UI)
	}

	// Unauthorized peer must still be rejected on ui-ctl.sock after PID switchover.
	assertPeerCredRejected(t, b.env.Paths.UICtlSock)

	// WebSocket and daemon event stream must recover after crash-restart.
	wsCfg, err := websocket.NewConfig(fmt.Sprintf("ws://127.0.0.1:%d/ui/api/v1/ws", port), baseURL)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := http.NewRequest(http.MethodGet, baseURL+"/ui", nil)
	var cookiePairs []string
	for _, c := range jar2.Cookies(u.URL) {
		cookiePairs = append(cookiePairs, c.Name+"="+c.Value)
	}
	wsCfg.Header.Set("Cookie", strings.Join(cookiePairs, "; "))
	wsConn, err := websocket.DialConfig(wsCfg)
	if err != nil {
		t.Fatalf("post-restart ws dial: %v", err)
	}
	defer wsConn.Close()
	if err := websocket.Message.Send(wsConn, `{"type":"subscribe","topics":["overview"]}`); err != nil {
		t.Fatal(err)
	}
	_ = wsConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var wsMsg string
	if err := websocket.Message.Receive(wsConn, &wsMsg); err != nil {
		t.Fatalf("post-restart ws receive overview event: %v", err)
	}
	if !strings.Contains(wsMsg, `"topic":"overview"`) {
		t.Fatalf("unexpected post-restart ws message: %s", wsMsg)
	}
}
