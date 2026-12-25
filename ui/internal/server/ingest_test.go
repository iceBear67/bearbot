package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/sys/unix"

	"bearbot/ui/internal/ctlclient"
	"bearbot/ui/internal/subagent"
	"bearbot/ui/internal/telemetry"
	"bearbot/ui/internal/workflow"
)

func postIngestJSON(h http.Handler, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestListenIngestUnixPeerCredUIDCheck(t *testing.T) {
	uid := uint32(os.Getuid())

	for _, tc := range []struct {
		name      string
		agentUID  uint32
		wantAllow bool
	}{
		{name: "matching agent uid allowed", agentUID: uid, wantAllow: true},
		{name: "mismatched uid rejected", agentUID: uid + 1, wantAllow: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sockDir, err := os.MkdirTemp("/tmp", "bb-ui-ingest-*")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
			sockPath := filepath.Join(sockDir, "ingest.sock")

			ln, err := ListenIngestUnix(sockPath, tc.agentUID, log.New(io.Discard, "", 0))
			if err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(sockPath)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != 0o660 {
				t.Fatalf("ingest.sock perm = %o, want 0660", info.Mode().Perm())
			}

			var handled atomic.Int32
			srv := &http.Server{
				Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					handled.Add(1)
					writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
				}),
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = srv.Serve(ln)
			}()
			t.Cleanup(func() {
				_ = srv.Close()
				<-done
			})

			client := &http.Client{
				Timeout: 3 * time.Second,
				Transport: &http.Transport{
					DisableKeepAlives: true,
					DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
						return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
					},
				},
			}
			defer client.CloseIdleConnections()

			resp, err := client.Post("http://unix/v1/telemetry/usage", "application/json", strings.NewReader(`{}`))
			if tc.wantAllow {
				if err != nil {
					t.Fatalf("allowed uid failed: %v", err)
				}
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK || handled.Load() != 1 {
					t.Fatalf("status=%d handled=%d", resp.StatusCode, handled.Load())
				}
			} else {
				if err == nil {
					resp.Body.Close()
					t.Fatalf("rejected uid got HTTP %d", resp.StatusCode)
				}
				if handled.Load() != 0 {
					t.Fatalf("handler ran %d times for rejected uid", handled.Load())
				}
			}
		})
	}
}

func TestIngestTelemetryLiveSubagentWorkflowAndAggregation(t *testing.T) {
	tel, err := telemetry.OpenStore(filepath.Join(t.TempDir(), "telemetry.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Close() })

	var sawSessionQuery string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/overview", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"agent":     map[string]any{"state": "running"},
			"gateway":   map[string]any{"connected": true},
			"platforms": []any{},
		})
	})
	mux.HandleFunc("GET /ctl/v1/session", func(w http.ResponseWriter, r *http.Request) {
		sawSessionQuery = r.URL.RawQuery
		writeJSON(w, http.StatusOK, map[string]any{
			"status":      map[string]any{"state": "running"},
			"events":      []any{},
			"startOffset": 0,
			"nextOffset":  0,
			"hasMore":     false,
			"reset":       r.URL.Query().Get("forceReset") == "1",
		})
	})
	mux.HandleFunc("GET /ctl/v1/threads/{id}/messages", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"threadId": r.PathValue("id"),
			"messages": []any{map[string]any{"seq": 1, "text": "hello"}},
		})
	})

	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
		Ctl:        ctlclient.New(sock),
		Telemetry:  tel,
		Logger:     log.New(io.Discard, "", 0),
	})
	token, _ := srv.sessions.Create("pk-local", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ingest := srv.IngestHandler()

	// Subscribe to WebSocket topics before ingesting events.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ui/api/v1/ws"
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Origin": {"http://localhost:18080"},
			"Cookie": {(&http.Cookie{Name: "bbui_session", Value: token}).String()},
		},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	wsSubscribeAndSync(t, ctx, wsConn, "overview", "session", "subagents", "subagent:sa-1", "workflows", "workflow:wf-1")

	readWS := func() wsServerMsg {
		t.Helper()
		_, raw, err := wsConn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read: %v", err)
		}
		var msg wsServerMsg
		if err := json.Unmarshal(raw, &msg); err != nil {
			t.Fatalf("ws unmarshal %s: %v", raw, err)
		}
		return msg
	}

	// 1. Ingest usage & turn telemetry.
	rec := postIngestJSON(ingest, "/v1/telemetry/usage", `{
		"provider":"anthropic","model":"claude-test","thinkingLevel":"medium",
		"inputTokens":300,"outputTokens":120,"cacheReadTokens":50,"cacheWriteTokens":30,
		"costUsd":0.008,"threadId":"telegram:42"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("usage ingest = %d %s", rec.Code, rec.Body.String())
	}
	if ev := readWS(); ev.Topic != "overview" {
		t.Fatalf("usage ws topic = %q, want overview", ev.Topic)
	}

	rec = postIngestJSON(ingest, "/v1/telemetry/turn", `{
		"threadId":"telegram:42","channelId":"telegram:42",
		"totalMs":800,"modelMs":500,"toolMs":200,"queueWaitMs":10,"classifierMs":20,"settleMs":30,"sendMs":40,
		"toolCalls":2,"status":"completed"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("turn ingest = %d %s", rec.Code, rec.Body.String())
	}
	if ev := readWS(); ev.Topic != "overview" {
		t.Fatalf("turn ws topic = %q, want overview", ev.Topic)
	}

	// 2. Ingest live session state -> broadcasts session + overview session_meta.
	rec = postIngestJSON(ingest, "/v1/telemetry/live", `{"ts":1000,"kind":"state","phase":"thinking","provider":"anthropic","modelId":"claude-test","thinkingLevel":"medium","threadId":"telegram:42"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("live ingest = %d %s", rec.Code, rec.Body.String())
	}
	ev1, ev2 := readWS(), readWS()
	if ev1.Topic != "session" || ev2.Topic != "overview" {
		t.Fatalf("live ws topics = (%q, %q), want (session, overview)", ev1.Topic, ev2.Topic)
	}

	// 3. Ingest subagent events & reject invalid JSON / unknown fields / bad ID / bad kind.
	for _, body := range []string{
		`{"runId":`,
		`{"runId":"sa-1","kind":"started","unknownField":true}`,
		`{"runId":"../bad","kind":"started"}`,
		`{"runId":"sa-1","kind":"completed"}`,
	} {
		bad := postIngestJSON(ingest, "/v1/subagents/event", body)
		if bad.Code != http.StatusBadRequest {
			t.Fatalf("bad subagent %q = %d %s, want 400", body, bad.Code, bad.Body.String())
		}
	}
	rec = postIngestJSON(ingest, "/v1/subagents/event", `{"runId":"sa-1","ts":100,"kind":"started","agent":"worker","task":"inspect","origin":"telegram:42"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("subagent started = %d %s", rec.Code, rec.Body.String())
	}
	saEv1, saEv2 := readWS(), readWS()
	if saEv1.Topic != "subagents" || saEv2.Topic != "subagent:sa-1" {
		t.Fatalf("subagent ws topics = (%q, %q)", saEv1.Topic, saEv2.Topic)
	}
	rec = postIngestJSON(ingest, "/v1/subagents/event", `{"runId":"sa-1","ts":120,"kind":"text","text":"working"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("subagent text = %d %s", rec.Code, rec.Body.String())
	}
	_, _ = readWS(), readWS()

	// 4. Ingest workflow events & reject bad inputs.
	for _, body := range []string{
		`{"workflowId":"../bad","kind":"started"}`,
		`{"workflowId":"wf-1","kind":"log","message":"orphan"}`,
	} {
		bad := postIngestJSON(ingest, "/v1/workflows/event", body)
		if bad.Code != http.StatusBadRequest {
			t.Fatalf("bad workflow %q = %d %s, want 400", body, bad.Code, bad.Body.String())
		}
	}
	rec = postIngestJSON(ingest, "/v1/workflows/event", `{"workflowId":"wf-1","ts":200,"kind":"started","name":"pipeline","origin":"telegram:42"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("workflow started = %d %s", rec.Code, rec.Body.String())
	}
	wfEv1, wfEv2 := readWS(), readWS()
	if wfEv1.Topic != "workflows" || wfEv2.Topic != "workflow:wf-1" {
		t.Fatalf("workflow ws topics = (%q, %q)", wfEv1.Topic, wfEv2.Topic)
	}

	// Unknown ingest path returns 404.
	if notFound := postIngestJSON(ingest, "/v1/unknown", `{}`); notFound.Code != http.StatusNotFound {
		t.Fatalf("unknown ingest path = %d, want 404", notFound.Code)
	}

	// 5. Verify browser API endpoints read local stores and aggregate daemon responses.
	getAPI := func(path string) (int, []byte, http.Header) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
		resp, err := (&http.Client{Transport: &http.Transport{DisableCompression: true}}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, b, resp.Header
	}

	// /ui/api/v1/telemetry/summary valid & invalid date range.
	code, body, _ := getAPI("/ui/api/v1/telemetry/summary?start=2026-12-31&end=2026-01-01")
	if code != http.StatusBadRequest {
		t.Fatalf("invalid telemetry range = %d %s, want 400", code, body)
	}
	code, body, _ = getAPI("/ui/api/v1/telemetry/summary")
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":500`) {
		t.Fatalf("telemetry summary = %d %s", code, body)
	}

	// /ui/api/v1/overview merges daemon base + local telemetry + local live.
	code, body, _ = getAPI("/ui/api/v1/overview")
	if code != http.StatusOK || !strings.Contains(string(body), `"totalTokens":500`) || !strings.Contains(string(body), `"phase":"thinking"`) || !strings.Contains(string(body), `"connected":true`) {
		t.Fatalf("overview = %d %s", code, body)
	}
	// /ui/api/v1/overview rejects invalid date range locally before contacting daemon.
	code, _, _ = getAPI("/ui/api/v1/overview?start=bad")
	if code != http.StatusBadRequest {
		t.Fatalf("overview invalid start = %d, want 400", code)
	}

	// /ui/api/v1/session merges live by default, omits when includeLive=0 & reset=false, includes when reset=true.
	code, body, _ = getAPI("/ui/api/v1/session?limit=20")
	if code != http.StatusOK || sawSessionQuery != "limit=20" || !strings.Contains(string(body), `"phase":"thinking"`) {
		t.Fatalf("session default = %d query=%q body=%s", code, sawSessionQuery, body)
	}
	code, body, _ = getAPI("/ui/api/v1/session?includeLive=0")
	if code != http.StatusOK || strings.Contains(string(body), `"live"`) {
		t.Fatalf("session includeLive=0 = %d body=%s", code, body)
	}
	code, body, _ = getAPI("/ui/api/v1/session?includeLive=0&forceReset=1")
	if code != http.StatusOK || !strings.Contains(string(body), `"phase":"thinking"`) {
		t.Fatalf("session includeLive=0 with reset=true = %d body=%s", code, body)
	}

	// /ui/api/v1/threads/{id}/messages merges turns and usages from local telemetry.
	code, body, _ = getAPI("/ui/api/v1/threads/telegram:42/messages")
	if code != http.StatusOK || !strings.Contains(string(body), `"turns"`) || !strings.Contains(string(body), `"usages"`) || !strings.Contains(string(body), `"totalMs":800`) {
		t.Fatalf("thread messages = %d %s", code, body)
	}

	// /ui/api/v1/subagents & detail with afterSeq & Cache-Control: no-store.
	code, body, hdr := getAPI("/ui/api/v1/subagents")
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" || !strings.Contains(string(body), `"id":"sa-1"`) {
		t.Fatalf("subagents list = %d cc=%q body=%s", code, hdr.Get("Cache-Control"), body)
	}
	code, body, hdr = getAPI("/ui/api/v1/subagents/sa-1?afterSeq=1")
	var saDetail struct {
		Run   subagent.Run `json:"run"`
		Reset bool         `json:"reset"`
	}
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" || json.Unmarshal(body, &saDetail) != nil || saDetail.Reset || len(saDetail.Run.Events) != 1 || saDetail.Run.Events[0].Seq != 2 {
		t.Fatalf("subagent detail afterSeq=1 = %d body=%s", code, body)
	}
	code, _, _ = getAPI("/ui/api/v1/subagents/sa-missing")
	if code != http.StatusNotFound {
		t.Fatalf("missing subagent = %d, want 404", code)
	}
	code, _, _ = getAPI("/ui/api/v1/subagents/sa-1?afterSeq=-1")
	if code != http.StatusBadRequest {
		t.Fatalf("negative afterSeq = %d, want 400", code)
	}

	// /ui/api/v1/workflows & detail with Cache-Control: no-store.
	code, body, hdr = getAPI("/ui/api/v1/workflows")
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" || !strings.Contains(string(body), `"id":"wf-1"`) {
		t.Fatalf("workflows list = %d cc=%q body=%s", code, hdr.Get("Cache-Control"), body)
	}
	code, body, hdr = getAPI("/ui/api/v1/workflows/wf-1")
	var wfDetail struct {
		Run   workflow.Run `json:"run"`
		Reset bool         `json:"reset"`
	}
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" || json.Unmarshal(body, &wfDetail) != nil || wfDetail.Run.ID != "wf-1" {
		t.Fatalf("workflow detail = %d body=%s", code, body)
	}
	code, _, _ = getAPI("/ui/api/v1/workflows/wf-missing")
	if code != http.StatusNotFound {
		t.Fatalf("missing workflow = %d, want 404", code)
	}

	// 6. Daemon agent_state event leaving running/draining resets local LiveState and emits session state event.
	srv.HandleDaemonEvent(ctlclient.Event{
		Topic: "overview",
		TS:    time.Now().UnixMilli(),
		Data:  json.RawMessage(`{"kind":"agent_state","state":"incident","reason":"crash"}`),
	})
	ovState := readWS()
	sessState := readWS()
	if ovState.Topic != "overview" || sessState.Topic != "session" {
		t.Fatalf("agent_state ws topics = (%q, %q), want (overview, session)", ovState.Topic, sessState.Topic)
	}
	if snap := srv.live.Snapshot(); snap.Phase != "idle" {
		t.Fatalf("live phase after incident = %q, want idle", snap.Phase)
	}
	sessRaw, _ := json.Marshal(sessState.Data)
	if !strings.Contains(string(sessRaw), `"phase":"idle"`) || !strings.Contains(string(sessRaw), `"agentState":"incident"`) {
		t.Fatalf("session ws payload after incident = %s", sessRaw)
	}
}

func TestPeerCredListenerContinuesAfterRejectionAndStaleSocketReplaced(t *testing.T) {
	// 1. PeerCredListener.Accept rejects mismatched connection and continues serving valid ones.
	sockDir, err := os.MkdirTemp("/tmp", "bb-ui-peer-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "peer.sock")

	rawLn, err := net.ListenUnix("unix", &net.UnixAddr{Name: sockPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	rawLn.SetUnlinkOnClose(true)

	var checkCalls atomic.Int32
	peerLn := &PeerCredListener{
		UnixListener: rawLn,
		Log:          log.New(io.Discard, "", 0),
		Check: func(ucred *unix.Ucred) bool {
			return checkCalls.Add(1) > 1 && ucred.Uid == uint32(os.Getuid())
		},
	}
	var handled atomic.Int32
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			handled.Add(1)
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		}),
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(peerLn)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		<-done
	})

	newUnixClient := func(target string) *http.Client {
		return &http.Client{
			Timeout: 3 * time.Second,
			Transport: &http.Transport{
				DisableKeepAlives: true,
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", target)
				},
			},
		}
	}

	client := newUnixClient(sockPath)
	defer client.CloseIdleConnections()

	// First connection is rejected by Check; second connection must succeed on the same listener.
	if resp, err := client.Post("http://unix/v1/telemetry/usage", "application/json", strings.NewReader(`{}`)); err == nil {
		resp.Body.Close()
		t.Fatalf("first rejected connection unexpectedly succeeded with %d", resp.StatusCode)
	}
	resp, err := client.Post("http://unix/v1/telemetry/usage", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("second allowed connection failed after rejection: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || handled.Load() != 1 || checkCalls.Load() != 2 {
		t.Fatalf("after rejection: status=%d handled=%d checks=%d", resp.StatusCode, handled.Load(), checkCalls.Load())
	}

	// 2. ListenIngestUnix replaces a stale file at the socket path.
	stalePath := filepath.Join(sockDir, "stale-ingest.sock")
	if err := os.WriteFile(stalePath, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleLn, err := ListenIngestUnix(stalePath, uint32(os.Getuid()), log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatalf("ListenIngestUnix failed to replace stale file: %v", err)
	}
	staleSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeJSON(w, http.StatusOK, map[string]bool{"replaced": true})
		}),
	}
	staleDone := make(chan struct{})
	go func() {
		defer close(staleDone)
		_ = staleSrv.Serve(staleLn)
	}()
	t.Cleanup(func() {
		_ = staleSrv.Close()
		<-staleDone
	})

	staleClient := newUnixClient(stalePath)
	defer staleClient.CloseIdleConnections()
	resp, err = staleClient.Post("http://unix/v1/telemetry/usage", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("request to replaced stale socket failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("replaced stale socket status = %d, want 200", resp.StatusCode)
	}
}

func TestIngestMalformedJSONAllRoutesAndConcurrentStress(t *testing.T) {
	tel, err := telemetry.OpenStore(filepath.Join(t.TempDir(), "telemetry-conc.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Close() })

	srv := New(Options{
		BaseURL:    "http://localhost:18080",
		SessionTTL: time.Hour,
		Telemetry:  tel,
		Logger:     log.New(io.Discard, "", 0),
	})
	ingest := srv.IngestHandler()

	// Malformed JSON and unknown fields rejected with 400 on all 5 ingest routes.
	routes := []string{
		"/v1/telemetry/usage",
		"/v1/telemetry/turn",
		"/v1/telemetry/live",
		"/v1/subagents/event",
		"/v1/workflows/event",
	}
	for _, route := range routes {
		for _, badBody := range []string{`{malformed`, `{"unexpectedField":123}`, `{}{}`, `{} trailing`} {
			rec := postIngestJSON(ingest, route, badBody)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("POST %s body=%s -> %d %s, want 400", route, badBody, rec.Code, rec.Body.String())
			}
		}
	}

	// Trailing whitespace after a valid JSON object is accepted.
	if rec := postIngestJSON(ingest, "/v1/telemetry/usage", "{\"provider\":\"p\",\"model\":\"m\",\"inputTokens\":1}\n  "); rec.Code != http.StatusOK {
		t.Fatalf("POST valid JSON with trailing whitespace -> %d %s, want 200", rec.Code, rec.Body.String())
	}

	// Payloads exceeding maxIngestBodyBytes (16 MiB) are rejected with 413.
	oversized := `{"kind":"text","text":"` + strings.Repeat("x", maxIngestBodyBytes) + `"}`
	if rec := postIngestJSON(ingest, "/v1/telemetry/live", oversized); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("POST oversized body -> %d %s, want 413", rec.Code, rec.Body.String())
	}

	// Concurrent ingest across all 5 routes + concurrent reads under -race.
	token, _ := srv.sessions.Create("pk-conc", "Conc")
	api := srv.Handler()
	const workers = 6
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := range workers {
		go func(w int) {
			defer wg.Done()
			saID := fmt.Sprintf("sa-ing-%d", w)
			wfID := fmt.Sprintf("wf-ing-%d", w)
			if rec := postIngestJSON(ingest, "/v1/subagents/event", fmt.Sprintf(`{"runId":%q,"ts":100,"kind":"started","agent":"worker","task":"t"}`, saID)); rec.Code != http.StatusOK {
				t.Errorf("subagent start %s = %d", saID, rec.Code)
			}
			if rec := postIngestJSON(ingest, "/v1/workflows/event", fmt.Sprintf(`{"workflowId":%q,"ts":100,"kind":"started","name":"wf"}`, wfID)); rec.Code != http.StatusOK {
				t.Errorf("workflow start %s = %d", wfID, rec.Code)
			}
			for i := range 10 {
				if rec := postIngestJSON(ingest, "/v1/telemetry/usage", fmt.Sprintf(`{"provider":"p","model":"m","inputTokens":%d,"outputTokens":5,"threadId":"t-%d"}`, i+1, w)); rec.Code != http.StatusOK {
					t.Errorf("usage = %d", rec.Code)
				}
				if rec := postIngestJSON(ingest, "/v1/telemetry/turn", fmt.Sprintf(`{"threadId":"t-%d","channelId":"t-%d","totalMs":%d,"status":"completed"}`, w, w, 50+i)); rec.Code != http.StatusOK {
					t.Errorf("turn = %d", rec.Code)
				}
				if rec := postIngestJSON(ingest, "/v1/telemetry/live", `{"kind":"thinking","text":"step"}`); rec.Code != http.StatusOK {
					t.Errorf("live = %d", rec.Code)
				}
				if rec := postIngestJSON(ingest, "/v1/subagents/event", fmt.Sprintf(`{"runId":%q,"ts":%d,"kind":"text","text":"chunk-%d"}`, saID, 110+i, i)); rec.Code != http.StatusOK {
					t.Errorf("subagent text = %d", rec.Code)
				}
				if rec := postIngestJSON(ingest, "/v1/workflows/event", fmt.Sprintf(`{"workflowId":%q,"ts":%d,"kind":"log","message":"m-%d"}`, wfID, 110+i, i)); rec.Code != http.StatusOK {
					t.Errorf("workflow log = %d", rec.Code)
				}
				for _, p := range []string{"/ui/api/v1/subagents", "/ui/api/v1/workflows", "/ui/api/v1/telemetry/summary"} {
					req := httptest.NewRequest(http.MethodGet, p, nil)
					req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
					rec := httptest.NewRecorder()
					api.ServeHTTP(rec, req)
					if rec.Code != http.StatusOK {
						t.Errorf("GET %s = %d", p, rec.Code)
					}
				}
			}
		}(w)
	}
	wg.Wait()
}
