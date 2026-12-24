package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

const (
	reportReminder     = "这一轮结束了，但 daemon 没有收到修复报告。请调用 recovery_report 提交报告：已经修复并且 recovery_check 通过时 status 为 fixed，无法修复时为 cannot_fix。"
	resumeSteerMessage = "管理员已请求恢复运行并中断本次修复。请立即停止后续修改，整理好当前改动（如有未完成修改请尽快收尾），并尽快结束当前回合。无论你如何退出，daemon 都会切换到恢复运行。"
)

type repairSession struct {
	ctx           context.Context
	incidentID    string
	rec           *IncidentRecord
	recMu         sync.Mutex
	rp            *recoveryProcess
	interruptible bool
	resuming      bool
	workCancel    context.CancelFunc
}

func (s *Supervisor) repair(ctx context.Context, rec *IncidentRecord, note, maintenanceReason string) (step, error) {
	if err := s.prepareRepair(rec, note, maintenanceReason, false); err != nil {
		return nil, err
	}
	return s.runRepair(ctx, rec)
}

func (s *Supervisor) prepareRepair(rec *IncidentRecord, note, maintenanceReason string, clearMaintenance bool) error {
	rec.Status, rec.Resolution, rec.MaintenanceReason = StatusRepairing, nil, ""
	rec.Repairs = append(rec.Repairs, Repair{StartedAt: time.Now(), Note: note, MaintenanceReason: maintenanceReason})
	if err := rec.Save(s.paths); err != nil {
		return err
	}
	return s.update(func(x *state.State) {
		x.OpenIncident.State, x.OpenIncident.Attempts = state.IncidentRepairing, 0
		if clearMaintenance {
			x.Maintenance = nil
		}
	})
}

func (s *Supervisor) requestRepairResume() (bool, error) {
	s.incMu.Lock()
	sess := s.activeRepair
	if sess == nil || !sess.interruptible {
		s.incMu.Unlock()
		return false, nil
	}
	if sess.resuming {
		s.incMu.Unlock()
		return true, nil
	}
	sess.resuming = true
	incidentID, rp, cancelWork, sessCtx := sess.incidentID, sess.rp, sess.workCancel, sess.ctx
	s.incMu.Unlock()

	sess.recMu.Lock()
	sess.rec.Status = StatusResuming
	saveErr := sess.rec.Save(s.paths)
	sess.recMu.Unlock()
	if saveErr != nil {
		return false, saveErr
	}
	if err := s.update(func(x *state.State) {
		if x.OpenIncident != nil && x.OpenIncident.ID == incidentID {
			x.OpenIncident.State = state.IncidentResuming
		}
	}); err != nil {
		return false, err
	}
	s.setWire(wire.Resuming, "故障 "+incidentID+"：管理员要求恢复运行，正在中断修复")

	if cancelWork != nil {
		cancelWork()
	}
	if rp != nil {
		go s.steerForResume(sessCtx, incidentID, rp)
	}
	return true, nil
}

func (s *Supervisor) steerForResume(ctx context.Context, incidentID string, rp *recoveryProcess) {
	if err := rp.steer(ctx, resumeSteerMessage); err != nil {
		if rp.p.Exited() || errors.Is(err, pirpc.ErrClosed) || errors.Is(err, pirpc.ErrStreamEnded) {
			return
		}
		s.log.Warn("steer recovery for resume failed, aborting recovery turn", "incident", incidentID, "err", err)
		if abortErr := rp.abort(ctx); abortErr != nil && !rp.p.Exited() {
			s.log.Warn("abort recovery after failed steer failed, closing recovery process", "incident", incidentID, "err", abortErr)
			_ = rp.close()
		}
	}
}

func (s *Supervisor) recordResuming(sess *repairSession) error {
	sess.recMu.Lock()
	defer sess.recMu.Unlock()
	sess.rec.Status = StatusResuming
	if len(sess.rec.Repairs) > 0 {
		sess.rec.Repairs[len(sess.rec.Repairs)-1].Result = "管理员中断修复并切换为恢复运行"
	}
	return sess.rec.Save(s.paths)
}

func (s *Supervisor) runRepair(ctx context.Context, rec *IncidentRecord) (next step, err error) {
	sess := &repairSession{ctx: ctx, incidentID: rec.ID, rec: rec, interruptible: true}
	s.incMu.Lock()
	s.activeRepair = sess
	s.incMu.Unlock()
	defer func() {
		s.incMu.Lock()
		if s.activeRepair == sess {
			s.activeRepair = nil
		}
		s.incMu.Unlock()
	}()

	s.setWire(wire.Repairing, "故障 "+rec.ID)
	s.openRecoveryLog(rec.ID)
	defer s.closeRecoveryLog(rec.ID)
	// Recovery profile with credentials exists only while a recovery process runs (DESIGN 15).
	defer func() { err = errors.Join(err, RemoveRecoveryProfile(s.paths)) }()

	resuming := func() bool {
		s.incMu.Lock()
		defer s.incMu.Unlock()
		return sess.resuming
	}
	var rp *recoveryProcess
	stop := func() error {
		s.incMu.Lock()
		sess.rp = nil
		s.incMu.Unlock()
		if rp == nil {
			return nil
		}
		p := rp
		rp = nil
		return s.stopRecovery(p)
	}
	finishResuming := func() (step, error) {
		stopErr := stop()
		if ctx.Err() != nil {
			return nil, errors.Join(ctx.Err(), stopErr)
		}
		if rerr := s.recordResuming(sess); rerr != nil {
			return nil, errors.Join(rerr, stopErr)
		}
		if stopErr != nil {
			s.log.Warn("stop recovery while switching to resume failed", "incident", rec.ID, "err", stopErr)
		}
		return resumeStep{}, nil
	}
	stopAndToMaintenance := func(reason string) (step, error) {
		if err := stop(); err != nil {
			if resuming() {
				return finishResuming()
			}
			return nil, err
		}
		s.incMu.Lock()
		if sess.resuming {
			s.incMu.Unlock()
			return finishResuming()
		}
		sess.interruptible = false
		s.incMu.Unlock()
		return s.toMaintenance(ctx, rec, reason)
	}
	runCancellable := func(fn func(context.Context) error) (interrupted bool, err error) {
		s.incMu.Lock()
		if sess.resuming {
			s.incMu.Unlock()
			return true, nil
		}
		workCtx, cancel := context.WithCancel(ctx)
		sess.workCancel = cancel
		s.incMu.Unlock()
		err = fn(workCtx)
		cancel()
		s.incMu.Lock()
		sess.workCancel = nil
		wasResuming := sess.resuming
		s.incMu.Unlock()
		if wasResuming && ctx.Err() == nil {
			return true, nil
		}
		return false, err
	}
	startRecovery := func(checkCreds bool) (*recoveryProcess, bool, error) {
		var p *recoveryProcess
		interrupted, startErr := runCancellable(func(wctx context.Context) error {
			var e error
			p, e = s.prepareAndStartRecovery(wctx, rec.ID, checkCreds)
			return e
		})
		if interrupted {
			if p != nil {
				_ = s.stopRecovery(p)
			}
			return nil, true, nil
		}
		if startErr != nil {
			return nil, false, startErr
		}
		s.incMu.Lock()
		if sess.resuming {
			s.incMu.Unlock()
			_ = s.stopRecovery(p)
			return nil, true, nil
		}
		sess.rp = p
		s.incMu.Unlock()
		return p, false, nil
	}
	recoveryLost := func(cause error) (step, error) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return stopAndToMaintenance("recovery 无法运行：" + cause.Error())
	}

	var resumed bool
	rp, resumed, err = startRecovery(true)
	if resumed {
		return finishResuming()
	}
	if err != nil {
		return recoveryLost(err)
	}
	note, maintenanceReason := "", ""
	sess.recMu.Lock()
	if n := len(rec.Repairs); n > 0 {
		note, maintenanceReason = rec.Repairs[n-1].Note, rec.Repairs[n-1].MaintenanceReason
	}
	sess.recMu.Unlock()
	prompt := s.initialPrompt(rec, note, maintenanceReason)
	attempts := 0
	for {
		report, maintReason, resumed, err := s.waitReport(ctx, sess, rp, prompt)
		if resumed {
			return finishResuming()
		}
		if err != nil || maintReason != "" {
			if err != nil {
				stopErr := stop()
				if ctx.Err() != nil {
					return nil, errors.Join(ctx.Err(), stopErr)
				}
				if resuming() {
					if rerr := s.recordResuming(sess); rerr != nil {
						return nil, errors.Join(rerr, stopErr)
					}
					return resumeStep{}, nil
				}
				return nil, errors.Join(err, stopErr)
			}
			return stopAndToMaintenance(maintReason)
		}
		if report.Status == wire.ReportCannotFix {
			return stopAndToMaintenance("recovery 报告无法修复：" + strings.TrimSpace(report.Summary))
		}
		if resuming() {
			return finishResuming()
		}

		attempts++
		a, err := s.recordFixed(ctx, sess, rec, *report, attempts)
		if err != nil {
			if resuming() && ctx.Err() == nil {
				return finishResuming()
			}
			return nil, errors.Join(err, stop())
		}
		var repCheckErr error
		var checkReport CheckSummary
		var checkPassed bool
		var checkProblemsText string
		interrupted, err := runCancellable(func(wctx context.Context) error {
			rep, e := s.Check(wctx)
			if e != nil {
				repCheckErr = e
				return e
			}
			checkProblemsText = checkProblems(rep)
			checkPassed = rep.Passed
			checkReport = CheckSummary{ID: rep.ID, Passed: rep.Passed, ReportPath: rep.ReportPath, Problems: checkProblemsText}
			return nil
		})
		if interrupted {
			return finishResuming()
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, errors.Join(repCheckErr, stop())
			}
			return stopAndToMaintenance("检查失败：" + err.Error())
		}
		a.Check = &checkReport
		if err := s.saveAttemptLocked(sess, rec, *a); err != nil {
			return nil, errors.Join(err, stop())
		}
		if !checkPassed {
			if resuming() {
				return finishResuming()
			}
			if attempts < s.cfg.Recovery.Attempts {
				select {
				case <-rp.p.Done():
					s.log.Warn("recovery process exited after its report; starting a new one", "incident", rec.ID, "exit", rp.p.Exit().String())
					if err := stop(); err != nil {
						return recoveryLost(err)
					}
					if rp, resumed, err = startRecovery(false); resumed {
						return finishResuming()
					} else if err != nil {
						return recoveryLost(err)
					}
				default:
				}
				prompt = retryPrompt(*a, fmt.Sprintf("没有通过 daemon 的检查（%s，完整报告 %s）：\n%s", checkReport.ID, checkReport.ReportPath, checkProblemsText), s.cfg.Recovery.Attempts-attempts)
				continue
			}
			return stopAndToMaintenance(fmt.Sprintf("第 %d 次修复没有通过检查，修复次数（%d 次）已经用完：\n%s", a.N, s.cfg.Recovery.Attempts, a.Check.Problems))
		}

		// Recovery and the agent never run together.
		if err := stop(); err != nil {
			if resuming() {
				return finishResuming()
			}
			return nil, err
		}
		s.incMu.Lock()
		if sess.resuming {
			s.incMu.Unlock()
			return finishResuming()
		}
		sess.interruptible = false
		s.incMu.Unlock()

		sess.recMu.Lock()
		rec.Status, rec.Resolution = StatusProbation, &Resolution{Kind: ResolvedByRecovery, Attempt: a.N}
		saveErr := rec.Save(s.paths)
		sess.recMu.Unlock()
		if saveErr != nil {
			return nil, saveErr
		}
		if err := s.update(func(x *state.State) {
			x.RunningSnapshot, x.PendingApply, x.LastGoodPending, x.ProbationUntil = a.Commit, nil, true, nil
			x.OpenIncident.State = state.IncidentProbation
		}); err != nil {
			return nil, err
		}
		var readySaveErr error
		startErr := s.startAgent(ctx, true, func() error {
			a.Start = &StartSummary{OK: true}
			sess.recMu.Lock()
			rec.Repairs[len(rec.Repairs)-1].Result = fmt.Sprintf("第 %d 次修复通过检查，agent 已启动，进入观察期", a.N)
			readySaveErr = s.saveAttempt(rec, *a)
			sess.recMu.Unlock()
			return readySaveErr
		})
		if startErr == nil {
			s.notify(fmt.Sprintf("故障 %s 已由 recovery 修复（第 %d 次修复）：%s\nagent 已启动，进入观察期（%s），观察期结束后关闭故障。", rec.ID, a.N, strings.TrimSpace(a.Report.Summary), s.cfg.Agent.Probation))
			return monitorStep{}, nil
		}
		if readySaveErr != nil {
			return nil, startErr
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var f *Failure
		if !errors.As(startErr, &f) {
			return s.toMaintenance(ctx, rec, "启动 agent 失败："+startErr.Error())
		}
		a.Start = &StartSummary{OK: false, Error: f.Text()}
		sess.recMu.Lock()
		rec.Status, rec.Resolution = StatusRepairing, nil
		saveErr = s.saveAttempt(rec, *a)
		sess.recMu.Unlock()
		if saveErr != nil {
			return nil, saveErr
		}
		if err := s.update(func(x *state.State) { x.OpenIncident.State = state.IncidentRepairing }); err != nil {
			return nil, err
		}
		if attempts >= s.cfg.Recovery.Attempts {
			return s.toMaintenance(ctx, rec, fmt.Sprintf("第 %d 次修复通过了检查，但 agent 启动失败，修复次数（%d 次）已经用完：%s", a.N, s.cfg.Recovery.Attempts, f.Detail))
		}
		s.incMu.Lock()
		sess.interruptible = true
		s.incMu.Unlock()
		s.setWire(wire.Repairing, "故障 "+rec.ID)
		if rp, resumed, err = startRecovery(false); resumed {
			return finishResuming()
		} else if err != nil {
			return recoveryLost(err)
		}
		prompt = retryPrompt(*a, "通过了检查，但 agent 进程启动失败：\n"+f.Text(), s.cfg.Recovery.Attempts-attempts)
	}
}

func (s *Supervisor) prepareAndStartRecovery(ctx context.Context, id string, checkCreds bool) (*recoveryProcess, error) {
	if err := PrepareRecoveryProfile(s.paths, s.users); err != nil {
		return nil, fmt.Errorf("准备 recovery profile 失败：%w", err)
	}
	if checkCreds {
		if err := checkRecoveryCredentials(ctx, s.paths, s.users, s.cfg, s.node, id); err != nil {
			return nil, err
		}
	}
	rp, err := startRecoveryProcess(ctx, s.paths, s.users, s.cfg, s.node, id, s.RecoveryLog(id), s.log, func(ev pirpc.Event) {
		s.emitRecoveryEvent(id, ev)
	})
	if err != nil {
		return nil, err
	}
	s.emitRecoveryEvent(id, pirpc.Event{Type: "recovery_start", At: time.Now()})
	s.log.Info("recovery process started", "incident", id, "pid", rp.p.PID())
	return rp, nil
}

func (s *Supervisor) stopRecovery(rp *recoveryProcess) error {
	id := rp.incidentID
	err := rp.close()
	s.emitRecoveryEvent(id, pirpc.Event{Type: "recovery_stop", At: time.Now()})
	if err != nil {
		return fmt.Errorf("停止 recovery 进程失败：%w", err)
	}
	return RemoveRecoveryProfile(s.paths)
}

func (s *Supervisor) recordFixed(ctx context.Context, sess *repairSession, rec *IncidentRecord, report wire.RecoveryReport, attempts int) (*Attempt, error) {
	if err := s.change.lock(ctx); err != nil {
		return nil, err
	}
	n, err := s.repo.NextAttempt(ctx, rec.ID)
	var tag, commit string
	if err == nil {
		tag = snapshot.IncidentAttemptTag(rec.ID, n)
		commit, err = s.repo.Commit(ctx, tag, snapshot.Message{Summary: fmt.Sprintf("故障 %s 第 %d 次修复：%s", rec.ID, n, firstLine(report.Summary))})
	}
	s.change.unlock()
	if err != nil {
		return nil, err
	}
	a := &Attempt{N: n, Snapshot: tag, Commit: commit, ReportedAt: time.Now(), Report: report}
	if err := s.saveAttemptLocked(sess, rec, *a); err != nil {
		return nil, err
	}
	if err := s.update(func(x *state.State) { x.OpenIncident.Attempts = attempts }); err != nil {
		return nil, err
	}
	s.log.Info("recovery reported a fix", "incident", rec.ID, "attempt", n, "snapshot", tag)
	return a, nil
}

func (s *Supervisor) saveAttemptLocked(sess *repairSession, rec *IncidentRecord, a Attempt) error {
	sess.recMu.Lock()
	defer sess.recMu.Unlock()
	return s.saveAttempt(rec, a)
}

func (s *Supervisor) saveAttempt(rec *IncidentRecord, a Attempt) error {
	rec.setAttempt(a)
	if err := rec.SaveAttempt(s.paths, a); err != nil {
		return err
	}
	return rec.Save(s.paths)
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

func (s *Supervisor) toMaintenance(ctx context.Context, rec *IncidentRecord, reason string) (step, error) {
	rec.Status, rec.MaintenanceReason = StatusMaintenance, reason
	if len(rec.Repairs) > 0 {
		rec.Repairs[len(rec.Repairs)-1].Result = "进入维护状态：" + reason
	}
	if err := rec.Save(s.paths); err != nil {
		return nil, err
	}
	id := rec.ID
	return maintenanceStep{}, s.enterMaintenance(ctx, reason, &id)
}

func (s *Supervisor) waitReport(ctx context.Context, sess *repairSession, rp *recoveryProcess, prompt string) (*wire.RecoveryReport, string, bool, error) {
	resuming := func() bool {
		s.incMu.Lock()
		defer s.incMu.Unlock()
		return sess.resuming
	}
	timeout := s.cfg.Recovery.Timeout
	reminded := false
	for {
		if resuming() {
			return nil, "", true, nil
		}
		for len(rp.turns) > 0 {
			select {
			case <-rp.turns:
			default:
			}
		}
		box := s.openReportBox()
		if err := rp.prompt(ctx, prompt); err != nil {
			s.takeReportBox()
			if ctx.Err() != nil {
				return nil, "", false, ctx.Err()
			}
			if resuming() {
				return nil, "", true, nil
			}
			return nil, fmt.Sprintf("recovery 无法运行：向 recovery 发送提示失败：%v", err), false, nil
		}
		timer := time.NewTimer(timeout)
		select {
		case rep := <-box:
			s.takeReportBox()
			select {
			case <-rp.turns:
			case <-rp.p.Done():
			case <-timer.C:
				if err := rp.abort(ctx); err != nil && !resuming() {
					return nil, fmt.Sprintf("recovery 无法运行：recovery 提交报告之后回合一直没有结束，中止它的回合失败：%v", err), false, nil
				}
			case <-ctx.Done():
				timer.Stop()
				return nil, "", false, ctx.Err()
			}
			timer.Stop()
			if resuming() {
				return nil, "", true, nil
			}
			return &rep, "", false, nil
		case end := <-rp.turns:
			timer.Stop()
			if resuming() {
				s.takeReportBox()
				return nil, "", true, nil
			}
			if rep, ok := s.takeReportBox(); ok {
				return &rep, "", false, nil
			}
			if end.failed() {
				return nil, "recovery 无法运行：recovery 的回合以错误结束：" + end.ErrorMessage, false, nil
			}
			if reminded {
				return nil, "提醒之后 recovery 仍然没有提交修复报告，按无法修复处理", false, nil
			}
			reminded, prompt = true, reportReminder
		case <-rp.p.Done():
			timer.Stop()
			if resuming() {
				s.takeReportBox()
				return nil, "", true, nil
			}
			if rep, ok := s.takeReportBox(); ok {
				return &rep, "", false, nil
			}
			reason := fmt.Sprintf("recovery 无法运行：recovery 进程退出（%s）", rp.p.Exit())
			if tail := strings.Join(rp.stderr.Lines(30), "\n"); tail != "" {
				reason += "，stderr 最后的内容：\n" + tail
			}
			return nil, reason, false, nil
		case <-timer.C:
			if resuming() {
				s.takeReportBox()
				_ = rp.abort(ctx)
				return nil, "", true, nil
			}
			if rep, ok := s.takeReportBox(); ok {
				return &rep, "", false, nil
			}
			if err := rp.abort(ctx); err != nil {
				return nil, fmt.Sprintf("recovery 无法运行：recovery 超过 %s 没有提交报告，中止它的回合也失败了：%v", timeout, err), false, nil
			}
			return nil, fmt.Sprintf("recovery 在 %s 内没有提交修复报告", timeout), false, nil
		case <-ctx.Done():
			timer.Stop()
			s.takeReportBox()
			return nil, "", false, ctx.Err()
		}
	}
}

func (s *Supervisor) initialPrompt(rec *IncidentRecord, note, maintenanceReason string) string {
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
		orNone(note), s.paths.SnapshotsGit, s.paths.SnapshotWorkTree, rec.Before)
	return b.String()
}

func retryPrompt(a Attempt, detail string, remaining int) string {
	return fmt.Sprintf("第 %d 次修复（快照 %s）%s\n还可以再尝试 %d 次。请继续修复，用 recovery_check 确认通过后再调用 recovery_report。",
		a.N, a.Snapshot, detail, remaining)
}
