package incident

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/recovery"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

const (
	reportReminder     = "这一轮结束了，但 daemon 没有收到修复报告。请调用 recovery_report 提交报告：已经修复并且 recovery_check 通过时 status 为 fixed，无法修复时为 cannot_fix。"
	resumeSteerMessage = "管理员已请求恢复运行并中断本次修复。请立即停止后续修改，整理好当前改动（如有未完成修改请尽快收尾），并尽快结束当前回合。无论你如何退出，daemon 都会切换到恢复运行。"
)

func (m *Manager) repair(ctx context.Context, rec *Record, note, maintenanceReason string) (Outcome, error) {
	if err := m.prepareRepair(rec, note, maintenanceReason, false); err != nil {
		return 0, err
	}
	return m.runRepair(ctx, rec)
}

func (m *Manager) prepareRepair(rec *Record, note, maintenanceReason string, clearMaintenance bool) error {
	rec.Status, rec.Resolution, rec.MaintenanceReason = StatusRepairing, nil, ""
	rec.Repairs = append(rec.Repairs, Repair{StartedAt: time.Now(), Note: note, MaintenanceReason: maintenanceReason})
	if err := rec.Save(m.h.Paths); err != nil {
		return err
	}
	return m.h.Update(func(s *state.State) {
		s.OpenIncident.State, s.OpenIncident.Attempts = state.IncidentRepairing, 0
		if clearMaintenance {
			s.Maintenance = nil
		}
	})
}

func (m *Manager) startRepairSession(ctx context.Context, rec *Record) *repairSession {
	sess := &repairSession{
		ctx:           ctx,
		incidentID:    rec.ID,
		rec:           rec,
		interruptible: true,
	}
	m.mu.Lock()
	m.active = sess
	m.mu.Unlock()
	return sess
}

func (m *Manager) endRepairSession(sess *repairSession) {
	m.mu.Lock()
	if m.active == sess {
		m.active = nil
	}
	m.mu.Unlock()
}

func (m *Manager) isResuming(sess *repairSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return sess.resuming
}

func (m *Manager) closeInterruptible(sess *repairSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sess.resuming {
		return false
	}
	sess.interruptible = false
	return true
}

func (m *Manager) reopenInterruptible(sess *repairSession) {
	m.mu.Lock()
	sess.interruptible = true
	m.mu.Unlock()
}

func (m *Manager) beginWork(ctx context.Context, sess *repairSession) (context.Context, context.CancelFunc, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sess.resuming {
		return nil, nil, false
	}
	workCtx, cancel := context.WithCancel(ctx)
	sess.workCancel = cancel
	return workCtx, cancel, true
}

func (m *Manager) endWork(sess *repairSession) {
	m.mu.Lock()
	sess.workCancel = nil
	m.mu.Unlock()
}

func (m *Manager) setActiveProcess(sess *repairSession, rp *recovery.Process) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sess.resuming {
		return false
	}
	sess.rp = rp
	return true
}

func (m *Manager) clearActiveProcess(sess *repairSession) {
	m.mu.Lock()
	sess.rp = nil
	m.mu.Unlock()
}

func (m *Manager) RequestResume() (bool, error) {
	m.mu.Lock()
	sess := m.active
	if sess == nil || !sess.interruptible {
		m.mu.Unlock()
		return false, nil
	}
	if sess.resuming {
		m.mu.Unlock()
		return true, nil
	}
	sess.resuming = true
	incidentID := sess.incidentID
	rp := sess.rp
	cancelWork := sess.workCancel
	sessCtx := sess.ctx
	m.mu.Unlock()

	sess.recMu.Lock()
	sess.rec.Status = StatusResuming
	saveErr := sess.rec.Save(m.h.Paths)
	sess.recMu.Unlock()
	if saveErr != nil {
		return false, saveErr
	}
	if err := m.h.Update(func(s *state.State) {
		if s.OpenIncident != nil && s.OpenIncident.ID == incidentID {
			s.OpenIncident.State = state.IncidentResuming
		}
	}); err != nil {
		return false, err
	}
	m.h.SetWire(wire.Resuming, "故障 "+incidentID+"：管理员要求恢复运行，正在中断修复")

	if cancelWork != nil {
		cancelWork()
	}
	if rp != nil {
		go m.steerForResume(sessCtx, incidentID, rp)
	}
	return true, nil
}

func (m *Manager) steerForResume(ctx context.Context, incidentID string, rp *recovery.Process) {
	if err := rp.Steer(ctx, resumeSteerMessage); err != nil {
		if rp.Exited() || errors.Is(err, pirpc.ErrClosed) || errors.Is(err, pirpc.ErrStreamEnded) {
			return
		}
		m.h.Logger.Warn("steer recovery for resume failed, aborting recovery turn", "incident", incidentID, "err", err)
		if abortErr := rp.Abort(ctx); abortErr != nil && !rp.Exited() {
			m.h.Logger.Warn("abort recovery after failed steer failed, closing recovery process", "incident", incidentID, "err", abortErr)
			_ = rp.Close()
		}
	}
}

func (m *Manager) recordResuming(sess *repairSession) error {
	sess.recMu.Lock()
	defer sess.recMu.Unlock()
	sess.rec.Status = StatusResuming
	if len(sess.rec.Repairs) > 0 {
		sess.rec.Repairs[len(sess.rec.Repairs)-1].Result = "管理员中断修复并切换为恢复运行"
	}
	return sess.rec.Save(m.h.Paths)
}

func (m *Manager) runRepair(ctx context.Context, rec *Record) (outcome Outcome, err error) {
	h := m.h
	sess := m.startRepairSession(ctx, rec)
	defer m.endRepairSession(sess)
	h.SetWire(wire.Repairing, "故障 "+rec.ID)
	m.openLog(rec.ID)
	defer m.closeLog(rec.ID)
	// Recovery profile with credentials exists only while a recovery process runs (DESIGN 15).
	defer func() { err = errors.Join(err, recovery.RemoveProfile(h.Paths)) }()

	var rp *recovery.Process
	stop := func() error {
		m.clearActiveProcess(sess)
		if rp == nil {
			return nil
		}
		p := rp
		rp = nil
		return m.stopRecovery(p)
	}
	finishResuming := func() (Outcome, error) {
		stopErr := stop()
		if ctx.Err() != nil {
			return 0, errors.Join(ctx.Err(), stopErr)
		}
		if rerr := m.recordResuming(sess); rerr != nil {
			return 0, errors.Join(rerr, stopErr)
		}
		if stopErr != nil {
			h.Logger.Warn("stop recovery while switching to resume failed", "incident", rec.ID, "err", stopErr)
		}
		return Resuming, nil
	}
	startRecovery := func(checkCreds bool) (*recovery.Process, bool, error) {
		workCtx, cancel, ok := m.beginWork(ctx, sess)
		if !ok {
			return nil, true, nil
		}
		p, startErr := m.prepareAndStartRecovery(workCtx, rec.ID, checkCreds)
		cancel()
		m.endWork(sess)
		if startErr != nil {
			if m.isResuming(sess) && ctx.Err() == nil {
				return nil, true, nil
			}
			return nil, false, startErr
		}
		if !m.setActiveProcess(sess, p) {
			_ = m.stopRecovery(p)
			return nil, true, nil
		}
		return p, false, nil
	}

	var resumed bool
	rp, resumed, err = startRecovery(true)
	if resumed {
		return finishResuming()
	}
	if err != nil {
		return m.recoveryLost(ctx, sess, rec, err)
	}
	note, maintenanceReason := "", ""
	sess.recMu.Lock()
	if n := len(rec.Repairs); n > 0 {
		note, maintenanceReason = rec.Repairs[n-1].Note, rec.Repairs[n-1].MaintenanceReason
	}
	sess.recMu.Unlock()
	prompt := m.initialPrompt(rec, note, maintenanceReason)
	attempts := 0
	for {
		report, maintReason, resumed, err := m.waitReport(ctx, sess, rp, prompt)
		if resumed {
			return finishResuming()
		}
		if err != nil || maintReason != "" {
			stopErr := stop()
			if ctx.Err() != nil {
				return 0, errors.Join(ctx.Err(), stopErr)
			}
			if m.isResuming(sess) {
				if rerr := m.recordResuming(sess); rerr != nil {
					return 0, errors.Join(rerr, stopErr)
				}
				return Resuming, nil
			}
			if stopErr != nil || err != nil {
				return 0, errors.Join(err, stopErr)
			}
			if !m.closeInterruptible(sess) {
				return finishResuming()
			}
			return m.toMaintenance(ctx, rec, maintReason)
		}
		if report.Status == wire.ReportCannotFix {
			if err := stop(); err != nil {
				if m.isResuming(sess) {
					return finishResuming()
				}
				return 0, err
			}
			if !m.closeInterruptible(sess) {
				return finishResuming()
			}
			return m.toMaintenance(ctx, rec, "recovery 报告无法修复："+strings.TrimSpace(report.Summary))
		}
		if m.isResuming(sess) {
			return finishResuming()
		}

		attempts++
		a, err := m.recordFixed(ctx, sess, rec, *report, attempts)
		if err != nil {
			if m.isResuming(sess) && ctx.Err() == nil {
				return finishResuming()
			}
			return 0, errors.Join(err, stop())
		}
		workCtx, cancel, ok := m.beginWork(ctx, sess)
		if !ok {
			return finishResuming()
		}
		rep, err := h.Check(workCtx)
		cancel()
		m.endWork(sess)
		if m.isResuming(sess) && ctx.Err() == nil {
			return finishResuming()
		}
		if err != nil {
			if stopErr := stop(); stopErr != nil {
				return 0, errors.Join(err, stopErr)
			}
			if ctx.Err() != nil {
				return 0, err
			}
			if !m.closeInterruptible(sess) {
				return finishResuming()
			}
			return m.toMaintenance(ctx, rec, "检查失败："+err.Error())
		}
		a.Check = &CheckSummary{ID: rep.ID, Passed: rep.Passed, ReportPath: rep.ReportPath, Problems: checkProblems(rep)}
		if err := m.saveAttemptLocked(sess, rec, *a); err != nil {
			return 0, errors.Join(err, stop())
		}
		if !rep.Passed {
			if m.isResuming(sess) {
				return finishResuming()
			}
			if attempts < h.Config.Recovery.Attempts {
				select {
				case <-rp.Done():
					h.Logger.Warn("recovery process exited after its report; starting a new one", "incident", rec.ID, "exit", rp.Exit().String())
					if err := stop(); err != nil {
						return m.recoveryLost(ctx, sess, rec, err)
					}
					if rp, resumed, err = startRecovery(false); resumed {
						return finishResuming()
					} else if err != nil {
						return m.recoveryLost(ctx, sess, rec, err)
					}
				default:
				}
				prompt = retryPrompt(*a, fmt.Sprintf("没有通过 daemon 的检查（%s，完整报告 %s）：\n%s", rep.ID, rep.ReportPath, checkProblems(rep)), h.Config.Recovery.Attempts-attempts)
				continue
			}
			if err := stop(); err != nil {
				if m.isResuming(sess) {
					return finishResuming()
				}
				return 0, err
			}
			if !m.closeInterruptible(sess) {
				return finishResuming()
			}
			return m.toMaintenance(ctx, rec, fmt.Sprintf("第 %d 次修复没有通过检查，修复次数（%d 次）已经用完：\n%s", a.N, h.Config.Recovery.Attempts, a.Check.Problems))
		}

		// Recovery and the agent never run together.
		if err := stop(); err != nil {
			if m.isResuming(sess) {
				return finishResuming()
			}
			return 0, err
		}
		if !m.closeInterruptible(sess) {
			return finishResuming()
		}
		sess.recMu.Lock()
		rec.Status, rec.Resolution = StatusProbation, &Resolution{Kind: ResolvedByRecovery, Attempt: a.N}
		saveErr := rec.Save(h.Paths)
		sess.recMu.Unlock()
		if saveErr != nil {
			return 0, saveErr
		}
		if err := h.Update(func(s *state.State) {
			s.RunningSnapshot, s.PendingApply, s.LastGoodPending, s.ProbationUntil = a.Commit, nil, true, nil
			s.OpenIncident.State = state.IncidentProbation
		}); err != nil {
			return 0, err
		}
		startErr := h.StartAgent(ctx, true)
		if startErr == nil {
			a.Start = &StartSummary{OK: true}
			sess.recMu.Lock()
			rec.Repairs[len(rec.Repairs)-1].Result = fmt.Sprintf("第 %d 次修复通过检查，agent 已启动，进入观察期", a.N)
			saveErr = m.saveAttempt(rec, *a)
			sess.recMu.Unlock()
			if saveErr != nil {
				return 0, saveErr
			}
			h.Notify(fmt.Sprintf("故障 %s 已由 recovery 修复（第 %d 次修复）：%s\nagent 已启动，进入观察期（%s），观察期结束后关闭故障。", rec.ID, a.N, strings.TrimSpace(a.Report.Summary), h.Config.Agent.Probation))
			return Running, nil
		}
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		var f *Failure
		if !errors.As(startErr, &f) {
			return m.toMaintenance(ctx, rec, "启动 agent 失败："+startErr.Error())
		}
		a.Start = &StartSummary{OK: false, Error: f.Text()}
		sess.recMu.Lock()
		rec.Status, rec.Resolution = StatusRepairing, nil
		saveErr = m.saveAttempt(rec, *a)
		sess.recMu.Unlock()
		if saveErr != nil {
			return 0, saveErr
		}
		if err := h.Update(func(s *state.State) { s.OpenIncident.State = state.IncidentRepairing }); err != nil {
			return 0, err
		}
		if attempts >= h.Config.Recovery.Attempts {
			return m.toMaintenance(ctx, rec, fmt.Sprintf("第 %d 次修复通过了检查，但 agent 启动失败，修复次数（%d 次）已经用完：%s", a.N, h.Config.Recovery.Attempts, f.Detail))
		}
		m.reopenInterruptible(sess)
		h.SetWire(wire.Repairing, "故障 "+rec.ID)
		if rp, resumed, err = startRecovery(false); resumed {
			return finishResuming()
		} else if err != nil {
			return m.recoveryLost(ctx, sess, rec, err)
		}
		prompt = retryPrompt(*a, "通过了检查，但 agent 进程启动失败：\n"+f.Text(), h.Config.Recovery.Attempts-attempts)
	}
}

func (m *Manager) recoveryLost(ctx context.Context, sess *repairSession, rec *Record, err error) (Outcome, error) {
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	if !m.closeInterruptible(sess) {
		if rerr := m.recordResuming(sess); rerr != nil {
			return 0, rerr
		}
		return Resuming, nil
	}
	return m.toMaintenance(ctx, rec, "recovery 无法运行："+err.Error())
}

func (m *Manager) prepareAndStartRecovery(ctx context.Context, id string, checkCreds bool) (*recovery.Process, error) {
	h := m.h
	if err := recovery.PrepareProfile(h.Paths, h.Users); err != nil {
		return nil, fmt.Errorf("准备 recovery profile 失败：%w", err)
	}
	if checkCreds {
		if err := recovery.CheckCredentials(ctx, h.Paths, h.Users, h.Config, h.Node, id); err != nil {
			return nil, err
		}
	}
	rp, err := recovery.Start(ctx, recovery.Options{
		Paths: h.Paths, Users: h.Users, Config: h.Config, Node: h.Node,
		IncidentID: id, Log: m.RecoveryLog(id), Logger: h.Logger,
		OnEvent: func(ev pirpc.Event) {
			if h.OnRecoveryEvent != nil {
				h.OnRecoveryEvent(id, ev)
			}
		},
	})
	if err != nil {
		return nil, err
	}
	if h.OnRecoveryEvent != nil {
		h.OnRecoveryEvent(id, pirpc.Event{Type: "recovery_start", At: time.Now()})
	}
	h.Logger.Info("recovery process started", "incident", id, "pid", rp.PID())
	return rp, nil
}

func (m *Manager) stopRecovery(rp *recovery.Process) error {
	id := rp.IncidentID()
	err := rp.Close()
	if m.h.OnRecoveryEvent != nil {
		m.h.OnRecoveryEvent(id, pirpc.Event{Type: "recovery_stop", At: time.Now()})
	}
	if err != nil {
		return fmt.Errorf("停止 recovery 进程失败：%w", err)
	}
	return recovery.RemoveProfile(m.h.Paths)
}

func (m *Manager) recordFixed(ctx context.Context, sess *repairSession, rec *Record, report wire.RecoveryReport, attempts int) (*Attempt, error) {
	unlock, err := m.h.LockChanges(ctx)
	if err != nil {
		return nil, err
	}
	n, err := m.h.Repo.NextAttempt(ctx, rec.ID)
	var tag, commit string
	if err == nil {
		tag = snapshot.IncidentAttemptTag(rec.ID, n)
		commit, err = m.h.Repo.Commit(ctx, tag, snapshot.Message{Summary: fmt.Sprintf("故障 %s 第 %d 次修复：%s", rec.ID, n, firstLine(report.Summary))})
	}
	unlock()
	if err != nil {
		return nil, err
	}
	a := &Attempt{N: n, Snapshot: tag, Commit: commit, ReportedAt: time.Now(), Report: report}
	if err := m.saveAttemptLocked(sess, rec, *a); err != nil {
		return nil, err
	}
	if err := m.h.Update(func(s *state.State) { s.OpenIncident.Attempts = attempts }); err != nil {
		return nil, err
	}
	m.h.Logger.Info("recovery reported a fix", "incident", rec.ID, "attempt", n, "snapshot", tag)
	return a, nil
}

func (m *Manager) saveAttemptLocked(sess *repairSession, rec *Record, a Attempt) error {
	sess.recMu.Lock()
	defer sess.recMu.Unlock()
	return m.saveAttempt(rec, a)
}

func (m *Manager) saveAttempt(rec *Record, a Attempt) error {
	rec.setAttempt(a)
	if err := rec.SaveAttempt(m.h.Paths, a); err != nil {
		return err
	}
	return rec.Save(m.h.Paths)
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if r := []rune(s); len(r) > 200 {
		return string(r[:200]) + "…"
	}
	return s
}

func (m *Manager) toMaintenance(ctx context.Context, rec *Record, reason string) (Outcome, error) {
	rec.Status, rec.MaintenanceReason = StatusMaintenance, reason
	if len(rec.Repairs) > 0 {
		rec.Repairs[len(rec.Repairs)-1].Result = "进入维护状态：" + reason
	}
	if err := rec.Save(m.h.Paths); err != nil {
		return 0, err
	}
	id := rec.ID
	return InMaintenance, m.EnterMaintenance(ctx, reason, &id)
}

func (m *Manager) waitReport(ctx context.Context, sess *repairSession, rp *recovery.Process, prompt string) (*wire.RecoveryReport, string, bool, error) {
	timeout := m.h.Config.Recovery.Timeout
	reminded := false
	for {
		if m.isResuming(sess) {
			return nil, "", true, nil
		}
		for len(rp.Turns()) > 0 {
			select {
			case <-rp.Turns():
			default:
			}
		}
		box := m.openBox()
		if err := rp.Prompt(ctx, prompt); err != nil {
			m.takeBox()
			if ctx.Err() != nil {
				return nil, "", false, ctx.Err()
			}
			if m.isResuming(sess) {
				return nil, "", true, nil
			}
			return nil, fmt.Sprintf("recovery 无法运行：向 recovery 发送提示失败：%v", err), false, nil
		}
		timer := time.NewTimer(timeout)
		select {
		case rep := <-box:
			m.takeBox()
			select {
			case <-rp.Turns():
			case <-rp.Done():
			case <-timer.C:
				if err := rp.Abort(ctx); err != nil && !m.isResuming(sess) {
					return nil, fmt.Sprintf("recovery 无法运行：recovery 提交报告之后回合一直没有结束，中止它的回合失败：%v", err), false, nil
				}
			case <-ctx.Done():
				timer.Stop()
				return nil, "", false, ctx.Err()
			}
			timer.Stop()
			if m.isResuming(sess) {
				return nil, "", true, nil
			}
			return &rep, "", false, nil
		case end := <-rp.Turns():
			timer.Stop()
			if m.isResuming(sess) {
				m.takeBox()
				return nil, "", true, nil
			}
			if rep, ok := m.takeBox(); ok {
				return &rep, "", false, nil
			}
			if end.Failed() {
				return nil, "recovery 无法运行：recovery 的回合以错误结束：" + end.ErrorMessage, false, nil
			}
			if reminded {
				return nil, "提醒之后 recovery 仍然没有提交修复报告，按无法修复处理", false, nil
			}
			reminded, prompt = true, reportReminder
		case <-rp.Done():
			timer.Stop()
			if m.isResuming(sess) {
				m.takeBox()
				return nil, "", true, nil
			}
			if rep, ok := m.takeBox(); ok {
				return &rep, "", false, nil
			}
			reason := fmt.Sprintf("recovery 无法运行：recovery 进程退出（%s）", rp.Exit())
			if tail := strings.Join(rp.StderrTail(30), "\n"); tail != "" {
				reason += "，stderr 最后的内容：\n" + tail
			}
			return nil, reason, false, nil
		case <-timer.C:
			if m.isResuming(sess) {
				m.takeBox()
				_ = rp.Abort(ctx)
				return nil, "", true, nil
			}
			if rep, ok := m.takeBox(); ok {
				return &rep, "", false, nil
			}
			if err := rp.Abort(ctx); err != nil {
				return nil, fmt.Sprintf("recovery 无法运行：recovery 超过 %s 没有提交报告，中止它的回合也失败了：%v", timeout, err), false, nil
			}
			return nil, fmt.Sprintf("recovery 在 %s 内没有提交修复报告", timeout), false, nil
		case <-ctx.Done():
			timer.Stop()
			m.takeBox()
			return nil, "", false, ctx.Err()
		}
	}
}

func (m *Manager) initialPrompt(rec *Record, note, maintenanceReason string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "故障 %s\n触发：%s\n详情：%s\n退出码 / 信号：%s\nstderr 最后 200 行：\n%s\nrpc 事件最后 50 条：\n%s\n最近一次应用：%s\n相对 last-good 的改动：\n%s\n此前的修复尝试：",
		rec.ID, rec.Trigger, orNone(rec.Detail), exitText(rec.Exit),
		orNone(strings.Join(rec.StderrTail, "\n")), orNone(strings.Join(rec.RPCEvents, "\n")),
		lastApplyText(rec.LastApply), orNone(rec.DiffStat))
	if len(rec.Attempts) == 0 {
		b.WriteString("无\n")
	} else {
		b.WriteString("\n")
		for _, a := range rec.Attempts {
			fmt.Fprintf(&b, "第 %d 次（快照 %s）\n报告：%s\n%s", a.N, a.Snapshot, strings.TrimSpace(a.Report.Summary), a.verificationText())
		}
	}
	if maintenanceReason != "" {
		fmt.Fprintf(&b, "进入维护状态的原因：%s\n", maintenanceReason)
	}
	fmt.Fprintf(&b, "管理员说明：%s\n快照仓库：git --git-dir=%s --work-tree=%s …（故障时的状态是快照 %s）\n",
		orNone(note), m.h.Paths.SnapshotsGit, m.h.Paths.SnapshotWorkTree, rec.Before)
	return b.String()
}

func retryPrompt(a Attempt, detail string, remaining int) string {
	return fmt.Sprintf("第 %d 次修复（快照 %s）%s\n还可以再尝试 %d 次。请继续修复，用 recovery_check 确认通过后再调用 recovery_report。",
		a.N, a.Snapshot, detail, remaining)
}
