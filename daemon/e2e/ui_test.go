package e2e

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"
	"golang.org/x/net/websocket"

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

func waitUIReady(t *testing.T, baseURL string) {
	t.Helper()
	client := &http.Client{Timeout: time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := client.Get(baseURL + "/ui/api/v1/auth/config")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("bearbot-ui at %s not ready within 30s (last err: %v)", baseURL, err)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestWebUIPasskeyEndToEnd(t *testing.T) {
	t.Parallel()
	uiBin := sharedUIBinary(t)
	port := pickFreePort(t)
	listen := fmt.Sprintf("127.0.0.1:%d", port)
	baseURL := fmt.Sprintf("http://localhost:%d", port)

	b := newBed(t, func(e *testenv.Env, cfg *testenv.Config) {
		e.InstallUIBinary(t, uiBin)
		cfg.UIEnabled = true
		cfg.UIListen = listen
		cfg.UIBaseURL = baseURL
		cfg.UIPasskey = true
	})
	b.start()
	b.waitState("running", 60*time.Second)
	waitUIReady(t, baseURL)

	// 1. Check GET / redirects with 307 to /ui
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	code, _, hdr := uiDo(t, noRedirect, baseURL, http.MethodGet, baseURL+"/", nil)
	if code != http.StatusTemporaryRedirect || hdr.Get("Location") != "/ui" {
		t.Fatalf("GET / = %d Location=%q, want 307 /ui", code, hdr.Get("Location"))
	}

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 30 * time.Second}

	// 2. Register new Passkey device via CLI approval
	code, body, _ := uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/register/challenge", []byte(`{"deviceName":"E2E Device"}`))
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
	code, body, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/register/finish", auth.regResponse(t, "localhost", baseURL, regOpts.Challenge))
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("register finish = %d %s", code, body)
	}
	var regDone struct {
		Passkey struct {
			KeyID string `json:"keyId"`
		} `json:"passkey"`
	}
	_ = json.Unmarshal(body, &regDone)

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
	code, body, _ = uiDo(t, client, baseURL, http.MethodPost, baseURL+"/ui/api/v1/auth/passkey/login/finish", auth.assertResponse(t, "localhost", baseURL, loginOpts.Challenge))
	if code != http.StatusOK || !strings.Contains(string(body), `"authenticated":true`) {
		t.Fatalf("login finish = %d %s", code, body)
	}

	// 4. Report telemetry via agent.sock and verify overview + telemetry summary + session endpoints
	if code := b.call(http.MethodPost, "/v1/telemetry/usage", map[string]any{
		"provider": "anthropic", "model": "claude-test", "thinkingLevel": "medium",
		"inputTokens": 300, "outputTokens": 120, "cacheReadTokens": 50, "cacheWriteTokens": 30,
		"costUsd": 0.008, "threadId": "console:main",
	}, nil); code != 200 {
		t.Fatalf("POST /v1/telemetry/usage = %d", code)
	}
	if code := b.call(http.MethodPost, "/v1/telemetry/turn", map[string]any{
		"threadId": "console:main", "channelId": "console:main",
		"totalMs": 950, "modelMs": 600, "toolMs": 200, "queueWaitMs": 10, "classifierMs": 5, "settleMs": 15, "sendMs": 20,
		"toolCalls": 1, "status": "completed",
	}, nil); code != 200 {
		t.Fatalf("POST /v1/telemetry/turn = %d", code)
	}

	code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+"/ui/api/v1/overview", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":500`) {
		t.Fatalf("overview = %d %s", code, body)
	}

	// Verify threads, incidents, snapshots, logs, diagnostics endpoints
	for _, ep := range []string{"/ui/api/v1/threads", "/ui/api/v1/session", "/ui/api/v1/incidents", "/ui/api/v1/snapshots", "/ui/api/v1/logs?target=daemon&n=10", "/ui/api/v1/diagnostics/checks", "/ui/api/v1/admins"} {
		code, body, _ = uiDo(t, client, baseURL, http.MethodGet, baseURL+ep, nil)
		if code != http.StatusOK {
			t.Fatalf("GET %s = %d %s", ep, code, body)
		}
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
	uiBin := sharedUIBinary(t)
	port := pickFreePort(t)
	listen := fmt.Sprintf("127.0.0.1:%d", port)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	b := newBed(t, func(e *testenv.Env, cfg *testenv.Config) {
		e.InstallUIBinary(t, uiBin)
		cfg.UIEnabled = true
		cfg.UIListen = listen
		cfg.UIBaseURL = baseURL
		cfg.UIPasskey = false
	})
	b.start()
	b.waitState("running", 60*time.Second)
	waitUIReady(t, baseURL)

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
