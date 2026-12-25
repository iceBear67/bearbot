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
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/sysmon"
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

	// Handler-reaching path traversal inputs (.., \, \x00) must specifically return 400.
	for _, badID := range []string{"foo..bar", "..bar", "a%5cb", "a%00b"} {
		rec = httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/"+badID, nil)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "无效的检查报告 id") {
			t.Fatalf("traversal id %q: status=%d body=%s, want 400 无效的检查报告 id", badID, rec.Code, rec.Body.String())
		}
	}
	// Encoded slash / dot-dot segments rejected by mux or handler must never succeed.
	for _, badID := range []string{"a%2fb", "%2e%2e"} {
		rec = httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks/"+badID, nil)
		h.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK || (rec.Code != http.StatusBadRequest && rec.Code != http.StatusMovedPermanently && rec.Code != http.StatusNotFound) {
			t.Fatalf("mux traversal id %q: status=%d body=%s", badID, rec.Code, rec.Body.String())
		}
	}
}

func TestUIHandlerDiagnosticsListChecksCapSortAndCorruptSkip(t *testing.T) {
	e := testenv.New(t)
	s := &Server{Paths: e.Paths, Log: slog.New(slog.DiscardHandler)}
	h := s.UIHandler()

	// Missing checks directory returns empty array.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks", nil))
	var emptyResp struct {
		Checks []check.Report `json:"checks"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &emptyResp) != nil || emptyResp.Checks == nil || len(emptyResp.Checks) != 0 {
		t.Fatalf("missing checks dir: status=%d body=%s", rec.Code, rec.Body.String())
	}

	if err := os.MkdirAll(e.Paths.ChecksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Create 52 valid check reports (chk-001..chk-052), 1 corrupt (chk-053), 1 missing report.json (chk-054), and 1 non-dir file.
	for i := 1; i <= 52; i++ {
		id := fmt.Sprintf("chk-%03d", i)
		if err := os.MkdirAll(e.Paths.CheckDir(id), 0o755); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(check.Report{ID: id, Passed: i%2 == 0})
		if err := os.WriteFile(filepath.Join(e.Paths.CheckDir(id), "report.json"), raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(e.Paths.CheckDir("chk-053"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.Paths.CheckDir("chk-053"), "report.json"), []byte("{corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(e.Paths.CheckDir("chk-054"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.Paths.ChecksDir, "chk-999-not-a-dir"), []byte("ignore"), 0o644); err != nil {
		t.Fatal(err)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/diagnostics/checks", nil))
	var listResp struct {
		Checks []check.Report `json:"checks"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &listResp) != nil {
		t.Fatalf("list checks: status=%d body=%s", rec.Code, rec.Body.String())
	}
	// Top 50 directories are chk-054..chk-005; chk-054 (missing) and chk-053 (corrupt) are skipped -> 48 valid reports.
	if len(listResp.Checks) != 48 {
		t.Fatalf("checks len = %d, want 48", len(listResp.Checks))
	}
	if listResp.Checks[0].ID != "chk-052" || listResp.Checks[len(listResp.Checks)-1].ID != "chk-005" {
		t.Fatalf("checks order = [%s .. %s], want [chk-052 .. chk-005]", listResp.Checks[0].ID, listResp.Checks[len(listResp.Checks)-1].ID)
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
	mon.Collect()
	uiRT, err := ui.NewRuntime(ui.RuntimeOptions{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	recLive := NewRecoveryLiveTracker()
	t.Cleanup(func() {
		mon.Stop()
		_ = uiRT.Stop()
		_ = authStore.Close()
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
		Sup:          sup,
		Gateway:      gw,
		Sysmon:       mon,
		UIHub:        hub,
		UIAuth:       authMgr,
		UIRuntime:    uiRT,
		RecoveryLive: recLive,
		Paths:        e.Paths,
		Config:       cfg,
		Log:          log,
		Ctx:          ctx,
	}
	h := s.UIHandler()

	// GET /ctl/v1/overview returns aggregated daemon, gateway, sysmon, and UI runtime state.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/overview", nil))
	var ov struct {
		Agent struct {
			State string `json:"state"`
		} `json:"agent"`
		Gateway   map[string]any `json:"gateway"`
		Platforms []any          `json:"platforms"`
		UI        map[string]any `json:"ui"`
		Sysmon    map[string]any `json:"sysmon"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &ov) != nil {
		t.Fatalf("overview: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if ov.Agent.State != "stopped" || ov.Gateway == nil || ov.Platforms == nil || ov.UI == nil || ov.Sysmon == nil {
		t.Fatalf("unexpected overview payload: %s", rec.Body.String())
	}

	// GET /ctl/v1/incidents/{id}: paging (tail, before, after) and includeLive behavior.
	incID := "inc-20261225010203"
	if err := os.MkdirAll(e.Paths.IncidentDir(incID), 0o755); err != nil {
		t.Fatal(err)
	}
	incRec := &agent.IncidentRecord{
		ID:        incID,
		CreatedAt: time.Now().UTC(),
		Trigger:   agent.TriggerStartFailure,
		Detail:    "startup failed",
		Status:    agent.StatusRepairing,
	}
	if err := incRec.Save(e.Paths); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.Paths.RecoveryLog(incID), []byte("rec-log-1\nrec-log-2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(e.Paths.RecoverySessionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sessionLines := strings.Join([]string{
		`{"type":"message","n":1}`,
		`{"type":"message","n":2}`,
		`{"type":"message","n":3}`,
		`{"type":"message","n":4}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(e.Paths.RecoverySessionsDir, incID+".jsonl"), []byte(sessionLines), 0o644); err != nil {
		t.Fatal(err)
	}
	recLive.HandleEvent(incID, pirpc.Event{Type: "recovery_start", At: time.Now()})

	// Tail page with default includeLive: returns last 2 events + recoveryLive.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/incidents/"+incID+"?limit=2", nil))
	var incPage1 struct {
		Incident       agent.IncidentRecord  `json:"incident"`
		RecoveryEvents []json.RawMessage     `json:"recoveryEvents"`
		RecoveryLog    []string              `json:"recoveryLog"`
		StartOffset    int64                 `json:"startOffset"`
		NextOffset     int64                 `json:"nextOffset"`
		HasMore        bool                  `json:"hasMore"`
		Reset          bool                  `json:"reset"`
		RecoveryLive   *RecoveryLiveSnapshot `json:"recoveryLive"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &incPage1) != nil {
		t.Fatalf("incident detail page1: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if incPage1.Incident.ID != incID || len(incPage1.RecoveryEvents) != 2 || len(incPage1.RecoveryLog) != 2 || !incPage1.HasMore || !incPage1.Reset || incPage1.StartOffset <= 0 || incPage1.NextOffset <= incPage1.StartOffset {
		t.Fatalf("incident detail page1 mismatch: %+v", incPage1)
	}
	if incPage1.RecoveryLive == nil || incPage1.RecoveryLive.Phase != "thinking" {
		t.Fatalf("incident detail page1 recoveryLive = %+v, want thinking", incPage1.RecoveryLive)
	}
	if !strings.Contains(string(incPage1.RecoveryEvents[0]), `"n":3`) || !strings.Contains(string(incPage1.RecoveryEvents[1]), `"n":4`) {
		t.Fatalf("page1 events = %s", rec.Body.String())
	}

	// Backward page with includeLive=0: returns earlier 2 events, reset=false, and omits recoveryLive.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/ctl/v1/incidents/%s?before=%d&limit=2&includeLive=0", incID, incPage1.StartOffset), nil))
	var rawPage2 map[string]json.RawMessage
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &rawPage2) != nil {
		t.Fatalf("incident detail page2: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, hasLive := rawPage2["recoveryLive"]; hasLive {
		t.Fatalf("expected recoveryLive omitted with includeLive=0 and reset=false: %s", rec.Body.String())
	}
	var incPage2 struct {
		RecoveryEvents []json.RawMessage `json:"recoveryEvents"`
		HasMore        bool              `json:"hasMore"`
		Reset          bool              `json:"reset"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &incPage2); err != nil || len(incPage2.RecoveryEvents) != 2 || incPage2.HasMore || incPage2.Reset {
		t.Fatalf("incident detail page2 mismatch: %+v (%s)", incPage2, rec.Body.String())
	}
	if !strings.Contains(string(incPage2.RecoveryEvents[0]), `"n":1`) || !strings.Contains(string(incPage2.RecoveryEvents[1]), `"n":2`) {
		t.Fatalf("page2 events = %s", rec.Body.String())
	}

	// Forward page at EOF with includeLive=0: empty events, reset=false, omits recoveryLive.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/ctl/v1/incidents/%s?after=%d&includeLive=0", incID, incPage1.NextOffset), nil))
	var rawPage3 map[string]json.RawMessage
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &rawPage3) != nil {
		t.Fatalf("incident detail page3: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, hasLive := rawPage3["recoveryLive"]; hasLive {
		t.Fatalf("expected recoveryLive omitted on forward EOF page: %s", rec.Body.String())
	}
	// Invalid paging query -> 400; missing incident -> 400.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/incidents/"+incID+"?after=1&before=2", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("incident invalid paging: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/incidents/inc-20261225999999", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing incident: status=%d body=%s", rec.Code, rec.Body.String())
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

	// Slow /ctl/v1/events subscriber eviction: when a client stops draining, flooding the hub
	// overflows the 256-item subscriber buffer, evicting the subscriber and closing the stream cleanly.
	slowCtx, slowCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer slowCancel()
	sreq, _ := http.NewRequestWithContext(slowCtx, http.MethodGet, ts.URL+"/ctl/v1/events", nil)
	sresp, err := http.DefaultClient.Do(sreq)
	if err != nil {
		t.Fatal(err)
	}
	defer sresp.Body.Close()
	if sresp.StatusCode != http.StatusOK {
		t.Fatalf("slow /events status = %d", sresp.StatusCode)
	}

	payload := strings.Repeat("x", 16*1024)
	for i := range 2000 {
		hub.Publish("overview", map[string]any{"seq": i, "pad": payload})
	}

	// Drain until EOF: server must close the stream after eviction without waiting for slowCtx timeout.
	drainDone := make(chan error, 1)
	go func() {
		buf := make([]byte, 32*1024)
		for {
			_, rerr := sresp.Body.Read(buf)
			if rerr != nil {
				drainDone <- rerr
				return
			}
		}
	}()
	select {
	case rerr := <-drainDone:
		if rerr.Error() != "EOF" {
			t.Fatalf("evicted /events stream ended with %v, want EOF", rerr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("evicted /events stream did not close")
	}
}
