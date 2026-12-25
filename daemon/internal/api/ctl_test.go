package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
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

func newCtlTestServer(t *testing.T) *Server {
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
	repo, err := snapshot.Open(e.Paths, u, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	sup := agent.New(agent.Options{
		Paths:   e.Paths,
		Users:   u,
		Config:  cfg,
		Repo:    repo,
		Gateway: gw,
		Logger:  log,
		State:   state.New(),
	})
	t.Cleanup(func() {
		_ = gw.Stop(time.Second)
		_ = sup.Close()
	})
	return &Server{
		Sup:     sup,
		Gateway: gw,
		Paths:   e.Paths,
		Config:  cfg,
		Log:     log,
		Ctx:     context.Background(),
	}
}

func assertCtlErrorCode(t *testing.T, err error, wantCode int64, wantSubstr string) {
	t.Helper()
	var ce *gateway.CtlError
	if !errors.As(err, &ce) {
		t.Fatalf("err = %T (%v), want *gateway.CtlError", err, err)
	}
	if ce.Code != wantCode {
		t.Fatalf("CtlError.Code = %d (%q), want %d", ce.Code, ce.Message, wantCode)
	}
	if wantSubstr != "" && !strings.Contains(ce.Message, wantSubstr) {
		t.Fatalf("CtlError.Message = %q, want substring %q", ce.Message, wantSubstr)
	}
}

func TestHandleCtlValidationAndDispatch(t *testing.T) {
	s := newCtlTestServer(t)
	ctx := context.Background()

	// Unknown method -> CodeMethodNotFound.
	_, err := s.HandleCtl(ctx, "no.such.method", json.RawMessage(`{}`))
	assertCtlErrorCode(t, err, gateway.CodeMethodNotFound, "Method not found: no.such.method")

	// Strict unknown-field rejection across methods -> CodeInvalidParams.
	unknownFieldCases := []struct {
		method string
		params string
	}{
		{"status", `{"unexpected":true}`},
		{"restart", `{"extra":1}`},
		{"session", `{"action":"new","bogus":"x"}`},
		{"repair", `{"note":"fix","extraField":1}`},
		{"rollback", `{"requester":"u1","thread":"t1","extra":true}`},
		{"snapshot.diff", `{"ref":"init","unknown":1}`},
		{"incident.get", `{"id":"inc-20261225010101","extra":1}`},
	}
	for _, tc := range unknownFieldCases {
		t.Run("unknown_field/"+tc.method, func(t *testing.T) {
			_, err := s.HandleCtl(ctx, tc.method, json.RawMessage(tc.params))
			assertCtlErrorCode(t, err, gateway.CodeInvalidParams, "unknown field")
		})
	}

	// Malformed JSON -> CodeInvalidParams.
	_, err = s.HandleCtl(ctx, "status", json.RawMessage(`{broken`))
	assertCtlErrorCode(t, err, gateway.CodeInvalidParams, "")

	// Invalid session.action -> CodeInvalidParams.
	for _, params := range []string{`{}`, `{"action":""}`, `{"action":"restart"}`, `{"action":"reset"}`} {
		_, err := s.HandleCtl(ctx, "session", json.RawMessage(params))
		assertCtlErrorCode(t, err, gateway.CodeInvalidParams, "action 必须是 new、abort 或 compact")
	}

	// Empty rollback requester or thread -> CodeInvalidParams.
	for _, params := range []string{
		`{}`,
		`{"requester":"","thread":"console:main"}`,
		`{"requester":"console:operator","thread":""}`,
		`{"snapshot":"init"}`,
	} {
		_, err := s.HandleCtl(ctx, "rollback", json.RawMessage(params))
		assertCtlErrorCode(t, err, gateway.CodeInvalidParams, "requester 与 thread 不能为空")
	}

	// Valid read methods return real daemon data.
	res, err := s.HandleCtl(ctx, "status", nil)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	info, ok := res.(*wire.StatusInfo)
	if !ok || info.State != wire.Stopped {
		t.Fatalf("status result = %#v, want *wire.StatusInfo stopped", res)
	}

	res, err = s.HandleCtl(ctx, "snapshot.list", json.RawMessage(`null`))
	if err != nil {
		t.Fatalf("snapshot.list: %v", err)
	}
	if tr, ok := res.(wire.TextResult); !ok || !strings.Contains(tr.Text, "init") {
		t.Fatalf("snapshot.list = %#v", res)
	}

	res, err = s.HandleCtl(ctx, "incident.list", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("incident.list: %v", err)
	}
	if _, ok := res.(wire.TextResult); !ok {
		t.Fatalf("incident.list = %#v", res)
	}

	// Valid params on state-gated mutations reach Supervisor and return *agent.StateError in Stopped state.
	for _, tc := range []struct {
		method string
		params string
	}{
		{"restart", `{}`},
		{"resume", `{}`},
		{"repair", `{"note":"investigate","force":false}`},
		{"session", `{"action":"compact","instructions":"keep key facts"}`},
		{"rollback", `{"snapshot":"init","requester":"console:operator","thread":"console:main"}`},
	} {
		_, err := s.HandleCtl(ctx, tc.method, json.RawMessage(tc.params))
		var se *agent.StateError
		if !errors.As(err, &se) || se.State != wire.Stopped {
			t.Fatalf("%s err = %T (%v), want *agent.StateError(stopped)", tc.method, err, err)
		}
	}

	// incident.get with bad ID returns *agent.UserError.
	_, err = s.HandleCtl(ctx, "incident.get", json.RawMessage(`{"id":"bad-id"}`))
	var ue *agent.UserError
	if !errors.As(err, &ue) {
		t.Fatalf("incident.get bad-id err = %T (%v), want *agent.UserError", err, err)
	}
}
