package incident

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/wire"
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

func prepare(t *testing.T) *testenv.Env {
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
	return e
}

func TestRunHooks(t *testing.T) {
	e := prepare(t)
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
	lines := strings.Split(strings.TrimSpace(string(got)), "\n")
	if lines[0] != e.Paths.ConfigDir {
		t.Fatalf("cwd %q", lines[0])
	}
	text := string(got)
	for _, want := range []string{"BEARBOT_EVENT=maintenance_enter", "BEARBOT_INCIDENT_ID=inc-20261027083000", "BEARBOT_REASON=原因", "BEARBOT_REPORT=报告", "PATH=" + layout.RootPATH} {
		if !strings.Contains(text, want) {
			t.Fatalf("hook output lacks %q:\n%s", want, text)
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

func TestRecordFiles(t *testing.T) {
	e := prepare(t)
	p := e.Paths
	if text, err := ListText(p); err != nil || text != "还没有故障记录\n" {
		t.Fatalf("empty list = %q %v", text, err)
	}
	id1, err := newID(p)
	if err != nil {
		t.Fatal(err)
	}
	id2, err := newID(p)
	if err != nil {
		t.Fatal(err)
	}
	if id1 == id2 || !ValidID(id1) || !ValidID(id2) {
		t.Fatalf("ids %s %s", id1, id2)
	}
	if err := os.Remove(p.IncidentDir(id2)); err != nil {
		t.Fatal(err)
	}
	code := 1
	thread, requester := "telegram:-100", "telegram:1"
	rec := &Record{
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
	attempt, err := os.ReadFile(filepath.Join(p.IncidentDir(id1), "attempts", "1.md"))
	if err != nil || !strings.Contains(string(attempt), "工厂函数不要抛出异常") || !strings.Contains(string(attempt), "检查：未通过（chk-1") {
		t.Fatalf("attempts/1.md = %s %v", attempt, err)
	}
	loaded, err := Load(p, id1)
	if err != nil || loaded.Trigger != TriggerStartFailure || *loaded.Exit.Code != 1 || loaded.LastApply.Snapshot != "apply/3" {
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
	list, err := ListText(p)
	if err != nil || !strings.Contains(list, id1) || !strings.Contains(list, "维护状态") {
		t.Fatalf("list = %q %v", list, err)
	}
	show, err := ShowText(p, id1)
	if err != nil || !strings.Contains(show, "Error: Failed to load extension") || !strings.Contains(show, p.RecoveryLog(id1)) {
		t.Fatalf("show = %q %v", show, err)
	}
	if _, err := ShowText(p, "inc-20000101000000"); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("missing incident: %v", err)
	}
	if _, err := Load(p, "../etc"); err == nil {
		t.Fatal("invalid id accepted")
	}
}

func TestCheckProblems(t *testing.T) {
	file, line, col := "/w/.pi/extensions/a.ts", 3, 9
	exit := 1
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

type testHost struct {
	e      *testenv.Env
	u      *layout.Users
	repo   *snapshot.Repo
	st     state.State
	log    *slog.Logger
	notify []string
}

func (h *testHost) Paths() layout.Paths                          { return h.e.Paths }
func (h *testHost) Users() *layout.Users                         { return h.u }
func (h *testHost) Config() *config.Config                       { return &config.Config{} }
func (h *testHost) Node() string                                 { return "node" }
func (h *testHost) Repo() *snapshot.Repo                         { return h.repo }
func (h *testHost) Logger() *slog.Logger                         { return h.log }
func (h *testHost) State() *state.State                          { return &h.st }
func (h *testHost) Update(fn func(*state.State)) error           { fn(&h.st); return nil }
func (h *testHost) SetWire(wire.AgentState, string)              {}
func (h *testHost) Notify(msg string)                            { h.notify = append(h.notify, msg) }
func (h *testHost) Check(context.Context) (*check.Report, error) { return nil, nil }
func (h *testHost) StartAgent(context.Context, bool) error       { return nil }
func (h *testHost) LockChanges(context.Context) (func(), error)  { return func() {}, nil }

func TestMaintenanceAtomicExitOnResolveAndPrepareRepair(t *testing.T) {
	e := prepare(t)
	incID := "inc-20261221120000"
	rec := &Record{
		ID:        incID,
		CreatedAt: time.Now(),
		Trigger:   TriggerStartFailure,
		Detail:    "boom",
		Before:    "incident/" + incID + "/before",
		Status:    StatusMaintenance,
	}
	if err := os.MkdirAll(e.Paths.IncidentDir(incID), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := rec.Save(e.Paths); err != nil {
		t.Fatal(err)
	}
	h := &testHost{
		e:   e,
		u:   e.Users(t),
		log: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		st: state.State{
			Maintenance: &state.Maintenance{Reason: "测试维护", IncidentID: &incID, Since: time.Now()},
			OpenIncident: &state.OpenIncident{
				ID:      incID,
				Trigger: TriggerStartFailure,
				State:   state.IncidentMaintenance,
			},
		},
	}
	m := New(h)

	if err := m.prepareRepair(rec, "管理员说明", "测试维护", true); err != nil {
		t.Fatal(err)
	}
	if h.st.Maintenance != nil || h.st.OpenIncident.State != state.IncidentRepairing {
		t.Fatalf("状态未原子切换：maint=%v open=%+v", h.st.Maintenance, h.st.OpenIncident)
	}

	h.st.Maintenance = &state.Maintenance{Reason: "回滚前维护", IncidentID: &incID, Since: time.Now()}
	h.st.OpenIncident.State = state.IncidentMaintenance
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	how := "回滚到 init"
	err := m.ResolveAndExitMaintenance(ctx, ResolvedByRollback, "回滚到 init", &how)
	if err == nil {
		t.Fatal("已取消的上下文应返回错误")
	}
	if h.st.Maintenance != nil || h.st.OpenIncident.State != state.IncidentProbation {
		t.Fatalf("回滚原子提交失败：maint=%v open=%+v", h.st.Maintenance, h.st.OpenIncident)
	}
}

func TestCreateOriginFromWorkspaceTree(t *testing.T) {
	e := prepare(t)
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
	applyCommit, err := repo.Commit(ctx, "apply/1", snapshot.Message{
		Summary:   "add a.ts",
		Requester: requester,
		Thread:    thread,
	})
	if err != nil {
		t.Fatal(err)
	}

	h := &testHost{
		e:    e,
		u:    u,
		repo: repo,
		log:  slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		st: state.State{
			RunningSnapshot: initCommit, // pending apply / repair --force during draining
		},
	}
	m := New(h)

	// 1. Workspace tree matches apply/1 even though RunningSnapshot is still init.
	rec1, err := m.create(ctx, TriggerAdmin, "force repair", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rec1.Origin.Thread == nil || *rec1.Origin.Thread != thread || rec1.Origin.Requester == nil || *rec1.Origin.Requester != requester {
		t.Fatalf("pending apply origin = %+v, want %s / %s", rec1.Origin, thread, requester)
	}

	// 2. Unapplied edit in workspace while RunningSnapshot == applyCommit -> Origin must be nil.
	h.st.RunningSnapshot = applyCommit
	if err := os.WriteFile(extFile, []byte("export default () => { /* edited */ }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rec2, err := m.create(ctx, TriggerProbationExit, "unapplied edit", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rec2.Origin.Thread != nil || rec2.Origin.Requester != nil {
		t.Fatalf("unapplied edit origin = %+v, want nil", rec2.Origin)
	}

	// 3. Snapshot restore to init while RunningSnapshot == applyCommit -> Origin must be nil.
	if _, err := repo.Restore(ctx, snapshot.InitTag, nil); err != nil {
		t.Fatal(err)
	}
	rec3, err := m.create(ctx, TriggerProbationExit, "after restore", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rec3.Origin.Thread != nil || rec3.Origin.Requester != nil {
		t.Fatalf("after restore origin = %+v, want nil", rec3.Origin)
	}

	// 4. Restore back to apply/1 -> tree matches apply/1 again -> Origin is set.
	if _, err := repo.Restore(ctx, "apply/1", nil); err != nil {
		t.Fatal(err)
	}
	rec4, err := m.create(ctx, TriggerProbationExit, "matches apply/1", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rec4.Origin.Thread == nil || *rec4.Origin.Thread != thread || rec4.Origin.Requester == nil || *rec4.Origin.Requester != requester {
		t.Fatalf("matching apply/1 origin = %+v, want %s / %s", rec4.Origin, thread, requester)
	}
}
