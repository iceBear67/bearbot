package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/wire"
)

func prepareIncidentEnv(t *testing.T, includeRunDir bool) *testenv.Env {
	t.Helper()
	e := testenv.New(t)
	u := e.Users(t)
	if includeRunDir {
		if err := os.MkdirAll(filepath.Dir(e.Paths.RunDir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, d := range e.Paths.Dirs() {
		if !includeRunDir && d.Path == e.Paths.RunDir {
			continue
		}
		if _, err := layout.EnsureDir(d, u); err != nil {
			t.Fatal(err)
		}
	}
	return e
}

func newIncidentTestSup(t *testing.T, e *testenv.Env, repo *snapshot.Repo, st *state.State) *Supervisor {
	t.Helper()
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	u := e.Users(t)
	log := slog.New(slog.DiscardHandler)
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{
		Paths: e.Paths, Users: u, Config: cfg, Repo: repo,
		Gateway: gw, Logger: log, State: st, Node: "node",
	})
	t.Cleanup(func() {
		_ = gw.Stop(time.Second)
		_ = s.Close()
	})
	return s
}

func TestRunHooks(t *testing.T) {
	e := prepareIncidentEnv(t, false)
	out := filepath.Join(e.Root, "hook.out")
	script := filepath.Join(e.Paths.ConfigDir, "hook.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\npwd > "+out+"\nenv | grep '^BEARBOT_' | sort >> "+out+"\necho \"PATH=$PATH\" >> "+out+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	ev := HookEvent{Event: EventMaintenanceEnter, IncidentID: "inc-20261027083000", Reason: "原因\n第二行", Report: "报告"}
	start := time.Now()
	RunHooks(context.Background(), e.Paths, []string{"exit 3", "sleep 30", script}, time.Second, ev, log)
	if time.Since(start) > 10*time.Second {
		t.Fatal("the timeout did not stop the sleeping hook")
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatalf("the hook after the failing ones did not run: %v\n%s", err, logs.String())
	}
	if first := strings.Split(strings.TrimSpace(string(got)), "\n")[0]; first != e.Paths.ConfigDir {
		t.Fatalf("cwd %q", first)
	}
	for _, want := range []string{"BEARBOT_EVENT=maintenance_enter", "BEARBOT_INCIDENT_ID=inc-20261027083000", "BEARBOT_REASON=原因", "BEARBOT_REPORT=报告", "PATH=" + layout.RootPATH} {
		if !strings.Contains(string(got), want) {
			t.Fatalf("hook output lacks %q:\n%s", want, got)
		}
	}
	for _, want := range []string{"maintenance hook failed", "退出码 3", "超过"} {
		if !strings.Contains(logs.String(), want) {
			t.Fatalf("log lacks %q:\n%s", want, logs.String())
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	afterCancel := filepath.Join(e.Root, "after_cancel.out")
	RunHooks(ctx, e.Paths, []string{"echo ok > " + afterCancel}, time.Second, ev, log)
	if data, err := os.ReadFile(afterCancel); err != nil || strings.TrimSpace(string(data)) != "ok" {
		t.Fatalf("canceled parent ctx stopped hook: data=%q err=%v", data, err)
	}
}

func TestIncidentRecordFiles(t *testing.T) {
	e := prepareIncidentEnv(t, false)
	p := e.Paths
	if text, err := ListIncidentsText(p); err != nil || text != "还没有故障记录\n" {
		t.Fatalf("empty list = %q %v", text, err)
	}
	id1, err := newIncidentID(p)
	if err != nil {
		t.Fatal(err)
	}
	id2, err := newIncidentID(p)
	if err != nil {
		t.Fatal(err)
	}
	if id1 == id2 || !ValidIncidentID(id1) || !ValidIncidentID(id2) {
		t.Fatalf("ids %s %s", id1, id2)
	}
	if err := os.Remove(p.IncidentDir(id2)); err != nil {
		t.Fatal(err)
	}
	code := 1
	thread, requester := "telegram:-100", "telegram:1"
	rec := &IncidentRecord{
		ID: id1, CreatedAt: time.Now(), Trigger: TriggerStartFailure, Detail: "进程退出",
		Exit:       &proc.ExitStatus{Code: &code},
		StderrTail: []string{"Error: Failed to load extension"},
		LastApply:  &state.Applied{Snapshot: "apply/3", Summary: "加了一个扩展", Origin: state.Origin{Thread: &thread, Requester: &requester}},
		Origin:     state.Origin{Thread: &thread, Requester: &requester},
		DiffStat:   " workspace/.pi/extensions/a.ts | 3 +++",
		Before:     "incident/" + id1 + "/before",
		Status:     StatusMaintenance, MaintenanceReason: "recovery 无法运行",
		Repairs: []Repair{{StartedAt: time.Now(), Note: "看看 a.ts", Result: "进入维护状态"}},
	}
	a := Attempt{N: 1, Snapshot: "incident/" + id1 + "/attempt-1", Commit: strings.Repeat("a", 40), ReportedAt: time.Now(),
		Report: wire.RecoveryReport{Status: wire.ReportFixed, Summary: "把 a.ts 移到 .disabled", ChangedFiles: []string{"/a.ts"}, Lesson: "工厂函数不要抛出异常"},
		Check:  &CheckSummary{ID: "chk-1", Passed: false, ReportPath: "/r.json", Problems: "试运行未通过"}}
	if err := rec.Save(p); err != nil {
		t.Fatal(err)
	}
	if err := rec.SaveAttempt(p, a); err != nil {
		t.Fatal(err)
	}
	if attempt, err := os.ReadFile(filepath.Join(p.IncidentDir(id1), "attempts", "1.md")); err != nil || !strings.Contains(string(attempt), "工厂函数不要抛出异常") || !strings.Contains(string(attempt), "检查：未通过（chk-1") {
		t.Fatalf("attempts/1.md = %s %v", attempt, err)
	}
	if loaded, err := LoadIncident(p, id1); err != nil || loaded.Trigger != TriggerStartFailure || *loaded.Exit.Code != 1 || loaded.LastApply.Snapshot != "apply/3" {
		t.Fatalf("loaded = %+v %v", loaded, err)
	}
	report, err := os.ReadFile(filepath.Join(p.IncidentDir(id1), "report.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"# 故障 " + id1, "状态：维护状态", "触发：启动失败", "退出码 1", "快照 apply/3，摘要 加了一个扩展，发起者 telegram:1，会话串 telegram:-100", "管理员说明：看看 a.ts", "recovery 无法运行"} {
		if !strings.Contains(string(report), want) {
			t.Errorf("report.md lacks %q:\n%s", want, report)
		}
	}
	if list, err := ListIncidentsText(p); err != nil || !strings.Contains(list, id1) || !strings.Contains(list, "维护状态") {
		t.Fatalf("list = %q %v", list, err)
	}
	if show, err := ShowIncidentText(p, id1); err != nil || !strings.Contains(show, "Error: Failed to load extension") || !strings.Contains(show, p.RecoveryLog(id1)) {
		t.Fatalf("show = %q %v", show, err)
	}
	if _, err := ShowIncidentText(p, "inc-20000101000000"); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("missing incident: %v", err)
	}
	if _, err := LoadIncident(p, "../etc"); err == nil {
		t.Fatal("invalid id accepted")
	}
}

func TestCheckProblemsAndFailureBrief(t *testing.T) {
	file, line, col, exit := "/w/.pi/extensions/a.ts", 3, 9, 1
	rep := &check.Report{
		Location:  check.Location{Passed: true},
		Typecheck: check.Typecheck{Ran: true, Passed: false, Errors: []check.TypeError{{File: &file, Line: &line, Column: &col, Code: "TS2322", Message: "不能赋值"}}},
	}
	if got := checkProblems(rep); !strings.Contains(got, "/w/.pi/extensions/a.ts(3,9): TS2322 不能赋值") {
		t.Fatalf("typecheck problems = %q", got)
	}
	rep = &check.Report{Location: check.Location{Passed: true}, Typecheck: check.Typecheck{Ran: true, Passed: true},
		Trial: check.Trial{Ran: true, Passed: false, ExitCode: &exit, Stderr: "a\nError: boom\n"}}
	if got := checkProblems(rep); !strings.Contains(got, "试运行未通过（退出码 1）") || !strings.Contains(got, "Error: boom") {
		t.Fatalf("trial problems = %q", got)
	}
	f := &Failure{Trigger: TriggerStartFailure, Detail: "退出", Stderr: []string{"1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"}}
	if b := f.Brief(); strings.Contains(b, "\n1\n") || !strings.HasSuffix(b, "\n12") || strings.Count(b, "\n") != 11 {
		t.Fatalf("brief = %q", b)
	}
}

func TestMaintenanceAtomicExitAndRequestResume(t *testing.T) {
	e := prepareIncidentEnv(t, false)
	incID := "inc-20261221120000"
	rec := &IncidentRecord{
		ID: incID, CreatedAt: time.Now(), Trigger: TriggerStartFailure, Detail: "boom",
		Before: "incident/" + incID + "/before", Status: StatusMaintenance,
		Repairs: []Repair{{StartedAt: time.Now()}},
	}
	if err := os.MkdirAll(e.Paths.IncidentDir(incID), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := rec.Save(e.Paths); err != nil {
		t.Fatal(err)
	}
	st := &state.State{
		Version:      state.Version,
		Maintenance:  &state.Maintenance{Reason: "测试维护", IncidentID: &incID, Since: time.Now()},
		OpenIncident: &state.OpenIncident{ID: incID, Trigger: TriggerStartFailure, State: state.IncidentMaintenance},
	}
	s := newIncidentTestSup(t, e, nil, st)

	if err := s.prepareRepair(rec, "管理员说明", "测试维护", true); err != nil {
		t.Fatal(err)
	}
	if st.Maintenance != nil || st.OpenIncident.State != state.IncidentRepairing {
		t.Fatalf("状态未原子切换：maint=%v open=%+v", st.Maintenance, st.OpenIncident)
	}

	st.Maintenance = &state.Maintenance{Reason: "回滚前维护", IncidentID: &incID, Since: time.Now()}
	st.OpenIncident.State = state.IncidentMaintenance
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	how := "回滚到 init"
	if err := s.resolveAndExitMaintenance(ctx, ResolvedByRollback, "回滚到 init", &how, nil); err == nil {
		t.Fatal("已取消的上下文应返回错误")
	}
	if st.Maintenance != nil || st.OpenIncident.State != state.IncidentProbation {
		t.Fatalf("回滚原子提交失败：maint=%v open=%+v", st.Maintenance, st.OpenIncident)
	}

	// RequestResume cancels active work and persists resuming state.
	st.OpenIncident.State = state.IncidentRepairing
	if ok, err := s.requestRepairResume(); err != nil || ok {
		t.Fatalf("requestRepairResume without active session = %v, %v", ok, err)
	}
	workCtx, workCancel := context.WithCancel(context.Background())
	defer workCancel()
	sess := &repairSession{ctx: context.Background(), incidentID: incID, rec: rec, interruptible: true, workCancel: workCancel}
	s.incMu.Lock()
	s.activeRepair = sess
	s.incMu.Unlock()
	defer func() {
		s.incMu.Lock()
		s.activeRepair = nil
		s.incMu.Unlock()
	}()

	if ok, err := s.requestRepairResume(); err != nil || !ok {
		t.Fatalf("requestRepairResume = %v, %v", ok, err)
	}
	if s.CurrentState() != wire.Resuming || st.OpenIncident.State != state.IncidentResuming {
		t.Fatalf("state=%s open=%+v", s.CurrentState(), st.OpenIncident)
	}
	if loaded, err := LoadIncident(e.Paths, incID); err != nil || loaded.Status != StatusResuming {
		t.Fatalf("loaded = %+v, %v", loaded, err)
	}
	select {
	case <-workCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("workCtx was not cancelled by requestRepairResume")
	}
	if ok, err := s.requestRepairResume(); err != nil || !ok {
		t.Fatalf("idempotent requestRepairResume = %v, %v", ok, err)
	}
	if err := s.recordResuming(sess); err != nil {
		t.Fatal(err)
	}
	if loaded, err := LoadIncident(e.Paths, incID); err != nil || loaded.Status != StatusResuming || loaded.Repairs[len(loaded.Repairs)-1].Result != "管理员中断修复并切换为恢复运行" {
		t.Fatalf("after recordResuming = %+v, %v", loaded, err)
	}
}

func TestCreateIncidentOriginFromWorkspaceTree(t *testing.T) {
	e := prepareIncidentEnv(t, false)
	u := e.Users(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	repo, err := snapshot.Open(e.Paths, u, cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := repo.Init(ctx); err != nil {
		t.Fatal(err)
	}
	extDir := filepath.Join(e.Paths.WorkspaceDir, ".pi", "extensions")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	extFile := filepath.Join(extDir, "a.ts")
	if err := os.WriteFile(extFile, []byte("export default () => {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	initCommit, err := repo.Resolve(ctx, snapshot.InitTag)
	if err != nil {
		t.Fatal(err)
	}
	thread, requester := "telegram:-100", "telegram:1"
	applyCommit, err := repo.Commit(ctx, "apply/1", snapshot.Message{Summary: "add a.ts", Requester: requester, Thread: thread})
	if err != nil {
		t.Fatal(err)
	}
	st := &state.State{Version: state.Version, RunningSnapshot: initCommit}
	s := newIncidentTestSup(t, e, repo, st)

	checkOrigin := func(name string, wantMatch bool) {
		t.Helper()
		rec, err := s.createIncident(ctx, TriggerProbationExit, name, nil, nil, nil, false)
		if err != nil {
			t.Fatal(err)
		}
		matched := rec.Origin.Thread != nil && *rec.Origin.Thread == thread && rec.Origin.Requester != nil && *rec.Origin.Requester == requester
		if matched != wantMatch {
			t.Fatalf("%s: origin = %+v, wantMatch=%v", name, rec.Origin, wantMatch)
		}
	}
	checkOrigin("pending apply", true)
	st.RunningSnapshot = applyCommit
	if err := os.WriteFile(extFile, []byte("export default () => { /* edited */ }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	checkOrigin("unapplied edit", false)
	if _, err := repo.Restore(ctx, snapshot.InitTag, nil); err != nil {
		t.Fatal(err)
	}
	checkOrigin("after restore init", false)
	if _, err := repo.Restore(ctx, "apply/1", nil); err != nil {
		t.Fatal(err)
	}
	checkOrigin("matches apply/1", true)
}

func TestRecoveryProfileCredentialsAndProcess(t *testing.T) {
	e := prepareIncidentEnv(t, true)
	e.RequireRepoFile(t, "extensions/bearbot-recovery/index.ts")
	e.RequireRepoFile(t, "recovery-profile/settings.json")
	u := e.Users(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	p := e.Paths
	ctx := context.Background()

	// PrepareProfile + override + RemoveProfile.
	if err := PrepareRecoveryProfile(p, u); err != nil {
		t.Fatal(err)
	}
	if settings, err := os.ReadFile(filepath.Join(p.RecoveryAgentDir, "settings.json")); err != nil || !strings.Contains(string(settings), `"defaultProvider": "anthropic"`) {
		t.Fatalf("template settings = %s %v", settings, err)
	}
	if info, err := os.Stat(p.RecoveryAgentDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("recovery agent dir: %v %v", info, err)
	}
	if prov, err := recoveryProvider(p); err != nil || prov != "anthropic" {
		t.Fatalf("provider %q %v", prov, err)
	}

	// Credentials check: missing -> [recovery.env] -> models.json.
	id := "inc-20261027083000"
	if err := checkRecoveryCredentials(ctx, p, u, cfg, node, id); err == nil || !strings.Contains(err.Error(), "没有 anthropic 的可用凭据") {
		t.Fatalf("without credentials: %v", err)
	}
	c := testenv.DefaultConfig()
	c.RecoveryEnv = map[string]string{"ANTHROPIC_API_KEY": "sk-ant-test"}
	e.WriteConfig(t, c)
	cfgWithEnv, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := checkRecoveryCredentials(ctx, p, u, cfgWithEnv, node, id); err != nil {
		t.Fatalf("with [recovery.env]: %v", err)
	}

	// Override files & stale cleanup.
	if err := os.WriteFile(filepath.Join(p.RecoveryAgentDir, "stale.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	e.InstallModel(t, testenv.Model{BaseURL: "http://127.0.0.1:9/v1", APIKey: "k", ID: "m1"})
	if err := os.WriteFile(filepath.Join(p.RecoveryOverrideDir, "auth.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := PrepareRecoveryProfile(p, u); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(p.RecoveryAgentDir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
		if info, err := entry.Info(); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", entry.Name(), info.Mode(), err)
		}
	}
	if strings.Join(names, ",") != "auth.json,models.json,settings.json" {
		t.Fatalf("files %v", names)
	}
	if prov, err := recoveryProvider(p); err != nil || prov != testenv.Provider {
		t.Fatalf("provider %q %v", prov, err)
	}
	if err := checkRecoveryCredentials(ctx, p, u, cfg, node, id); err != nil {
		t.Fatalf("with models.json: %v", err)
	}

	// Process start, prompt without credentials, close.
	for range 2 {
		if err := RemoveRecoveryProfile(p); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(p.RecoveryAgentDir); !os.IsNotExist(err) {
			t.Fatalf("%s after RemoveRecoveryProfile: %v", p.RecoveryAgentDir, err)
		}
	}
	// Reset override files so pi runs with default anthropic (no key) and reports No API key.
	for _, f := range recoveryOverrideFiles {
		_ = os.Remove(filepath.Join(p.RecoveryOverrideDir, f))
	}
	if err := PrepareRecoveryProfile(p, u); err != nil {
		t.Fatal(err)
	}
	logw := proc.NewLogWriter(p.RecoveryLog(id), 100)
	defer logw.Close()
	rp, err := startRecoveryProcess(ctx, p, u, cfg, node, id, logw, slog.Default(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := rp.prompt(ctx, "故障 "+id); err == nil || !strings.Contains(err.Error(), "No API key") {
		t.Fatalf("prompt without credentials: %v", err)
	}
	start := time.Now()
	if err := rp.close(); err != nil {
		t.Fatal(err)
	}
	if !rp.p.Exit().Success() || time.Since(start) > 5*time.Second {
		t.Fatalf("exit %s after %v", rp.p.Exit(), time.Since(start))
	}
	if logData, err := os.ReadFile(p.RecoveryLog(id)); err != nil || !strings.Contains(string(logData), "recovery 进程启动于") || !strings.Contains(string(logData), "daemon 发送提示") {
		t.Fatalf("recovery log = %s %v", logData, err)
	}
}

func TestMergeRollbackAndTarget(t *testing.T) {
	alice, bob, thread, thread2 := "telegram:1", "telegram:2", "telegram:-100", "console:main"
	r1 := mergeRollback(nil, 1, "apply/2^", "rollback/1/before", []state.Reverted{{Ref: "apply/2", Summary: "二"}}, &alice, &thread)
	want := &state.Rollback{ID: 1, Target: "apply/2^", Saved: "rollback/1/before", Reverted: []state.Reverted{{Ref: "apply/2", Summary: "二"}}, Requesters: []string{alice}, Thread: &thread}
	if !reflect.DeepEqual(r1, want) {
		t.Fatalf("new record = %+v", r1)
	}
	r1.Notified = true
	r2 := mergeRollback(r1, 2, "apply/1^", "rollback/2/before", []state.Reverted{{Ref: "apply/1", Summary: "一"}, {Ref: "apply/2", Summary: "二"}}, &bob, &thread2)
	if r2.ID != 2 || r2.Target != "apply/1^" || r2.Saved != "rollback/2/before" || *r2.Thread != thread2 || r2.Notified ||
		!reflect.DeepEqual(r2.Requesters, []string{alice, bob}) ||
		!reflect.DeepEqual(r2.Reverted, []state.Reverted{{Ref: "apply/2", Summary: "二"}, {Ref: "apply/1", Summary: "一"}}) {
		t.Fatalf("merged = %+v", r2)
	}
	r3 := mergeRollback(r2, 3, "init", "rollback/3/before", nil, nil, nil)
	if r3.Thread != nil || !reflect.DeepEqual(r3.Requesters, []string{alice, bob}) || len(r3.Reverted) != 2 {
		t.Fatalf("merged cli = %+v", r3)
	}
	cli := mergeRollback(nil, 1, "init", "rollback/1/before", nil, nil, nil)
	if cli.Requesters != nil || cli.Reverted == nil || len(cli.Reverted) != 0 {
		t.Fatalf("cli record = %+v", cli)
	}

	e := prepareIncidentEnv(t, false)
	repo, err := snapshot.Open(e.Paths, e.Users(t))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := repo.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := rollbackTarget(ctx, repo, ""); err == nil || !strings.Contains(err.Error(), "还没有任何应用记录") {
		t.Fatalf("default target without applies: %v", err)
	}
	for _, bad := range []string{"-x", "apply/1;rm", "HEAD", "apply/x"} {
		if _, err := rollbackTarget(ctx, repo, bad); err == nil || !strings.Contains(err.Error(), "无效的快照引用") {
			t.Fatalf("%q: %v", bad, err)
		}
	}
	if _, err := rollbackTarget(ctx, repo, "apply/7"); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("missing snapshot: %v", err)
	}
	e.WriteFile(t, "/bearbot/workspace/.pi/extensions/a.ts", "export default function () {}\n")
	if _, err := repo.Commit(ctx, snapshot.ApplyTag(1), snapshot.Message{Summary: "一"}); err != nil {
		t.Fatal(err)
	}
	if got, err := rollbackTarget(ctx, repo, ""); err != nil || got != "apply/1^" {
		t.Fatalf("default target = %q %v", got, err)
	}
	if got, err := rollbackTarget(ctx, repo, "init"); err != nil || got != "init" {
		t.Fatalf("init = %q %v", got, err)
	}
}

func startScriptedRecoveryProcess(t *testing.T, e *testenv.Env, cfg *config.Config, id, jsScript string) *recoveryProcess {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	logw := proc.NewLogWriter(e.Paths.RecoveryLog(id), 100)
	t.Cleanup(func() { _ = logw.Close() })
	rp := &recoveryProcess{
		incidentID: id,
		cfg:        cfg,
		logw:       logw,
		logger:     slog.New(slog.DiscardHandler),
		stderr:     proc.NewRing(recoveryStderrTailLines),
		turns:      make(chan recoveryTurnEnd, 16),
	}
	p, err := proc.Start(proc.Spec{
		Path:      node,
		Args:      []string{"-e", jsScript},
		Dir:       e.Paths.WorkspaceDir,
		StdinPipe: true,
		Stderr:    io.MultiWriter(logw, rp.stderr),
	})
	if err != nil {
		t.Fatal(err)
	}
	rp.p = p
	rp.rpc = pirpc.New(p.Stdin, p.Stdout, pirpc.Options{OnEvent: rp.onEvent, IDPrefix: "rec-test-"})
	go func() { <-p.Done(); rp.rpc.Close() }()
	t.Cleanup(func() { _ = rp.close() })
	return rp
}

func TestWaitReportReminderLoopExitMidWaitAndSteerFallback(t *testing.T) {
	t.Run("reminder loop then maintenance on second clean end", func(t *testing.T) {
		e := prepareIncidentEnv(t, false)
		cfg, err := config.Load(e.ConfigPath)
		if err != nil {
			t.Fatal(err)
		}
		cfg.Recovery.Timeout = 10 * time.Second
		s := newIncidentTestSup(t, e, nil, state.New())
		s.cfg = cfg

		promptLog := filepath.Join(e.Root, "prompts.jsonl")
		script := `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    fs.appendFileSync(` + jsonString(promptLog) + `, JSON.stringify(cmd.message) + "\n");
    process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } }) + "\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\n");
  }
});
`
		rp := startScriptedRecoveryProcess(t, e, cfg, "inc-20261224010001", script)
		sess := &repairSession{ctx: context.Background(), incidentID: rp.incidentID, interruptible: true}

		rep, maintReason, resumed, err := s.waitReport(context.Background(), sess, rp, "initial prompt")
		if err != nil || resumed || rep != nil {
			t.Fatalf("waitReport = rep:%+v maint:%q resumed:%v err:%v", rep, maintReason, resumed, err)
		}
		if maintReason != "提醒之后 recovery 仍然没有提交修复报告，按无法修复处理" {
			t.Fatalf("maintReason = %q", maintReason)
		}
		data, err := os.ReadFile(promptLog)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(data)), "\n")
		if len(lines) != 2 {
			t.Fatalf("received %d prompts, want 2:\n%s", len(lines), data)
		}
		var secondPrompt string
		if err := json.Unmarshal([]byte(lines[1]), &secondPrompt); err != nil || secondPrompt != reportReminder {
			t.Fatalf("second prompt = %q, want reportReminder", secondPrompt)
		}
	})

	t.Run("recovery exits mid-waitReport", func(t *testing.T) {
		e := prepareIncidentEnv(t, false)
		cfg, err := config.Load(e.ConfigPath)
		if err != nil {
			t.Fatal(err)
		}
		cfg.Recovery.Timeout = 10 * time.Second
		s := newIncidentTestSup(t, e, nil, state.New())
		s.cfg = cfg

		script := `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } }) + "\n");
    process.stderr.write("fatal recovery crash\n");
    process.exit(2);
  }
});
`
		rp := startScriptedRecoveryProcess(t, e, cfg, "inc-20261224010002", script)
		sess := &repairSession{ctx: context.Background(), incidentID: rp.incidentID, interruptible: true}

		rep, maintReason, resumed, err := s.waitReport(context.Background(), sess, rp, "initial prompt")
		if err != nil || resumed || rep != nil {
			t.Fatalf("waitReport = rep:%+v maint:%q resumed:%v err:%v", rep, maintReason, resumed, err)
		}
		for _, want := range []string{"recovery 进程退出", "退出码 2", "fatal recovery crash"} {
			if !strings.Contains(maintReason, want) {
				t.Fatalf("maintReason %q missing %q", maintReason, want)
			}
		}
	})

	t.Run("steerForResume falls back to abort then close", func(t *testing.T) {
		e := prepareIncidentEnv(t, false)
		cfg, err := config.Load(e.ConfigPath)
		if err != nil {
			t.Fatal(err)
		}
		s := newIncidentTestSup(t, e, nil, state.New())
		s.cfg = cfg

		// Case 1: steer fails, abort succeeds -> process stays alive and abort marker written.
		abortMarker := filepath.Join(e.Root, "aborted.txt")
		scriptAbortOK := `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "steer") {
    process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: "steer", success: false, error: "steer failed" }) + "\n");
  } else if (cmd.type === "abort") {
    fs.writeFileSync(` + jsonString(abortMarker) + `, "aborted");
    process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: "abort", success: true, data: {} }) + "\n");
  }
});
`
		rp1 := startScriptedRecoveryProcess(t, e, cfg, "inc-20261224010003", scriptAbortOK)
		s.steerForResume(context.Background(), rp1.incidentID, rp1)
		if data, err := os.ReadFile(abortMarker); err != nil || string(data) != "aborted" {
			t.Fatalf("abort fallback did not run: data=%q err=%v", data, err)
		}
		if rp1.p.Exited() {
			t.Fatal("process should remain alive when abort succeeds")
		}

		// Case 2: both steer and abort fail -> steerForResume closes the recovery process.
		scriptBothFail := `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: false, error: cmd.type + " failed" }) + "\n");
});
`
		rp2 := startScriptedRecoveryProcess(t, e, cfg, "inc-20261224010004", scriptBothFail)
		s.steerForResume(context.Background(), rp2.incidentID, rp2)
		if !rp2.p.Exited() {
			t.Fatal("process was not closed after both steer and abort failed")
		}
	})
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
