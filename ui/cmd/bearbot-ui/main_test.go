package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func buildBearbotUIBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "bearbot-ui")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go build bearbot-ui failed: %v\n%s", err, out)
	}
	return bin
}

func TestMainFlagValidationAndBindError(t *testing.T) {
	bin := buildBearbotUIBinary(t)

	uidStr := strconv.Itoa(os.Getuid())
	for _, tc := range []struct {
		name     string
		args     []string
		wantCode int
		wantText string
	}{
		{
			name:     "missing ctl-sock",
			args:     nil,
			wantCode: 2,
			wantText: "缺少 --ctl-sock 参数",
		},
		{
			name:     "missing ingest-sock",
			args:     []string{"--ctl-sock", "/tmp/x.sock"},
			wantCode: 2,
			wantText: "缺少 --ingest-sock 参数",
		},
		{
			name:     "missing telemetry-db",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock"},
			wantCode: 2,
			wantText: "缺少 --telemetry-db 参数",
		},
		{
			name:     "missing agent-uid",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db"},
			wantCode: 2,
			wantText: "缺少或无效的 --agent-uid 参数",
		},
		{
			name:     "zero session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "0s"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "negative session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "-5m"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "invalid session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "notaduration"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "unknown flag",
			args:     []string{"--unknown-flag"},
			wantCode: 2,
			wantText: "flag provided but not defined",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(bin, tc.args...)
			out, err := cmd.CombinedOutput()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || exitErr.ExitCode() != tc.wantCode {
				t.Fatalf("exit = (%v, code=%v), want code %d; output=%s", err, exitErr, tc.wantCode, out)
			}
			if !strings.Contains(string(out), tc.wantText) {
				t.Fatalf("stderr = %q, want substring %q", string(out), tc.wantText)
			}
		})
	}

	// Listen bind error on already-occupied TCP port returns exit code 1.
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()

	tmp := t.TempDir()
	cmd := exec.Command(bin,
		"--ctl-sock", filepath.Join(tmp, "ctl.sock"),
		"--ingest-sock", filepath.Join(tmp, "ingest.sock"),
		"--telemetry-db", filepath.Join(tmp, "telemetry.db"),
		"--agent-uid", uidStr,
		"--listen", occupied.Addr().String(),
	)
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
		t.Fatalf("bind error exit = %v, want exit code 1; output=%s", err, out)
	}
	if !strings.Contains(string(out), "监听") {
		t.Fatalf("bind error stderr = %q, want listen error", string(out))
	}
}

func TestRunStartupEventPumpAndGracefulShutdown(t *testing.T) {
	bin := buildBearbotUIBinary(t)

	eventsConnected := make(chan struct{}, 1)
	pushEvent := make(chan string, 4)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		flusher.Flush()
		select {
		case eventsConnected <- struct{}{}:
		default:
		}
		for {
			select {
			case <-r.Context().Done():
				return
			case line := <-pushEvent:
				_, _ = io.WriteString(w, line+"\n")
				flusher.Flush()
			}
		}
	})
	mux.HandleFunc("GET /ctl/v1/auth/passkeys", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"passkeys":[]}`)
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"ch-main","token":"bbui-test","purpose":"token_login","status":"pending"}`)
	})
	mux.HandleFunc("POST /ctl/v1/auth/challenge/ch-main/wait", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"ch-main","purpose":"token_login","deviceName":"MainTest","status":"approved"}`)
	})
	mux.HandleFunc("POST /ctl/v1/auth/token/consume", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"ch-main","deviceName":"MainTest"}`)
	})

	tmp := t.TempDir()
	sock := filepath.Join(tmp, "ui-ctl.sock")
	ingestSock := filepath.Join(tmp, "ingest.sock")
	telemetryDB := filepath.Join(tmp, "telemetry.db")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ctlSrv := &http.Server{Handler: mux}
	go ctlSrv.Serve(ln)
	t.Cleanup(func() {
		ctlSrv.Close()
		ln.Close()
	})

	const baseURL = "http://localhost:18080"
	cmd := exec.Command(bin,
		"--ctl-sock", sock,
		"--ingest-sock", ingestSock,
		"--telemetry-db", telemetryDB,
		"--agent-uid", strconv.Itoa(os.Getuid()),
		"--listen", "127.0.0.1:0",
		"--base-url", baseURL,
		"--session-ttl", "1h",
	)
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil && cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})

	addrCh := make(chan string, 1)
	addrRe := regexp.MustCompile(`已启动，监听 (127\.0\.0\.1:\d+)`)
	go func() {
		scanner := bufio.NewScanner(stderrPipe)
		for scanner.Scan() {
			line := scanner.Text()
			if m := addrRe.FindStringSubmatch(line); len(m) == 2 {
				select {
				case addrCh <- m[1]:
				default:
				}
			}
		}
	}()

	var listenAddr string
	select {
	case listenAddr = <-addrCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bearbot-ui startup log")
	}

	select {
	case <-eventsConnected:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bearbot-ui to connect to /ctl/v1/events")
	}

	// Obtain a real session cookie through the HTTP auth flow.
	httpClient := &http.Client{Timeout: 5 * time.Second}
	chReq, _ := http.NewRequest(http.MethodPost, "http://"+listenAddr+"/ui/api/v1/auth/token/challenge", strings.NewReader(`{"deviceName":"MainTest"}`))
	chReq.Header.Set("Origin", baseURL)
	chReq.Header.Set("X-Bearbot-UI", "1")
	chResp, err := httpClient.Do(chReq)
	if err != nil {
		t.Fatalf("create challenge: %v", err)
	}
	chCookies := chResp.Cookies()
	chResp.Body.Close()
	if chResp.StatusCode != http.StatusOK || len(chCookies) == 0 {
		t.Fatalf("create challenge = %d cookies=%v", chResp.StatusCode, chCookies)
	}

	waitReq, _ := http.NewRequest(http.MethodGet, "http://"+listenAddr+"/ui/api/v1/auth/challenges/ch-main/wait", nil)
	for _, c := range chCookies {
		waitReq.AddCookie(c)
	}
	waitResp, err := httpClient.Do(waitReq)
	if err != nil {
		t.Fatalf("wait challenge: %v", err)
	}
	var sessionCookie *http.Cookie
	for _, c := range waitResp.Cookies() {
		if c.Name == "bbui_session" && c.Value != "" {
			sessionCookie = c
		}
	}
	waitResp.Body.Close()
	if waitResp.StatusCode != http.StatusOK || sessionCookie == nil {
		t.Fatalf("wait challenge = %d sessionCookie=%v", waitResp.StatusCode, sessionCookie)
	}

	// Open an active WebSocket connection and verify event pump end-to-end.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, "ws://"+listenAddr+"/ui/api/v1/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Origin": {baseURL},
			"Cookie": {sessionCookie.String()},
		},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	subMsg, _ := json.Marshal(map[string]any{"type": "subscribe", "topics": []string{"overview"}})
	if err := wsConn.Write(ctx, websocket.MessageText, subMsg); err != nil {
		t.Fatal(err)
	}
	if err := wsConn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	_, pongRaw, err := wsConn.Read(ctx)
	if err != nil || !strings.Contains(string(pongRaw), `"pong"`) {
		t.Fatalf("expected pong, got (%q, %v)", pongRaw, err)
	}

	pushEvent <- `{"topic":"overview","ts":1234,"data":{"kind":"from_daemon"}}`
	_, evRaw, err := wsConn.Read(ctx)
	if err != nil || !strings.Contains(string(evRaw), "from_daemon") {
		t.Fatalf("expected pushed daemon event, got (%q, %v)", evRaw, err)
	}

	// Post telemetry directly to ingest.sock and verify WebSocket broadcast + HTTP telemetry summary.
	ingestClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", ingestSock)
			},
		},
	}
	defer ingestClient.CloseIdleConnections()
	ingResp, err := ingestClient.Post("http://unix/v1/telemetry/usage", "application/json", strings.NewReader(`{"provider":"p","model":"m","inputTokens":70,"outputTokens":30}`))
	if err != nil {
		t.Fatalf("post ingest usage: %v", err)
	}
	ingResp.Body.Close()
	if ingResp.StatusCode != http.StatusOK {
		t.Fatalf("ingest usage status = %d", ingResp.StatusCode)
	}
	_, telEvRaw, err := wsConn.Read(ctx)
	if err != nil || !strings.Contains(string(telEvRaw), "telemetry_updated") {
		t.Fatalf("expected telemetry_updated ws event, got (%q, %v)", telEvRaw, err)
	}
	sumReq, _ := http.NewRequest(http.MethodGet, "http://"+listenAddr+"/ui/api/v1/telemetry/summary", nil)
	sumReq.AddCookie(sessionCookie)
	sumResp, err := httpClient.Do(sumReq)
	if err != nil {
		t.Fatalf("get telemetry summary: %v", err)
	}
	sumBody, _ := io.ReadAll(sumResp.Body)
	sumResp.Body.Close()
	if sumResp.StatusCode != http.StatusOK || !strings.Contains(string(sumBody), `"totalTokens":100`) {
		t.Fatalf("telemetry summary = %d %s", sumResp.StatusCode, sumBody)
	}

	// Send SIGINT -> active WS client must receive StatusGoingAway (1001) and process exits 0.
	if err := cmd.Process.Signal(syscall.SIGINT); err != nil {
		t.Fatalf("send SIGINT: %v", err)
	}
	_, _, wsErr := wsConn.Read(ctx)
	if code := websocket.CloseStatus(wsErr); code != websocket.StatusGoingAway {
		t.Fatalf("ws close code on SIGINT = %v (err=%v), want 1001 StatusGoingAway", code, wsErr)
	}

	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case err := <-waitDone:
		if err != nil {
			t.Fatalf("bearbot-ui exited with error after SIGINT: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("bearbot-ui did not exit promptly after SIGINT")
	}
	if _, err := os.Stat(ingestSock); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ingest.sock not unlinked after shutdown: %v", err)
	}
}
