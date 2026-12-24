package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/sysmon"
	"bearbot/daemon/internal/telemetry"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/ui"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == snapshot.HelperCommand {
		if err := snapshot.RunHelper(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestPeerCredListenerAllowsAndRejects(t *testing.T) {
	uid := uint32(os.Getuid())
	pid := int32(os.Getpid())

	cases := []struct {
		name      string
		check     func(*unix.Ucred) bool
		wantAllow bool
	}{
		{
			name:      "allowed uid and pid",
			check:     func(u *unix.Ucred) bool { return u.Uid == uid && u.Pid == pid },
			wantAllow: true,
		},
		{
			name:      "rejected pid",
			check:     func(u *unix.Ucred) bool { return u.Uid == uid && u.Pid == pid+1 },
			wantAllow: false,
		},
		{
			name:      "rejected uid",
			check:     func(u *unix.Ucred) bool { return u.Uid == uid+1 && u.Pid == pid },
			wantAllow: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sockDir, err := os.MkdirTemp("/tmp", "bb-peercred-*")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
			sockPath := filepath.Join(sockDir, "ui.sock")

			rawLn, err := net.ListenUnix("unix", &net.UnixAddr{Name: sockPath, Net: "unix"})
			if err != nil {
				t.Fatal(err)
			}
			ln := &PeerCredListener{
				UnixListener: rawLn,
				Check:        tc.check,
				Log:          slog.New(slog.DiscardHandler),
			}
			var handled atomic.Int32
			srv := &http.Server{
				Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					handled.Add(1)
					writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
				}),
			}
			srvDone := make(chan struct{})
			go func() {
				defer close(srvDone)
				_ = srv.Serve(ln)
			}()
			t.Cleanup(func() {
				_ = srv.Close()
				<-srvDone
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

			resp, err := client.Get("http://unix/ctl/v1/overview")
			if tc.wantAllow {
				if err != nil {
					t.Fatalf("allowed peer failed: %v", err)
				}
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK || handled.Load() != 1 {
					t.Fatalf("status=%d handled=%d", resp.StatusCode, handled.Load())
				}
			} else {
				if err == nil {
					resp.Body.Close()
					t.Fatalf("rejected peer got HTTP %d", resp.StatusCode)
				}
				if handled.Load() != 0 {
					t.Fatalf("handler ran %d times for rejected peer", handled.Load())
				}
			}
		})
	}
}

func TestUIHandlerNilUIAuthGuardsAllAuthRoutes(t *testing.T) {
	s := &Server{Log: slog.New(slog.DiscardHandler)}
	h := s.UIHandler()

	routes := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/ctl/v1/auth/config", ""},
		{http.MethodPost, "/ctl/v1/auth/challenge", `{}`},
		{http.MethodPost, "/ctl/v1/auth/challenge/abc/wait", `{}`},
		{http.MethodPost, "/ctl/v1/auth/token/consume", `{}`},
		{http.MethodPost, "/ctl/v1/auth/passkey/register/begin", `{}`},
		{http.MethodPost, "/ctl/v1/auth/passkey/register/finish", `{}`},
		{http.MethodPost, "/ctl/v1/auth/passkey/login/begin", `{}`},
		{http.MethodPost, "/ctl/v1/auth/passkey/login/finish", `{}`},
		{http.MethodGet, "/ctl/v1/auth/passkeys", ""},
		{http.MethodDelete, "/ctl/v1/auth/passkeys/pk-1", ""},
	}
	for _, rt := range routes {
		req := httptest.NewRequest(rt.method, rt.path, strings.NewReader(rt.body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s %s with nil UIAuth: status=%d body=%s, want 503", rt.method, rt.path, rec.Code, rec.Body.String())
		}
		var payload map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || payload["error"] == "" {
			t.Errorf("%s %s invalid error JSON: %s", rt.method, rt.path, rec.Body.String())
		}
	}
}

func TestUIHandlerDiagnosticsChecksTraversalAndMalformed(t *testing.T) {
	e := testenv.New(t)
	if err := os.MkdirAll(e.Paths.ChecksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	s := &Server{Paths: e.Paths, Log: slog.New(slog.DiscardHandler)}
	h := s.UIHandler()

	// Valid check report.
	goodID := "chk-20261224010101-abcd"
	if err := os.MkdirAll(e.Paths.CheckDir(goodID), 0o755); err != nil {
		t.Fatal(err)
	}
	goodRep := check.Report{ID: goodID, Passed: true}
	goodBytes, _ := json.Marshal(goodRep)
	if err := os.WriteFile(filepath.Join(e.Paths.CheckDir(goodID), "report.json"), goodBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/"+goodID, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), goodID) {
		t.Fatalf("valid check report: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Malformed report.json returns 500 JSON error.
	badJSONID := "chk-badjson"
	if err := os.MkdirAll(e.Paths.CheckDir(badJSONID), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.Paths.CheckDir(badJSONID), "report.json"), []byte("{corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/"+badJSONID, nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("malformed report.json: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Missing report returns 400 (UserError).
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/chk-missing", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing report: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Path traversal inputs (.., /, \, \x00).
	for _, badID := range []string{"foo..bar", "a%2fb", "a%5cb", "a%00b", "%2e%2e"} {
		rec = httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/"+badID, nil)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusMovedPermanently && rec.Code != http.StatusNotFound {
			t.Fatalf("traversal id %q: status=%d body=%s", badID, rec.Code, rec.Body.String())
		}
		if rec.Code == http.StatusOK {
			t.Fatalf("traversal id %q succeeded!", badID)
		}
	}
}

func TestParseSessionPageQueryValidationAndClamping(t *testing.T) {
	// after + before together -> error.
	if _, err := parseSessionPageQuery(url.Values{"after": {"10"}, "before": {"20"}}, 20, "s1"); err == nil {
		t.Fatal("after + before succeeded")
	}
	// Negative after or before -> error.
	if _, err := parseSessionPageQuery(url.Values{"after": {"-1"}}, 20, "s1"); err == nil {
		t.Fatal("negative after succeeded")
	}
	if _, err := parseSessionPageQuery(url.Values{"before": {"-5"}}, 20, "s1"); err == nil {
		t.Fatal("negative before succeeded")
	}
	if _, err := parseSessionPageQuery(url.Values{"after": {"abc"}}, 20, "s1"); err == nil {
		t.Fatal("non-numeric after succeeded")
	}
	// Clamping limit and maxBytes.
	qLow, err := parseSessionPageQuery(url.Values{"limit": {"0"}, "maxBytes": {"-10"}, "after": {"0"}}, 20, "s1")
	if err != nil || qLow.Limit != 1 || qLow.MaxBytes != 1 || qLow.After == nil || *qLow.After != 0 {
		t.Fatalf("clamped low = %+v, %v", qLow, err)
	}
	qHigh, err := parseSessionPageQuery(url.Values{"limit": {"999999"}, "maxBytes": {"999999999"}}, 20, "s1")
	if err != nil || qHigh.Limit != agent.SessionEventsMaxLimit || qHigh.MaxBytes != agent.SessionEventsMaxBytes {
		t.Fatalf("clamped high = %+v, %v", qHigh, err)
	}
}

func TestUIHandlerTelemetrySnapshotsAdminsPasskeysDiagnosticsSysmon(t *testing.T) {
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
	ctx := context.Background()
	if _, err := repo.Init(ctx); err != nil {
		t.Fatal(err)
	}
	e.WriteFile(t, "/bearbot/workspace/.pi/extensions/sample.ts", "export default function () {}\n")
	if _, err := repo.Commit(ctx, snapshot.ApplyTag(1), snapshot.Message{Summary: "add sample"}); err != nil {
		t.Fatal(err)
	}

	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	sup := agent.New(agent.Options{
		Paths: e.Paths, Users: u, Config: cfg, Repo: repo, Gateway: gw, Logger: log, State: state.New(),
	})
	tel, err := telemetry.OpenStore(filepath.Join(t.TempDir(), "telemetry.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	authStore, err := ui.OpenAuthStore(filepath.Join(t.TempDir(), "auth.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	hub := ui.NewHub()
	authMgr, err := ui.NewAuthManager(config.UI{
		Enabled: true, Listen: "127.0.0.1:18080", BaseURL: "http://localhost:18080",
		Passkey: true, RPName: "bearbot", SessionTTL: time.Hour, LoginTokenTTL: time.Minute,
	}, authStore, hub, log)
	if err != nil {
		t.Fatal(err)
	}
	pk, err := authStore.AddPasskey("Laptop", webauthn.Credential{ID: []byte("cid-1"), PublicKey: []byte("pk")}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	mon := sysmon.New(sysmon.Options{Interval: time.Hour})
	t.Cleanup(func() {
		mon.Stop()
		_ = authStore.Close()
		_ = tel.Close()
		_ = gw.Stop(time.Second)
		_ = sup.Close()
	})

	// Seed JSONL diagnostics files (including one malformed line to verify skipping).
	if err := os.WriteFile(e.Paths.AgentExitsLog, []byte(`{"exit":"code 1"}`+"\nnot-json\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.Paths.AgentClassifierLog, []byte(`{"decision":"allow"}`+"\n{bad\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	s := &Server{
		Sup:       sup,
		Gateway:   gw,
		Telemetry: tel,
		Sysmon:    mon,
		UIHub:     hub,
		UIAuth:    authMgr,
		Paths:     e.Paths,
		Config:    cfg,
		Log:       log,
		Ctx:       ctx,
	}
	h := s.UIHandler()

	// /ctl/v1/telemetry/summary invalid date range -> 400; valid -> 200.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/telemetry/summary?start=2026-12-31&end=2026-01-01", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid date range: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/telemetry/summary?date=2026-12-24", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"range"`) {
		t.Fatalf("valid date range: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// /ctl/v1/snapshots/diff valid and invalid ref.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/snapshots/diff?ref=apply/1", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "sample.ts") {
		t.Fatalf("valid snapshot diff: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/snapshots/diff?ref=bad;ref", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid snapshot diff ref: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// /ctl/v1/admins/token invalid TTL -> 400.
	for _, ttl := range []string{"not-a-ttl", "-5m", "0s"} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/ctl/v1/admins/token", strings.NewReader(`{"ttl":"`+ttl+`"}`)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("admins/token ttl=%q: status=%d body=%s", ttl, rec.Code, rec.Body.String())
		}
	}

	// /ctl/v1/auth/passkeys list & revoke (missing -> 404, existing -> 200).
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/auth/passkeys", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), pk.KeyID) {
		t.Fatalf("list passkeys: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/ctl/v1/auth/passkeys/pk-missing", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("revoke missing passkey: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/ctl/v1/auth/passkeys/"+pk.KeyID, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"revoked":true`) {
		t.Fatalf("revoke passkey: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// /ctl/v1/diagnostics/exits & /ctl/v1/diagnostics/classifier skip malformed lines.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/exits?n=10", nil))
	var exitsResp struct {
		Exits []json.RawMessage `json:"exits"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &exitsResp) != nil || len(exitsResp.Exits) != 1 {
		t.Fatalf("exits: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/classifier?n=10", nil))
	var clsResp struct {
		Decisions []json.RawMessage `json:"decisions"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &clsResp) != nil || len(clsResp.Decisions) != 1 {
		t.Fatalf("classifier: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// /ctl/v1/sysmon with monitor & with nil Sysmon.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/sysmon", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"history"`) {
		t.Fatalf("sysmon: status=%d body=%s", rec.Code, rec.Body.String())
	}
	sNil := &Server{Log: log}
	rec = httptest.NewRecorder()
	sNil.UIHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/sysmon", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"latest":null`) {
		t.Fatalf("nil sysmon: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Mutation endpoints dispatch and return structured errors on Stopped state / invalid payloads.
	mutations := []struct {
		path       string
		body       string
		wantStatus int
	}{
		{"/ctl/v1/agent/restart", `{}`, http.StatusConflict},
		{"/ctl/v1/repair", `{"note":"fix","force":false}`, http.StatusConflict},
		{"/ctl/v1/resume", `{}`, http.StatusConflict},
		{"/ctl/v1/rollback", `{"snapshot":"init"}`, http.StatusConflict},
		{"/ctl/v1/session/action", `{"action":"invalid"}`, http.StatusBadRequest},
		{"/ctl/v1/session/action", `{bad`, http.StatusBadRequest},
	}
	for _, m := range mutations {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, m.path, strings.NewReader(m.body)))
		if rec.Code != m.wantStatus {
			t.Errorf("POST %s (%s): status=%d body=%s, want %d", m.path, m.body, rec.Code, rec.Body.String(), m.wantStatus)
		}
	}

	// POST /ctl/v1/diagnostics/check dispatches to Checker.Run and returns a persisted check.Report JSON.
	if err := os.WriteFile(filepath.Join(e.Paths.AgentDir, "AGENTS.md"), []byte("bad location\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/ctl/v1/diagnostics/check", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"passed":false`) || !strings.Contains(rec.Body.String(), `"chk-`) {
		t.Fatalf("POST /ctl/v1/diagnostics/check: status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestUIHandlerEventsAndLogsStreams(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "daemon.log")
	dlog := proc.NewLogWriter(logPath, 50)
	defer dlog.Close()
	_, _ = dlog.Write([]byte("line-1\nline-2\n"))

	// Nil UIHub returns 500 JSON error.
	sNil := &Server{Log: slog.New(slog.DiscardHandler)}
	rec := httptest.NewRecorder()
	sNil.UIHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/events", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("nil UIHub /events = %d %s", rec.Code, rec.Body.String())
	}

	// Real streaming over httptest.Server for /ctl/v1/events and /ctl/v1/logs/stream.
	hub := ui.NewHub()
	s := &Server{
		UIHub:     hub,
		DaemonLog: dlog,
		Paths:     layout.Paths{DaemonLog: logPath},
		Log:       slog.New(slog.DiscardHandler),
	}
	ts := httptest.NewServer(s.UIHandler())
	defer ts.Close()

	// Invalid log target returns 400.
	respBad, err := http.Get(ts.URL + "/ctl/v1/logs/stream?target=bogus")
	if err != nil {
		t.Fatal(err)
	}
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadRequest {
		t.Fatalf("bogus log target = %d, want 400", respBad.StatusCode)
	}

	// /ctl/v1/events streams published event.
	evCtx, evCancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(evCtx, http.MethodGet, ts.URL+"/ctl/v1/events", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		evCancel()
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		evCancel()
		resp.Body.Close()
		t.Fatalf("/events status = %d", resp.StatusCode)
	}
	// Publish after response headers flushed (guaranteeing Subscribe() already executed!).
	hub.Publish("overview", map[string]string{"kind": "ping"})
	sc := bufio.NewScanner(resp.Body)
	if !sc.Scan() {
		evCancel()
		resp.Body.Close()
		t.Fatalf("/events scan err: %v", sc.Err())
	}
	if !strings.Contains(sc.Text(), `"topic":"overview"`) || !strings.Contains(sc.Text(), `"ping"`) {
		t.Fatalf("/events line = %q", sc.Text())
	}
	evCancel()
	resp.Body.Close()

	// /ctl/v1/logs/stream delivers initial tail + live appended line.
	logCtx, logCancel := context.WithCancel(context.Background())
	lreq, _ := http.NewRequestWithContext(logCtx, http.MethodGet, ts.URL+"/ctl/v1/logs/stream?target=daemon&n=10", nil)
	lresp, err := http.DefaultClient.Do(lreq)
	if err != nil {
		logCancel()
		t.Fatal(err)
	}
	lsc := bufio.NewScanner(lresp.Body)
	var lines []string
	for range 2 {
		if !lsc.Scan() {
			logCancel()
			lresp.Body.Close()
			t.Fatalf("initial log scan failed: %v", lsc.Err())
		}
		lines = append(lines, lsc.Text())
	}
	_, _ = dlog.Write([]byte("line-3\n"))
	if !lsc.Scan() {
		logCancel()
		lresp.Body.Close()
		t.Fatalf("live log scan failed: %v", lsc.Err())
	}
	lines = append(lines, lsc.Text())
	logCancel()
	lresp.Body.Close()

	joined := strings.Join(lines, "\n")
	for _, want := range []string{"line-1", "line-2", "line-3"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("log stream missing %q:\n%s", want, joined)
		}
	}
}
