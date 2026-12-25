package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/wire"
)

func newAgentSockTestServer(t *testing.T, st wire.AgentState, withRepo bool) (*Server, *testenv.Env) {
	t.Helper()
	e := testenv.New(t)
	u := e.Users(t)
	for _, d := range e.Paths.Dirs() {
		if d.Path == e.Paths.RunDir {
			continue
		}
		if _, err := layout.EnsureDir(d, u); err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	var repo *snapshot.Repo
	if withRepo {
		if repo, err = snapshot.Open(e.Paths, u, cfg); err != nil {
			t.Fatal(err)
		}
		if _, err := repo.Init(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	gw, err := gateway.New(gateway.Options{
		Paths:  e.Paths,
		Users:  u,
		Config: cfg,
		Logger: log,
	})
	if err != nil {
		t.Fatal(err)
	}
	initState := state.New()
	if st == wire.Maintenance {
		initState.Maintenance = &state.Maintenance{Reason: "测试维护", Since: time.Now()}
	}
	sup := agent.New(agent.Options{
		Paths:   e.Paths,
		Users:   u,
		Config:  cfg,
		Repo:    repo,
		Gateway: gw,
		Logger:  log,
		State:   initState,
	})
	t.Cleanup(func() {
		_ = gw.Stop(time.Second)
		_ = sup.Close()
	})
	if st != "" && st != wire.Stopped {
		stateCh := make(chan wire.AgentState, 8)
		sup.SetOnStateChange(func(next wire.AgentState, _ string) {
			select {
			case stateCh <- next:
			default:
			}
		})
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- sup.Run(ctx) }()
		t.Cleanup(func() {
			cancel()
			<-done
		})
		deadline := time.After(5 * time.Second)
		for sup.CurrentState() != st {
			select {
			case <-stateCh:
			case err := <-done:
				t.Fatalf("supervisor exited before reaching %s: %v", st, err)
			case <-deadline:
				t.Fatalf("timed out waiting for state %s (current=%s)", st, sup.CurrentState())
			}
		}
	}
	s := &Server{
		Sup:     sup,
		Gateway: gw,
		Paths:   e.Paths,
		Config:  cfg,
		Log:     log,
		Ctx:     context.Background(),
	}
	return s, e
}

func TestAgentHandlerActiveRoutesValidationAndGates(t *testing.T) {
	s, e := newAgentSockTestServer(t, wire.Starting, true)
	h := s.AgentHandler()

	// Write a real agent stderr log line so /v1/logs?source=agent returns real content.
	if err := os.WriteFile(e.Paths.AgentStderrLog, []byte("agent-boot-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	post := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// POST /v1/snapshot: invalid action -> 400; valid list -> 200 with real init snapshot.
	rec := post("/v1/snapshot", `{"action":"bogus"}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "list、diff 或 restore") {
		t.Fatalf("invalid snapshot action: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = post("/v1/snapshot", `{"action":"list"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "init") {
		t.Fatalf("valid snapshot list: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// POST /v1/apply: missing origin -> 400.
	rec = post("/v1/apply", `{"summary":"change without origin"}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "缺少 origin") {
		t.Fatalf("apply missing origin: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// POST /v1/classifier/turn: invalid phase -> 400.
	rec = post("/v1/classifier/turn", `{"phase":"middle","turnId":"t-1"}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "phase 必须是 start 或 end") {
		t.Fatalf("classifier/turn invalid phase: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// POST /v1/bridge/ready missing arrays & POST /v1/rollback/ack missing id -> 400.
	rec = post("/v1/bridge/ready", `{}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "tools 与 commands") {
		t.Fatalf("bridge/ready missing arrays: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = post("/v1/rollback/ack", `{}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "缺少 id") {
		t.Fatalf("rollback/ack missing id: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// GET /v1/logs: agent-only restriction rejects non-agent sources with 409; allows source=agent.
	for _, src := range []string{"daemon", "gateway", "agent_rpc", ""} {
		rec = get("/v1/logs?source=" + src)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "source=agent") {
			t.Fatalf("logs source=%q in agent state: status=%d body=%s, want 409", src, rec.Code, rec.Body.String())
		}
	}
	rec = get("/v1/logs?source=agent&n=0")
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "正整数") {
		t.Fatalf("logs invalid n: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = get("/v1/logs?source=agent&kind=stderr&n=5")
	var logsResp struct {
		Lines []string `json:"lines"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &logsResp) != nil || len(logsResp.Lines) != 1 || logsResp.Lines[0] != "agent-boot-line" {
		t.Fatalf("logs source=agent: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// POST /v1/recovery/report: repairOnly gate rejects requests in agent state (wire.Starting) with 409.
	rec = post("/v1/recovery/report", `{"status":"fixed","summary":"ok"}`)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(wire.Starting)) {
		t.Fatalf("recovery/report in starting state: status=%d body=%s, want 409", rec.Code, rec.Body.String())
	}

	// State gate rejects agentOnly routes when stopped or in maintenance.
	for _, st := range []wire.AgentState{wire.Stopped, wire.Maintenance} {
		sBlocked, _ := newAgentSockTestServer(t, st, false)
		recBlocked := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/rollback/ack", strings.NewReader(`{"id":1}`))
		req.Header.Set("Content-Type", "application/json")
		sBlocked.AgentHandler().ServeHTTP(recBlocked, req)
		if recBlocked.Code != http.StatusConflict || !strings.Contains(recBlocked.Body.String(), string(st)) {
			t.Fatalf("state %s gate: status=%d body=%s, want 409", st, recBlocked.Code, recBlocked.Body.String())
		}
	}
}
