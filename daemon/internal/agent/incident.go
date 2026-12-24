package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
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

func (s *Supervisor) submitRecoveryReport(r wire.RecoveryReport) error {
	s.incMu.Lock()
	defer s.incMu.Unlock()
	if s.reportBox == nil {
		return errors.New("当前没有等待中的修复报告")
	}
	select {
	case s.reportBox <- r:
		return nil
	default:
		return errors.New("这一轮已经收到修复报告")
	}
}

func (s *Supervisor) openReportBox() chan wire.RecoveryReport {
	s.incMu.Lock()
	defer s.incMu.Unlock()
	s.reportBox = make(chan wire.RecoveryReport, 1)
	return s.reportBox
}

func (s *Supervisor) takeReportBox() (wire.RecoveryReport, bool) {
	s.incMu.Lock()
	box := s.reportBox
	s.reportBox = nil
	s.incMu.Unlock()
	if box != nil {
		select {
		case r := <-box:
			return r, true
		default:
		}
	}
	return wire.RecoveryReport{}, false
}

func (s *Supervisor) RecoveryLog(id string) *proc.LogWriter {
	s.incMu.Lock()
	defer s.incMu.Unlock()
	return s.recoveryLogs[id]
}

func (s *Supervisor) openRecoveryLog(id string) *proc.LogWriter {
	w := proc.NewLogWriter(s.paths.RecoveryLog(id), 500)
	s.incMu.Lock()
	s.recoveryLogs[id] = w
	s.incMu.Unlock()
	return w
}

func (s *Supervisor) closeRecoveryLog(id string) {
	s.incMu.Lock()
	w := s.recoveryLogs[id]
	delete(s.recoveryLogs, id)
	s.incMu.Unlock()
	if w != nil {
		if err := w.Close(); err != nil {
			s.log.Error("close recovery log", "incident", id, "err", err)
		}
	}
}

func (s *Supervisor) updateIncidentRecord(id string, fn func(*IncidentRecord)) (*IncidentRecord, error) {
	rec, err := LoadIncident(s.paths, id)
	if err != nil {
		return nil, err
	}
	fn(rec)
	if err := rec.Save(s.paths); err != nil {
		return nil, err
	}
	return rec, nil
}

func newIncidentID(p layout.Paths) (string, error) {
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

func (s *Supervisor) createIncident(ctx context.Context, trigger, detail string, exit *proc.ExitStatus, stderr []string, initialRepair *Repair, clearMaintenance bool) (*IncidentRecord, error) {
	s.setWire(wire.Incident, trigger)
	if err := s.change.lock(ctx); err != nil {
		return nil, err
	}
	defer s.change.unlock()
	ctx = context.WithoutCancel(ctx)
	id, err := newIncidentID(s.paths)
	if err != nil {
		return nil, err
	}
	s.setWire(wire.Incident, id+"："+trigger)
	if old := s.stateCopy().OpenIncident; old != nil {
		now := time.Now()
		if _, err := s.updateIncidentRecord(old.ID, func(prev *IncidentRecord) {
			prev.Status, prev.ClosedAt = StatusClosed, &now
			prev.Resolution = &Resolution{Kind: ResolvedBySuperseded, Detail: "又出现了新的故障 " + id}
		}); err != nil {
			return nil, err
		}
		s.log.Info("incident superseded", "incident", old.ID, "by", id)
	}
	rpcTail, err := proc.TailFile(s.paths.AgentRPCEventsLog, 50)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", s.paths.AgentRPCEventsLog, err)
	}
	applied, err := lastApply(ctx, s.repo)
	if err != nil {
		return nil, err
	}
	before := snapshot.IncidentBeforeTag(id)
	if _, err := s.repo.Commit(ctx, before, snapshot.Message{Summary: fmt.Sprintf("故障 %s：%s", id, trigger)}); err != nil {
		return nil, err
	}
	var origin state.Origin
	if applied != nil {
		if same, err := s.repo.SameTree(ctx, applied.Snapshot, before); err != nil {
			return nil, err
		} else if same {
			origin = applied.Origin
		}
	}
	base := snapshot.InitTag
	var lastGoodName *string
	if commit, ok, err := s.repo.LastGood(ctx); err != nil {
		return nil, err
	} else if ok {
		name, err := s.repo.NameOf(ctx, commit)
		if err != nil {
			return nil, err
		}
		lastGoodName, base = &name, commit
	}
	diff, err := s.repo.DiffStatPaths(ctx, base, before, nil)
	if err != nil {
		return nil, err
	}
	var repairs []Repair
	if initialRepair != nil {
		repairs = []Repair{*initialRepair}
	}
	rec := &IncidentRecord{
		ID: id, CreatedAt: time.Now(), Trigger: trigger, Detail: detail, Exit: exit,
		StderrTail: append([]string{}, tailSlice(stderr, 200)...), RPCEvents: rpcTail,
		LastApply: applied, Origin: origin, LastGood: lastGoodName, DiffStat: diff,
		Before: before, Status: StatusRepairing, Repairs: repairs,
	}
	if err := rec.Save(s.paths); err != nil {
		return nil, err
	}
	if err := s.update(func(x *state.State) {
		x.OpenIncident = &state.OpenIncident{ID: id, Trigger: trigger, State: state.IncidentRepairing, LastApply: applied}
		x.Crashes, x.ProbationUntil, x.PendingApply, x.Deliver.Applied = nil, nil, nil, nil
		if clearMaintenance {
			x.Maintenance = nil
		}
	}); err != nil {
		return nil, err
	}
	s.log.Info("incident opened", "incident", id, "trigger", trigger, "detail", detail)
	return rec, nil
}

func (s *Supervisor) openIncident(ctx context.Context, f *Failure) (step, error) {
	rec, err := s.createIncident(ctx, f.Trigger, f.Detail, f.Exit, f.Stderr, nil, false)
	if err != nil {
		return nil, err
	}
	s.notify(fmt.Sprintf("bearbot 出现故障 %s（%s）：%s\n正在由 recovery 修复，修复期间触发消息会收到维护提示。", rec.ID, rec.Trigger, f.Brief()))
	return s.repair(ctx, rec, "", "")
}

func (s *Supervisor) continueIncident(ctx context.Context) (step, error) {
	st := s.stateCopy()
	if st.OpenIncident == nil {
		return nil, errors.New("没有未关闭的故障")
	}
	rec, err := LoadIncident(s.paths, st.OpenIncident.ID)
	if err != nil {
		return nil, err
	}
	note, reason := "", ""
	if n := len(rec.Repairs); n > 0 {
		note, reason = rec.Repairs[n-1].Note, rec.Repairs[n-1].MaintenanceReason
	}
	s.notify(fmt.Sprintf("bearbotd 重新启动时故障 %s（%s）还在修复中，重新运行 recovery。", rec.ID, rec.Trigger))
	return s.repair(ctx, rec, note, reason)
}

func (s *Supervisor) repairFromMaintenance(ctx context.Context, note string) (step, string, error) {
	st := s.stateCopy()
	if st.Maintenance == nil {
		return nil, "", errors.New("不在维护状态")
	}
	maint := *st.Maintenance
	var rec *IncidentRecord
	var err error
	if st.OpenIncident != nil {
		if rec, err = LoadIncident(s.paths, st.OpenIncident.ID); err == nil {
			err = s.prepareRepair(rec, note, maint.Reason, true)
		}
	} else {
		entry := Repair{StartedAt: time.Now(), Note: note}
		rec, err = s.createIncident(ctx, TriggerAdmin, "管理员在维护状态下执行 repair，维护原因："+maint.Reason, nil, nil, &entry, true)
	}
	if err != nil || ctx.Err() != nil {
		return nil, "", errors.Join(err, ctx.Err())
	}
	s.runHooks(context.WithoutCancel(ctx), EventMaintenanceExit, s.cfg.Maintenance.OnExit, maint.IncidentID, maint.Reason, "管理员执行 repair")
	next, err := s.runRepair(ctx, rec)
	if err != nil {
		return nil, "", err
	}
	return s.repairReply(rec.ID, next)
}

func (s *Supervisor) forceRepairIncident(ctx context.Context, note string, stderr []string) (step, string, error) {
	rec, err := s.createIncident(ctx, TriggerAdmin, "管理员执行 repair --force，停止了运行中的 agent 进程", nil, stderr, nil, false)
	if err != nil {
		return nil, "", err
	}
	s.notify(fmt.Sprintf("管理员要求修复：已停止 agent 进程，建立故障 %s，正在由 recovery 修复，修复期间触发消息会收到维护提示。", rec.ID))
	next, err := s.repair(ctx, rec, note, "")
	if err != nil {
		return nil, "", err
	}
	return s.repairReply(rec.ID, next)
}

func (s *Supervisor) repairReply(id string, next step) (step, string, error) {
	rec, err := LoadIncident(s.paths, id)
	if err != nil {
		return nil, "", err
	}
	switch next.(type) {
	case monitorStep:
		a := rec.attempt(rec.Resolution.Attempt)
		return next, fmt.Sprintf("故障 %s 已由 recovery 修复（第 %d 次修复）：%s\nagent 已启动，进入观察期（%s）。", rec.ID, a.N, strings.TrimSpace(a.Report.Summary), s.cfg.Agent.Probation), nil
	case resumeStep:
		return next, fmt.Sprintf("故障 %s 的修复已被管理员中断，正在切换为恢复运行。", rec.ID), nil
	default:
		return next, fmt.Sprintf("故障 %s 没有修复，bot 仍处于维护状态。\n原因：%s", rec.ID, rec.MaintenanceReason), nil
	}
}

func (s *Supervisor) resumeIncident(ctx context.Context) (string, error) {
	summary := "管理员在维护状态下恢复运行"
	if s.stateCopy().Maintenance == nil {
		summary = "管理员中断修复并恢复运行"
	}
	if err := s.change.lock(ctx); err != nil {
		return "", err
	}
	n, err := s.repo.NextResume(ctx)
	var tag, commit string
	if err == nil {
		tag = snapshot.ResumeTag(n)
		commit, err = s.repo.Commit(ctx, tag, snapshot.Message{Summary: summary})
	}
	s.change.unlock()
	if err != nil {
		return "", err
	}
	how := "管理员执行 resume"
	if err := s.resolveAndExitMaintenance(ctx, ResolvedByResume, tag, &how, func(x *state.State) {
		x.RunningSnapshot, x.PendingApply, x.LastGoodPending, x.ProbationUntil = commit, nil, true, nil
	}); err != nil {
		return "", err
	}
	if err := s.startAgent(ctx, true, nil); err != nil {
		var f *Failure
		if errors.As(err, &f) {
			return fmt.Sprintf("已提交快照 %s，但 agent 启动失败：%s\n将建立新的故障，由 recovery 修复。", tag, f.Brief()), err
		}
		return "", err
	}
	return fmt.Sprintf("已提交快照 %s，agent 已启动，进入观察期（%s）。", tag, s.cfg.Agent.Probation), nil
}

func (s *Supervisor) resolveAndExitMaintenance(ctx context.Context, kind, detail string, exitHow *string, extra func(*state.State)) error {
	st := s.stateCopy()
	if st.OpenIncident != nil {
		if _, err := s.updateIncidentRecord(st.OpenIncident.ID, func(rec *IncidentRecord) {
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
		if err := s.update(func(x *state.State) {
			if extra != nil {
				extra(x)
			}
			if x.OpenIncident != nil {
				x.OpenIncident.State = state.IncidentProbation
			}
			if maint != nil {
				x.Maintenance = nil
			}
		}); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if maint != nil {
		s.runHooks(context.WithoutCancel(ctx), EventMaintenanceExit, s.cfg.Maintenance.OnExit, maint.IncidentID, maint.Reason, *exitHow)
	}
	return nil
}

func (s *Supervisor) probationEndedIncident() (*state.IncidentNotice, error) {
	st := s.stateCopy()
	if st.OpenIncident == nil || st.OpenIncident.State != state.IncidentProbation {
		return nil, nil
	}
	now := time.Now()
	rec, err := s.updateIncidentRecord(st.OpenIncident.ID, func(r *IncidentRecord) { r.Status, r.ClosedAt = StatusClosed, &now })
	if err != nil {
		return nil, err
	}
	if err := s.update(func(x *state.State) { x.OpenIncident = nil }); err != nil {
		return nil, err
	}
	s.log.Info("incident closed", "incident", rec.ID, "resolution", resolutionText(rec.Resolution))
	s.notify(fmt.Sprintf("故障 %s（%s）已关闭：%s，之后的版本度过了观察期。报告：%s", rec.ID, rec.Trigger, resolutionText(rec.Resolution), s.paths.IncidentDir(rec.ID)+"/report.md"))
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

func (s *Supervisor) enterMaintenance(ctx context.Context, reason string, incidentID *string) error {
	var open *state.OpenIncident
	if st := s.stateCopy(); incidentID == nil && st.OpenIncident != nil {
		open = st.OpenIncident
		if _, err := s.updateIncidentRecord(open.ID, func(rec *IncidentRecord) {
			rec.Status, rec.MaintenanceReason, rec.Resolution = StatusMaintenance, reason, nil
		}); err != nil {
			return err
		}
	}
	if err := s.update(func(x *state.State) {
		x.Maintenance = &state.Maintenance{Reason: reason, IncidentID: incidentID, Since: time.Now()}
		if x.OpenIncident != nil {
			x.OpenIncident.State = state.IncidentMaintenance
		}
		x.ProbationUntil = nil
	}); err != nil {
		return err
	}
	s.setWire(wire.Maintenance, reason)
	var line string
	switch {
	case incidentID != nil:
		trigger := ""
		if st := s.stateCopy(); st.OpenIncident != nil {
			trigger = st.OpenIncident.Trigger
		}
		line = fmt.Sprintf("故障：%s（%s）", *incidentID, trigger)
	case open != nil:
		line = fmt.Sprintf("未关闭的故障：%s（%s），执行 repair 时继续修复这个故障", open.ID, open.Trigger)
	default:
		line = "故障：无"
	}
	text := fmt.Sprintf("bearbot 进入维护状态，暂时不会回复消息。\n%s\n原因：%s\n可用的命令：/bb repair [说明]（带着说明重新运行 recovery）、/bb rollback [快照]（回滚，默认回到最近一次应用之前的状态）、/bb resume（不做改动，恢复运行）；在命令行中为 bearbotd repair、bearbotd rollback、bearbotd resume。", line, reason)
	s.runHooks(ctx, EventMaintenanceEnter, s.cfg.Maintenance.OnEnter, incidentID, reason, text)
	s.notify(text)
	return nil
}

func (s *Supervisor) runHooks(ctx context.Context, event string, cmds []string, incidentID *string, reason, report string) {
	ev := HookEvent{Event: event, Reason: reason, Report: report}
	if incidentID != nil {
		ev.IncidentID = *incidentID
	}
	if event == EventMaintenanceEnter {
		s.log.Warn("maintenance state entered", "reason", reason, "incident", ev.IncidentID)
	} else {
		s.log.Info("maintenance state left", "how", report)
	}
	RunHooks(ctx, s.paths, cmds, s.cfg.Maintenance.HookTimeout, ev, s.log)
}
