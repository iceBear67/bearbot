package api

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/wire"
)

func newAgentSockTestServer(t *testing.T, st wire.AgentState) (*Server, *agent.Supervisor) {
	t.Helper()
	e := testenv.New(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	gw, err := gateway.New(gateway.Options{
		Paths:  e.Paths,
		Users:  e.Users(t),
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
		Users:   e.Users(t),
		Config:  cfg,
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
		Log:     log,
		Ctx:     context.Background(),
	}
	return s, sup
}

func TestAgentSockRemovedUIIngestEndpointsReturn404(t *testing.T) {
	s, _ := newAgentSockTestServer(t, wire.Starting)
	h := s.AgentHandler()

	for _, path := range []string{
		"/v1/telemetry/usage",
		"/v1/telemetry/turn",
		"/v1/telemetry/live",
		"/v1/subagents/event",
		"/v1/workflows/event",
	} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("POST %s = %d %s, want 404", path, rec.Code, rec.Body.String())
		}
	}
}

func TestAgentSockPrivilegedControlEndpointsRequireAgentState(t *testing.T) {
	for _, st := range []wire.AgentState{wire.Stopped, wire.Maintenance} {
		t.Run(string(st), func(t *testing.T) {
			s, _ := newAgentSockTestServer(t, st)
			h := s.AgentHandler()

			req := httptest.NewRequest(http.MethodPost, "/v1/rollback/ack", strings.NewReader(`{"id":1}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(st)) {
				t.Fatalf("%s gate: status=%d body=%s", st, rec.Code, rec.Body.String())
			}
		})
	}
}
