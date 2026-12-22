package incident

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/recovery"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

const (
	EventMaintenanceEnter = "maintenance_enter"
	EventMaintenanceExit  = "maintenance_exit"
	EventGatewayCrash     = "gateway_crash"

	TriggerStartFailure  = "启动失败"
	TriggerProbationExit = "观察期内退出"
	TriggerRepeatedExit  = "反复退出"
	TriggerAdmin         = "管理员要求"
)

type HookEvent struct {
	Event      string
	IncidentID string
	Reason     string
	Report     string
}

func RunHooks(ctx context.Context, p layout.Paths, commands []string, timeout time.Duration, ev HookEvent, log *slog.Logger) {
	env := append(p.RootEnv(),
		"BEARBOT_EVENT="+ev.Event, "BEARBOT_INCIDENT_ID="+ev.IncidentID,
		"BEARBOT_REASON="+ev.Reason, "BEARBOT_REPORT="+ev.Report,
	)
	for _, cmd := range commands {
		log.Info("running maintenance hook", "event", ev.Event, "command", cmd)
		res, err := proc.Run(context.WithoutCancel(ctx), proc.RunSpec{Path: "/bin/sh", Args: []string{"-c", cmd}, Env: env, Dir: p.ConfigDir, Timeout: timeout})
		if err != nil {
			log.Error("maintenance hook could not run", "event", ev.Event, "command", cmd, "err", err)
		} else if !res.OK() {
			log.Error("maintenance hook failed", "event", ev.Event, "command", cmd, "err", res.Err())
		} else {
			log.Info("maintenance hook finished", "event", ev.Event, "command", cmd, "output", strings.TrimSpace(string(res.Output)))
		}
	}
}

type Failure struct {
	Trigger string
	Detail  string
	Exit    *proc.ExitStatus
	Stderr  []string
}

func (f *Failure) Error() string { return f.Trigger + "：" + f.Detail }

func tailSlice(s []string, n int) []string {
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

func (f *Failure) Brief() string {
	if len(f.Stderr) == 0 {
		return f.Detail
	}
	return f.Detail + "\nstderr 最后的内容：\n" + strings.Join(tailSlice(f.Stderr, 10), "\n")
}

func (f *Failure) Text() string {
	out := fmt.Sprintf("%s\n退出码 / 信号：%s", f.Detail, exitText(f.Exit))
	if tail := tailSlice(f.Stderr, 60); len(tail) > 0 {
		out += fmt.Sprintf("\nstderr 最后 %d 行：\n%s", len(tail), strings.Join(tail, "\n"))
	}
	return out
}

type Host struct {
	Paths           layout.Paths
	Users           *layout.Users
	Config          *config.Config
	Repo            *snapshot.Repo
	Logger          *slog.Logger
	Node            string
	State           func() *state.State
	Update          func(func(*state.State)) error
	SetWire         func(wire.AgentState, string)
	Notify          func(string)
	Check           func(context.Context) (*check.Report, error)
	LockChanges     func(context.Context) (func(), error)
	StartAgent      func(context.Context, bool) error
	StopAgent       func(context.Context) error
	OnRecoveryEvent func(incidentID string, ev pirpc.Event)
}

type Outcome int

const (
	Running Outcome = iota + 1
	InMaintenance
	Resuming
)

type repairSession struct {
	ctx           context.Context
	incidentID    string
	rec           *Record
	recMu         sync.Mutex
	rp            *recovery.Process
	interruptible bool
	resuming      bool
	workCancel    context.CancelFunc
}

type Manager struct {
	h      *Host
	mu     sync.Mutex
	box    chan wire.RecoveryReport
	logs   map[string]*proc.LogWriter
	active *repairSession
}

func New(h *Host) *Manager     { return &Manager{h: h, logs: map[string]*proc.LogWriter{}} }
func (m *Manager) Host() *Host { return m.h }

func (m *Manager) SubmitReport(r wire.RecoveryReport) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.box == nil {
		return errors.New("当前没有等待中的修复报告")
	}
	select {
	case m.box <- r:
		return nil
	default:
		return errors.New("这一轮已经收到修复报告")
	}
}

func (m *Manager) openBox() chan wire.RecoveryReport {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.box = make(chan wire.RecoveryReport, 1)
	return m.box
}

func (m *Manager) takeBox() (wire.RecoveryReport, bool) {
	m.mu.Lock()
	box := m.box
	m.box = nil
	m.mu.Unlock()
	if box != nil {
		select {
		case r := <-box:
			return r, true
		default:
		}
	}
	return wire.RecoveryReport{}, false
}

func (m *Manager) RecoveryLog(id string) *proc.LogWriter {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.logs[id]
}

func (m *Manager) openLog(id string) *proc.LogWriter {
	w := proc.NewLogWriter(m.h.Paths.RecoveryLog(id), 500)
	m.mu.Lock()
	m.logs[id] = w
	m.mu.Unlock()
	return w
}

func (m *Manager) closeLog(id string) {
	m.mu.Lock()
	w := m.logs[id]
	delete(m.logs, id)
	m.mu.Unlock()
	if w != nil {
		if err := w.Close(); err != nil {
			m.h.Logger.Error("close recovery log", "incident", id, "err", err)
		}
	}
}

func (m *Manager) updateRecord(id string, fn func(*Record)) (*Record, error) {
	rec, err := Load(m.h.Paths, id)
	if err != nil {
		return nil, err
	}
	fn(rec)
	if err := rec.Save(m.h.Paths); err != nil {
		return nil, err
	}
	return rec, nil
}

func newID(p layout.Paths) (string, error) {
	for range 5 {
		now := time.Now().UTC()
		id := "inc-" + now.Format("20060102150405")
		if err := os.Mkdir(p.IncidentDir(id), 0o755); err == nil {
			return id, os.Chmod(p.IncidentDir(id), 0o755)
		} else if !errors.Is(err, os.ErrExist) {
			return "", fmt.Errorf("创建故障目录失败：%w", err)
		}
		time.Sleep(now.Truncate(time.Second).Add(time.Second).Sub(time.Now()) + 10*time.Millisecond)
	}
	return "", errors.New("无法分配故障 id")
}

func lastApply(ctx context.Context, repo *snapshot.Repo) (*state.Applied, error) {
	next, err := repo.NextApply(ctx)
	if err != nil || next == 1 {
		return nil, err
	}
	tag := snapshot.ApplyTag(next - 1)
	e, err := repo.Describe(ctx, tag)
	if err != nil {
		return nil, err
	}
	a := &state.Applied{Snapshot: tag, Summary: e.Summary}
	if e.Thread != "" {
		a.Origin.Thread = state.Ptr(e.Thread)
	}
	if e.Requester != "" {
		a.Origin.Requester = state.Ptr(e.Requester)
	}
	return a, nil
}

func (m *Manager) create(ctx context.Context, trigger, detail string, exit *proc.ExitStatus, stderr []string) (*Record, error) {
	return m.createWithRepair(ctx, trigger, detail, exit, stderr, nil, false)
}

func (m *Manager) createWithRepair(ctx context.Context, trigger, detail string, exit *proc.ExitStatus, stderr []string, initialRepair *Repair, clearMaintenance bool) (*Record, error) {
	h := m.h
	h.SetWire(wire.Incident, trigger)
	unlock, err := h.LockChanges(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	ctx = context.WithoutCancel(ctx)
	id, err := newID(h.Paths)
	if err != nil {
		return nil, err
	}
	h.SetWire(wire.Incident, id+"："+trigger)
	if old := h.State().OpenIncident; old != nil {
		now := time.Now()
		if _, err := m.updateRecord(old.ID, func(prev *Record) {
			prev.Status, prev.ClosedAt = StatusClosed, &now
			prev.Resolution = &Resolution{Kind: ResolvedBySuperseded, Detail: "又出现了新的故障 " + id}
		}); err != nil {
			return nil, err
		}
		h.Logger.Info("incident superseded", "incident", old.ID, "by", id)
	}
	rpcTail, err := proc.TailFile(h.Paths.AgentRPCEventsLog, 50)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", h.Paths.AgentRPCEventsLog, err)
	}
	applied, err := lastApply(ctx, h.Repo)
	if err != nil {
		return nil, err
	}
	before := snapshot.IncidentBeforeTag(id)
	if _, err := h.Repo.Commit(ctx, before, snapshot.Message{Summary: fmt.Sprintf("故障 %s：%s", id, trigger)}); err != nil {
		return nil, err
	}
	var origin state.Origin
	if applied != nil {
		if same, err := h.Repo.SameTree(ctx, applied.Snapshot, before); err != nil {
			return nil, err
		} else if same {
			origin = applied.Origin
		}
	}
	base := snapshot.InitTag
	var lastGoodName *string
	if commit, ok, err := h.Repo.LastGood(ctx); err != nil {
		return nil, err
	} else if ok {
		name, err := h.Repo.NameOf(ctx, commit)
		if err != nil {
			return nil, err
		}
		lastGoodName, base = &name, commit
	}
	diff, err := h.Repo.DiffStatPaths(ctx, base, before, nil)
	if err != nil {
		return nil, err
	}
	var repairs []Repair
	if initialRepair != nil {
		repairs = []Repair{*initialRepair}
	}
	rec := &Record{
		ID: id, CreatedAt: time.Now(), Trigger: trigger, Detail: detail, Exit: exit,
		StderrTail: append([]string{}, tailSlice(stderr, 200)...), RPCEvents: rpcTail,
		LastApply: applied, Origin: origin, LastGood: lastGoodName, DiffStat: diff,
		Before: before, Status: StatusRepairing, Repairs: repairs,
	}
	if err := rec.Save(h.Paths); err != nil {
		return nil, err
	}
	if err := h.Update(func(s *state.State) {
		s.OpenIncident = &state.OpenIncident{ID: id, Trigger: trigger, State: state.IncidentRepairing, LastApply: applied}
		s.Crashes, s.ProbationUntil, s.PendingApply, s.Deliver.Applied = nil, nil, nil, nil
		if clearMaintenance {
			s.Maintenance = nil
		}
	}); err != nil {
		return nil, err
	}
	h.Logger.Info("incident opened", "incident", id, "trigger", trigger, "detail", detail)
	return rec, nil
}

func (m *Manager) Open(ctx context.Context, f *Failure) (Outcome, error) {
	rec, err := m.create(ctx, f.Trigger, f.Detail, f.Exit, f.Stderr)
	if err != nil {
		return 0, err
	}
	m.h.Notify(fmt.Sprintf("bearbot 出现故障 %s（%s）：%s\n正在由 recovery 修复，修复期间触发消息会收到维护提示。", rec.ID, rec.Trigger, f.Brief()))
	return m.repair(ctx, rec, "", "")
}

func (m *Manager) Continue(ctx context.Context) (Outcome, error) {
	st := m.h.State()
	if st.OpenIncident == nil {
		return 0, errors.New("没有未关闭的故障")
	}
	rec, err := Load(m.h.Paths, st.OpenIncident.ID)
	if err != nil {
		return 0, err
	}
	note, reason := "", ""
	if n := len(rec.Repairs); n > 0 {
		note, reason = rec.Repairs[n-1].Note, rec.Repairs[n-1].MaintenanceReason
	}
	m.h.Notify(fmt.Sprintf("bearbotd 重新启动时故障 %s（%s）还在修复中，重新运行 recovery。", rec.ID, rec.Trigger))
	return m.repair(ctx, rec, note, reason)
}

func (m *Manager) Repair(ctx context.Context, note string) (Outcome, string, error) {
	st := m.h.State()
	if st.Maintenance == nil {
		return 0, "", errors.New("不在维护状态")
	}
	maint := *st.Maintenance
	var rec *Record
	var err error
	if st.OpenIncident != nil {
		if rec, err = Load(m.h.Paths, st.OpenIncident.ID); err == nil {
			err = m.prepareRepair(rec, note, maint.Reason, true)
		}
	} else {
		entry := Repair{StartedAt: time.Now(), Note: note}
		rec, err = m.createWithRepair(ctx, TriggerAdmin, "管理员在维护状态下执行 repair，维护原因："+maint.Reason, nil, nil, &entry, true)
	}
	if err != nil || ctx.Err() != nil {
		return 0, "", errors.Join(err, ctx.Err())
	}
	m.runHooks(context.WithoutCancel(ctx), EventMaintenanceExit, m.h.Config.Maintenance.OnExit, maint.IncidentID, maint.Reason, "管理员执行 repair")
	outcome, err := m.runRepair(ctx, rec)
	if err != nil {
		return 0, "", err
	}
	return m.repairReply(rec.ID, outcome)
}

func (m *Manager) ForceRepair(ctx context.Context, note string, stderr []string) (Outcome, string, error) {
	rec, err := m.create(ctx, TriggerAdmin, "管理员执行 repair --force，停止了运行中的 agent 进程", nil, stderr)
	if err != nil {
		return 0, "", err
	}
	m.h.Notify(fmt.Sprintf("管理员要求修复：已停止 agent 进程，建立故障 %s，正在由 recovery 修复，修复期间触发消息会收到维护提示。", rec.ID))
	outcome, err := m.repair(ctx, rec, note, "")
	if err != nil {
		return 0, "", err
	}
	return m.repairReply(rec.ID, outcome)
}

func (m *Manager) repairReply(id string, outcome Outcome) (Outcome, string, error) {
	rec, err := Load(m.h.Paths, id)
	if err != nil {
		return 0, "", err
	}
	if outcome == Running {
		a := rec.attempt(rec.Resolution.Attempt)
		return outcome, fmt.Sprintf("故障 %s 已由 recovery 修复（第 %d 次修复）：%s\nagent 已启动，进入观察期（%s）。", rec.ID, a.N, strings.TrimSpace(a.Report.Summary), m.h.Config.Agent.Probation), nil
	}
	if outcome == Resuming {
		return outcome, fmt.Sprintf("故障 %s 的修复已被管理员中断，正在切换为恢复运行。", rec.ID), nil
	}
	return outcome, fmt.Sprintf("故障 %s 没有修复，bot 仍处于维护状态。\n原因：%s", rec.ID, rec.MaintenanceReason), nil
}

func (m *Manager) Resume(ctx context.Context) (string, error) {
	summary := "管理员在维护状态下恢复运行"
	if m.h.State().Maintenance == nil {
		summary = "管理员中断修复并恢复运行"
	}
	unlock, err := m.h.LockChanges(ctx)
	if err != nil {
		return "", err
	}
	n, err := m.h.Repo.NextResume(ctx)
	var tag, commit string
	if err == nil {
		tag = snapshot.ResumeTag(n)
		commit, err = m.h.Repo.Commit(ctx, tag, snapshot.Message{Summary: summary})
	}
	unlock()
	if err != nil {
		return "", err
	}
	how := "管理员执行 resume"
	if err := m.resolveAndExit(ctx, ResolvedByResume, tag, &how, func(s *state.State) {
		s.RunningSnapshot, s.PendingApply, s.LastGoodPending, s.ProbationUntil = commit, nil, true, nil
	}); err != nil {
		return "", err
	}
	if err := m.h.StartAgent(ctx, true); err != nil {
		var f *Failure
		if errors.As(err, &f) {
			return fmt.Sprintf("已提交快照 %s，但 agent 启动失败：%s\n将建立新的故障，由 recovery 修复。", tag, f.Brief()), err
		}
		return "", err
	}
	return fmt.Sprintf("已提交快照 %s，agent 已启动，进入观察期（%s）。", tag, m.h.Config.Agent.Probation), nil
}

func (m *Manager) ResolveAndExitMaintenance(ctx context.Context, kind, detail string, exitHow *string) error {
	return m.resolveAndExit(ctx, kind, detail, exitHow, nil)
}

func (m *Manager) resolveAndExit(ctx context.Context, kind, detail string, exitHow *string, extra func(*state.State)) error {
	st := m.h.State()
	if st.OpenIncident != nil {
		if _, err := m.updateRecord(st.OpenIncident.ID, func(rec *Record) {
			rec.Status, rec.Resolution = StatusProbation, &Resolution{Kind: kind, Detail: detail}
		}); err != nil {
			return err
		}
	}
	var maint *state.Maintenance
	if exitHow != nil && st.Maintenance != nil {
		cp := *st.Maintenance
		maint = &cp
	}
	if st.OpenIncident != nil || maint != nil || extra != nil {
		if err := m.h.Update(func(s *state.State) {
			if extra != nil {
				extra(s)
			}
			if s.OpenIncident != nil {
				s.OpenIncident.State = state.IncidentProbation
			}
			if maint != nil {
				s.Maintenance = nil
			}
		}); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if maint != nil {
		m.runHooks(context.WithoutCancel(ctx), EventMaintenanceExit, m.h.Config.Maintenance.OnExit, maint.IncidentID, maint.Reason, *exitHow)
	}
	return nil
}

func (m *Manager) ProbationEnded() (*state.IncidentNotice, error) {
	st := m.h.State()
	if st.OpenIncident == nil || st.OpenIncident.State != state.IncidentProbation {
		return nil, nil
	}
	now := time.Now()
	rec, err := m.updateRecord(st.OpenIncident.ID, func(r *Record) { r.Status, r.ClosedAt = StatusClosed, &now })
	if err != nil {
		return nil, err
	}
	if err := m.h.Update(func(s *state.State) { s.OpenIncident = nil }); err != nil {
		return nil, err
	}
	m.h.Logger.Info("incident closed", "incident", rec.ID, "resolution", resolutionText(rec.Resolution))
	m.h.Notify(fmt.Sprintf("故障 %s（%s）已关闭：%s，之后的版本度过了观察期。报告：%s", rec.ID, rec.Trigger, resolutionText(rec.Resolution), m.h.Paths.IncidentDir(rec.ID)+"/report.md"))
	if rec.Resolution == nil || rec.Resolution.Kind != ResolvedByRecovery {
		return nil, nil
	}
	a := rec.attempt(rec.Resolution.Attempt)
	if a == nil {
		return nil, fmt.Errorf("故障 %s 的记录中没有第 %d 次修复", rec.ID, rec.Resolution.Attempt)
	}
	return &state.IncidentNotice{
		ID: rec.ID, Trigger: rec.Trigger, Summary: a.Report.Summary,
		ChangedFiles: append([]string{}, a.Report.ChangedFiles...), Lesson: a.Report.Lesson, Origin: rec.Origin,
	}, nil
}

func (m *Manager) EnterMaintenance(ctx context.Context, reason string, incidentID *string) error {
	h := m.h
	var open *state.OpenIncident
	if st := h.State(); incidentID == nil && st.OpenIncident != nil {
		open = st.OpenIncident
		if _, err := m.updateRecord(open.ID, func(rec *Record) {
			rec.Status, rec.MaintenanceReason, rec.Resolution = StatusMaintenance, reason, nil
		}); err != nil {
			return err
		}
	}
	if err := h.Update(func(s *state.State) {
		s.Maintenance = &state.Maintenance{Reason: reason, IncidentID: incidentID, Since: time.Now()}
		if s.OpenIncident != nil {
			s.OpenIncident.State = state.IncidentMaintenance
		}
		s.ProbationUntil = nil
	}); err != nil {
		return err
	}
	h.SetWire(wire.Maintenance, reason)
	var line string
	switch {
	case incidentID != nil:
		trigger := ""
		if st := h.State(); st.OpenIncident != nil {
			trigger = st.OpenIncident.Trigger
		}
		line = fmt.Sprintf("故障：%s（%s）", *incidentID, trigger)
	case open != nil:
		line = fmt.Sprintf("未关闭的故障：%s（%s），执行 repair 时继续修复这个故障", open.ID, open.Trigger)
	default:
		line = "故障：无"
	}
	text := fmt.Sprintf("bearbot 进入维护状态，暂时不会回复消息。\n%s\n原因：%s\n可用的命令：/bb repair [说明]（带着说明重新运行 recovery）、/bb rollback [快照]（回滚，默认回到最近一次应用之前的状态）、/bb resume（不做改动，恢复运行）；在命令行中为 bearbotd repair、bearbotd rollback、bearbotd resume。", line, reason)
	m.runHooks(ctx, EventMaintenanceEnter, h.Config.Maintenance.OnEnter, incidentID, reason, text)
	h.Notify(text)
	return nil
}

func (m *Manager) runHooks(ctx context.Context, event string, cmds []string, incidentID *string, reason, report string) {
	ev := HookEvent{Event: event, Reason: reason, Report: report}
	if incidentID != nil {
		ev.IncidentID = *incidentID
	}
	if event == EventMaintenanceEnter {
		m.h.Logger.Warn("maintenance state entered", "reason", reason, "incident", ev.IncidentID)
	} else {
		m.h.Logger.Info("maintenance state left", "how", report)
	}
	RunHooks(ctx, m.h.Paths, cmds, m.h.Config.Maintenance.HookTimeout, ev, m.h.Logger)
}
