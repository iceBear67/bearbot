package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/classifierturn"
	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/rollback"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

type ConflictError struct{ Msg string }

func (e *ConflictError) Error() string { return e.Msg }

var AgentStates = []wire.AgentState{wire.Starting, wire.Running, wire.Draining, wire.Restarting}

func (s *Supervisor) Prepare(ctx context.Context, repoCreated bool) error {
	running := s.stateCopy().RunningSnapshot
	if running == "" {
		var err error
		if repoCreated {
			running, err = s.repo.Resolve(ctx, snapshot.InitTag)
		} else {
			running, err = s.repo.Head(ctx)
		}
		if err != nil {
			return err
		}
		s.log.Info("runningSnapshot initialized", "commit", running, "newRepository", repoCreated)
	}
	if err := s.update(func(x *state.State) {
		if x.SessionID == "" {
			x.SessionID = state.NewSessionID(time.Now())
		}
		x.RunningSnapshot = running
	}); err != nil {
		return err
	}
	return s.compareClassifierAfterExit()
}

func (s *Supervisor) submit(c command, allowed ...wire.AgentState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.listening || !slices.Contains(allowed, s.wire) {
		return &StateError{State: s.wire, Op: c.op}
	}
	select {
	case s.cmds <- c:
		return nil
	default:
		return errors.New("daemon 正在处理其他请求，请稍后再试")
	}
}

func (s *Supervisor) run(c command, allowed ...wire.AgentState) (string, error) {
	c.reply = make(chan opResult, 1)
	if err := s.submit(c, allowed...); err != nil {
		return "", err
	}
	res := <-c.reply
	return res.text, res.err
}

func (s *Supervisor) Restart() (string, error) {
	return s.run(command{kind: cmdRestart, op: "restart"}, wire.Running)
}

func RepairStates(force bool) []wire.AgentState {
	if force {
		return []wire.AgentState{wire.Running, wire.Draining, wire.Maintenance}
	}
	return []wire.AgentState{wire.Maintenance}
}

func (s *Supervisor) Repair(note string, force bool) (string, error) {
	return s.run(command{kind: cmdRepair, op: "repair", note: note, force: force}, RepairStates(force)...)
}

func (s *Supervisor) Resume() (string, error) {
	s.mu.Lock()
	st := s.wire
	listening := s.listening
	if st == wire.Maintenance && listening {
		s.mu.Unlock()
		return s.run(command{kind: cmdResume, op: "resume"}, wire.Maintenance)
	}
	if st == wire.Repairing || st == wire.Resuming {
		ch := make(chan opResult, 1)
		s.resumeWaiters = append(s.resumeWaiters, ch)
		s.mu.Unlock()
		if st == wire.Repairing {
			ok, err := s.incidents.RequestResume()
			if err != nil {
				s.removeResumeWaiter(ch)
				return "", err
			}
			if !ok {
				if !s.removeResumeWaiter(ch) {
					res := <-ch
					return res.text, res.err
				}
				if s.CurrentState() == wire.Maintenance {
					return s.run(command{kind: cmdResume, op: "resume"}, wire.Maintenance)
				}
				return "", &StateError{State: s.CurrentState(), Op: "resume"}
			}
		}
		res := <-ch
		return res.text, res.err
	}
	s.mu.Unlock()
	return "", &StateError{State: st, Op: "resume"}
}

func (s *Supervisor) Rollback(ctx context.Context, req rollback.Request) (string, error) {
	allowed := []wire.AgentState{wire.Running, wire.Draining, wire.Maintenance}
	waitCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	pr := &pendingRollback{cancel: cancel}
	s.mu.Lock()
	if !s.listening || !slices.Contains(allowed, s.wire) {
		st := s.wire
		s.mu.Unlock()
		return "", &StateError{State: st, Op: "rollback"}
	}
	s.pendingRollbacks[pr] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pendingRollbacks, pr)
		s.mu.Unlock()
	}()
	if req.Snapshot != "" {
		if err := snapshot.ValidateRef(req.Snapshot); err != nil {
			return "", &UserError{err}
		}
	}
	rejected := func() error {
		if ctx.Err() != nil {
			return errors.New("bearbotd 正在关闭，回滚没有执行")
		}
		return &StateError{State: s.CurrentState(), Op: "rollback"}
	}
	if _, err := rollback.Target(ctx, s.repo, req.Snapshot); err != nil {
		return "", &UserError{err}
	}
	s.log.Info("rollback waits for the change lock", "snapshot", req.Snapshot)
	if err := s.change.lock(waitCtx); err != nil {
		return "", rejected()
	}
	defer s.change.unlock()
	target, err := rollback.Target(ctx, s.repo, req.Snapshot)
	if err != nil {
		return "", &UserError{err}
	}
	reply := make(chan opResult, 1)
	select {
	case s.rollbackCh <- &rollbackCmd{req: req, target: target, reply: reply}:
	case <-waitCtx.Done():
		return "", rejected()
	}
	res := <-reply
	return res.text, res.err
}

func (s *Supervisor) Session(ctx context.Context, action, instructions string) (string, error) {
	switch action {
	case "new":
		return s.run(command{kind: cmdNewSession, op: "session new"}, wire.Running)
	case "abort":
		ap, err := s.runningProcess("session abort", wire.Running, wire.Draining)
		if err != nil {
			return "", err
		}
		busy := ap.busy.Load()
		c, cancel := s.rpcCtx(ctx)
		defer cancel()
		if err := ap.rpc.Abort(c); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return "", fmt.Errorf("abort 在 rpc_timeout（%s）内没有完成，回合可能停在扩展的处理函数中无法结束；可以用 /bb restart 或 /bb rollback 处理", s.cfg.Agent.RPCTimeout)
			}
			return "", err
		}
		if busy {
			return "已中止正在进行的回合。", nil
		}
		return "当前没有正在进行的回合。", nil
	case "compact":
		ap, err := s.runningProcess("session compact", wire.Running)
		if err != nil {
			return "", err
		}
		c, cancel := s.rpcCtx(ctx)
		defer cancel()
		res, err := ap.rpc.Compact(c, instructions)
		var ce *pirpc.CommandError
		switch {
		case err == nil:
			after := ""
			if res.EstimatedTokensAfter != nil {
				after = fmt.Sprintf("，压缩后约 %d tokens", *res.EstimatedTokensAfter)
			}
			return fmt.Sprintf("已压缩会话：摘要 %d 字符，压缩前约 %d tokens%s。", len([]rune(res.Summary)), res.TokensBefore, after), nil
		case errors.As(err, &ce):
			if strings.Contains(ce.Message, "Nothing to compact") {
				return "会话内容太少，不需要压缩（Nothing to compact）。", nil
			}
			return "压缩失败：" + ce.Message, nil
		case errors.Is(err, context.DeadlineExceeded):
			return fmt.Sprintf("压缩没有在 rpc_timeout（%s）内完成，pi 仍在压缩，完成后生效。", s.cfg.Agent.RPCTimeout), nil
		default:
			return "", err
		}
	default:
		return "", userErr("未知的 session action %q（可选 new、abort、compact）", action)
	}
}

func (s *Supervisor) runningProcess(op string, allowed ...wire.AgentState) (*agentProc, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !slices.Contains(allowed, s.wire) || s.cur == nil {
		return nil, &StateError{State: s.wire, Op: op}
	}
	return s.cur, nil
}

func (s *Supervisor) Check(ctx context.Context) (*check.Report, error) {
	if err := s.change.lock(ctx); err != nil {
		return nil, err
	}
	defer s.change.unlock()
	return s.checker.Run(ctx)
}

type ApplyResult struct {
	Accepted bool          `json:"accepted"`
	Snapshot string        `json:"snapshot,omitempty"`
	Report   *check.Report `json:"report,omitempty"`
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (s *Supervisor) Apply(ctx context.Context, summary string, origin state.Origin) (*ApplyResult, error) {
	if strings.TrimSpace(summary) == "" {
		return nil, userErr("summary 不能为空")
	}
	if err := snapshot.CheckSummary(summary); err != nil {
		return nil, &UserError{err}
	}
	for _, v := range []*string{origin.Requester, origin.Thread} {
		if v != nil && strings.ContainsAny(*v, "\r\n\x00") {
			return nil, userErr("origin 的 requester 与 thread 不能包含换行或 NUL 字符")
		}
	}
	c, err := s.captureCaller("apply", false)
	if err != nil {
		return nil, err
	}
	if err := s.change.lock(ctx); err != nil {
		return nil, err
	}
	defer s.change.unlock()
	if err := s.requireCaller(c, true); err != nil {
		return nil, err
	}
	rep, err := s.checker.Run(ctx)
	if err != nil {
		return nil, err
	}
	if !rep.Passed {
		s.log.Info("apply rejected by the check", "check", rep.ID)
		return &ApplyResult{Accepted: false, Report: rep}, nil
	}
	s.mu.Lock()
	rollbackWaiting := len(s.pendingRollbacks) > 0
	s.mu.Unlock()
	if rollbackWaiting {
		return nil, &ConflictError{"管理员正在回滚，这次应用已取消，没有提交快照"}
	}
	if err := s.requireCaller(c, true); err != nil {
		return nil, err
	}
	n, err := s.repo.NextApply(ctx)
	if err != nil {
		return nil, err
	}
	tag := snapshot.ApplyTag(n)
	if _, err := s.repo.Commit(ctx, tag, snapshot.Message{
		Summary: summary, Requester: deref(origin.Requester), Thread: deref(origin.Thread),
	}); err != nil {
		return nil, err
	}
	if err := s.update(func(x *state.State) {
		x.PendingApply = &state.PendingApply{CheckID: rep.ID, Snapshot: tag, Summary: summary, Origin: origin}
	}); err != nil {
		return nil, err
	}
	if err := s.submit(command{kind: cmdApplyDrain, op: "apply", snapshot: tag}, wire.Running); err != nil {
		s.log.Warn("apply recorded, it takes effect with the next start", "snapshot", tag, "err", err)
	}
	s.log.Info("apply accepted", "snapshot", tag, "check", rep.ID)
	return &ApplyResult{Accepted: true, Snapshot: tag}, nil
}

func (s *Supervisor) SnapshotList(ctx context.Context) (string, error) {
	l, err := s.repo.List(ctx, s.stateCopy().RunningSnapshot)
	if err != nil {
		return "", err
	}
	return l.Text(), nil
}

func (s *Supervisor) SnapshotListing(ctx context.Context) (*snapshot.Listing, error) {
	return s.repo.List(ctx, s.stateCopy().RunningSnapshot)
}

func (s *Supervisor) SnapshotDiffUnified(ctx context.Context, ref, ref2 string) (string, error) {
	if ref == "" {
		return "", userErr("需要快照引用")
	}
	for _, r := range []string{ref, ref2} {
		if r != "" {
			if err := s.validateRef(ctx, r); err != nil {
				return "", err
			}
		}
	}
	return s.repo.DiffUnified(ctx, ref, ref2)
}

func (s *Supervisor) validateRef(ctx context.Context, ref string) error {
	if err := snapshot.ValidateRef(ref); err != nil {
		return &UserError{err}
	}
	if _, err := s.repo.Resolve(ctx, ref); err != nil {
		return &UserError{err}
	}
	return nil
}

func (s *Supervisor) SnapshotDiff(ctx context.Context, ref, ref2 string) (string, error) {
	if ref == "" {
		return "", userErr("需要快照引用")
	}
	for _, r := range []string{ref, ref2} {
		if r != "" {
			if err := s.validateRef(ctx, r); err != nil {
				return "", err
			}
		}
	}
	return s.repo.DiffStat(ctx, ref, ref2)
}

type RestoreResult struct {
	Restored []string `json:"restored"`
	Text     string   `json:"text"`
}

type caller struct {
	state     wire.AgentState
	gen       int
	incident  string
	rollbacks uint64
}

func (s *Supervisor) captureCaller(op string, allowRepair bool) (caller, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case allowRepair && (s.wire == wire.Repairing || s.wire == wire.Resuming) && s.st.OpenIncident != nil:
		return caller{state: s.wire, incident: s.st.OpenIncident.ID, rollbacks: s.rollbacks}, nil
	case s.wire.AgentProcessExists() && s.cur != nil:
		return caller{state: s.wire, gen: s.cur.gen, rollbacks: s.rollbacks}, nil
	default:
		return caller{}, &StateError{State: s.wire, Op: op}
	}
}

func (s *Supervisor) requireCaller(c caller, forApply bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	action, effect := "恢复", "没有改动文件"
	if forApply {
		action, effect = "应用", "没有提交快照"
	}
	if s.rollbacks != c.rollbacks {
		return &ConflictError{fmt.Sprintf("管理员在这次%s等待变更锁期间执行了回滚，这次%s已取消，%s", action, action, effect)}
	}
	if !forApply && (c.state == wire.Repairing || c.state == wire.Resuming) {
		if (s.wire != wire.Repairing && s.wire != wire.Resuming) || s.st.OpenIncident == nil || s.st.OpenIncident.ID != c.incident {
			return &ConflictError{fmt.Sprintf("发起这次恢复的修复（故障 %s）已经结束，当前状态为 %s，这次恢复已取消，没有改动文件", c.incident, s.wire)}
		}
		return nil
	}
	ok := s.cur != nil && s.cur.gen == c.gen
	if forApply {
		ok = ok && s.wire == wire.Running
		if !ok {
			return &ConflictError{fmt.Sprintf("发起这次应用的 agent 进程已经不在运行（例如等待变更锁期间管理员已经回滚），当前状态为 %s，这次应用已取消，没有提交快照", s.wire)}
		}
	} else if !ok || !s.wire.AgentProcessExists() {
		return &ConflictError{fmt.Sprintf("发起这次恢复的 agent 进程已经不在运行，当前状态为 %s，这次恢复已取消，没有改动文件", s.wire)}
	}
	return nil
}

func (s *Supervisor) SnapshotRestore(ctx context.Context, ref string, paths []string) (*RestoreResult, error) {
	if ref == "" {
		return nil, userErr("restore 需要快照引用 ref")
	}
	if err := s.validateRef(ctx, ref); err != nil {
		return nil, err
	}
	for _, p := range paths {
		if _, err := s.repo.RestorePath(p); err != nil {
			return nil, &UserError{err}
		}
	}
	c, err := s.captureCaller("snapshot restore", true)
	if err != nil {
		return nil, err
	}
	if paths != nil && len(paths) == 0 {
		return &RestoreResult{Restored: []string{}, Text: "没有指定要恢复的路径，没有改动文件\n"}, nil
	}
	if err := s.change.lock(ctx); err != nil {
		return nil, err
	}
	defer s.change.unlock()
	if err := s.requireCaller(c, false); err != nil {
		return nil, err
	}
	res, err := s.repo.Restore(ctx, ref, paths)
	if err != nil {
		return nil, err
	}
	restored := res.Restored
	if restored == nil {
		restored = []string{}
	}
	s.log.Info("snapshot restored", "ref", ref, "files", len(restored))
	return &RestoreResult{Restored: restored, Text: res.Text}, nil
}

func (s *Supervisor) Ready(tools, commands []string) (*wire.ReadyResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.wire.AgentProcessExists() {
		return nil, &StateError{State: s.wire}
	}
	d := &s.st.Deliver
	res := &wire.ReadyResult{
		LastExit: d.LastExit, Applied: d.Applied, Incident: d.Incident, ClassifierRestore: d.ClassifierRestore,
	}
	*d = state.Deliver{}
	toolNames, commandNames := readyNames(tools), readyNames(commands)
	if b := s.st.ToolBaseline; b != nil {
		prevT, prevC := readyNames(b.Tools), readyNames(b.Commands)
		res.ToolChanges = &state.ToolChanges{
			ToolsAdded: diffSorted(toolNames, prevT), ToolsRemoved: diffSorted(prevT, toolNames),
			CommandsAdded: diffSorted(commandNames, prevC), CommandsRemoved: diffSorted(prevC, commandNames),
		}
	}
	s.st.ToolBaseline = &state.ToolBaseline{Tools: toolNames, Commands: commandNames}
	if r := s.st.Rollback; r != nil {
		c := *r
		c.Reverted, c.Requesters = slices.Clone(r.Reverted), slices.Clone(r.Requesters)
		res.Rollback = &c
		r.Notified = true
	}
	if err := state.Save(s.paths.StateFile, s.st); err != nil {
		return nil, err
	}
	pid := 0
	if s.cur != nil {
		pid = s.cur.p.PID()
		s.cur.markReady()
	}
	s.log.Info("bridge/ready", "pid", pid, "tools", tools, "commands", commands,
		"lastExit", res.LastExit != nil, "applied", res.Applied != nil, "incident", res.Incident != nil,
		"rollback", res.Rollback != nil, "classifierRestore", res.ClassifierRestore != nil)
	return res, nil
}

func readyNames(names []string) []string {
	out := slices.Clone(names)
	slices.Sort(out)
	return slices.Compact(out)
}

func diffSorted(a, b []string) []string {
	out := []string{}
	for _, x := range a {
		if _, ok := slices.BinarySearch(b, x); !ok {
			out = append(out, x)
		}
	}
	return out
}

func (s *Supervisor) requireAgentGen(callerGen int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.wire.AgentProcessExists() || s.cur == nil || callerGen == 0 || s.cur.gen != callerGen {
		return &ConflictError{fmt.Sprintf("发起这次分类器回合请求的 agent 进程已经不在运行，当前状态为 %s", s.wire)}
	}
	return nil
}

func (s *Supervisor) ClassifierTurnStart(callerGen int, turnID string, senders []string) (*classifierturn.StartResult, error) {
	if turnID == "" {
		return nil, userErr("turnId 不能为空")
	}
	if senders == nil {
		senders = []string{}
	}
	s.classifierMu.Lock()
	defer s.classifierMu.Unlock()
	if err := s.requireAgentGen(callerGen); err != nil {
		return nil, err
	}
	if pending, err := s.recorder.Pending(); err != nil {
		return nil, err
	} else if pending != nil {
		return nil, &ConflictError{fmt.Sprintf("回合 %s 的 CLASSIFIER.md 记录还没有结束", pending.TurnID)}
	}
	res, rec, err := s.recorder.Start(turnID, senders, s.cfg.Classifier.RulesMaxBytes)
	if err != nil {
		return nil, err
	}
	if err := s.update(func(x *state.State) {
		x.ClassifierTurn = &state.ClassifierTurn{TurnID: turnID, StartedAt: rec.StartedAt, Senders: senders}
	}); err != nil {
		return nil, err
	}
	return res, nil
}

type TurnEndResult struct {
	Restored bool   `json:"restored"`
	Detail   string `json:"detail,omitempty"`
}

func (s *Supervisor) ClassifierTurnEnd(callerGen int, turnID string) (*TurnEndResult, error) {
	if turnID == "" {
		return nil, userErr("turnId 不能为空")
	}
	s.classifierMu.Lock()
	defer s.classifierMu.Unlock()
	if err := s.requireAgentGen(callerGen); err != nil {
		return nil, err
	}
	pending, err := s.recorder.Pending()
	if err != nil || pending == nil {
		return &TurnEndResult{}, err
	}
	if pending.TurnID != turnID {
		return nil, &ConflictError{fmt.Sprintf("未结束的回合是 %s，不是 %s", pending.TurnID, turnID)}
	}
	res, err := s.recorder.End(turnID)
	if err != nil {
		return nil, err
	}
	if err := s.finishClassifierTurn(res, false); err != nil || !res.Changed {
		return &TurnEndResult{}, err
	}
	return &TurnEndResult{Restored: res.Restored, Detail: res.Detail}, nil
}

func (s *Supervisor) RecordDecision(d wire.ClassifierDecision) error {
	if err := d.Validate(); err != nil {
		return &UserError{err}
	}
	return s.classifierLog.WriteRecord(wire.DecisionRecord{Type: "decision", ClassifierDecision: d})
}

func (s *Supervisor) RollbackAck(id int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.st.Rollback
	if r == nil {
		return &ConflictError{"没有尚未确认的回滚记录"}
	}
	if r.ID != id {
		return &ConflictError{fmt.Sprintf("回滚记录已经更新为 %d（合并了新的回滚），不能确认 %d", r.ID, id)}
	}
	s.st.Rollback = nil
	if err := state.Save(s.paths.StateFile, s.st); err != nil {
		return err
	}
	s.log.Info("rollback record acknowledged", "id", id)
	return nil
}

func (s *Supervisor) RecoveryReport(r wire.RecoveryReport) error {
	if err := r.Validate(); err != nil {
		return &UserError{err}
	}
	if err := s.incidents.SubmitReport(r); err != nil {
		return &ConflictError{err.Error()}
	}
	s.log.Info("recovery report received", "status", r.Status)
	return nil
}

func (s *Supervisor) IncidentList() (string, error) { return incident.ListText(s.paths) }

func (s *Supervisor) Incidents() ([]*incident.Record, error) { return incident.List(s.paths) }

func (s *Supervisor) Incident(id string) (*incident.Record, error) {
	if !incident.ValidID(id) {
		return nil, userErr("无效的故障 id %q（格式为 inc-<14 位数字>）", id)
	}
	rec, err := incident.Load(s.paths, id)
	if err != nil {
		return nil, &UserError{err}
	}
	return rec, nil
}

func (s *Supervisor) SessionEvents(sessionID string, limit int) ([]json.RawMessage, error) {
	if sessionID == "" {
		sessionID = s.CurrentSessionID()
	}
	return readSessionJSONL(s.paths.AgentSessionsDir, sessionID, limit)
}

func (s *Supervisor) RecoverySessionEvents(incidentID string, limit int) ([]json.RawMessage, error) {
	if !incident.ValidID(incidentID) {
		return nil, userErr("无效的故障 id %q（格式为 inc-<14 位数字>）", incidentID)
	}
	return readSessionJSONL(s.paths.RecoverySessionsDir, incidentID, limit)
}

func (s *Supervisor) RecoverySessionEventsPage(incidentID string, q SessionEventsQuery) (SessionEventsPage, error) {
	if !incident.ValidID(incidentID) {
		return SessionEventsPage{}, userErr("无效的故障 id %q（格式为 inc-<14 位数字>）", incidentID)
	}
	return readSessionJSONLPage(s.paths.RecoverySessionsDir, incidentID, q)
}

func findSessionJSONL(dir, sessionID string) (string, error) {
	if sessionID == "" || strings.ContainsAny(sessionID, "/\\\x00") || strings.Contains(sessionID, "..") {
		return "", nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	var matches []string
	suffix := "_" + sessionID + ".jsonl"
	exact := sessionID + ".jsonl"
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if name == exact || strings.HasSuffix(name, suffix) {
			matches = append(matches, filepath.Join(dir, name))
		}
	}
	if len(matches) == 0 {
		return "", nil
	}
	sort.Strings(matches)
	return matches[len(matches)-1], nil
}

func readSessionJSONL(dir, sessionID string, limit int) ([]json.RawMessage, error) {
	if limit <= 0 {
		limit = 200
	}
	if limit > 2000 {
		limit = 2000
	}
	target, err := findSessionJSONL(dir, sessionID)
	if err != nil {
		return nil, err
	}
	if target == "" {
		return []json.RawMessage{}, nil
	}
	lines, err := proc.TailFile(target, limit)
	if err != nil {
		return nil, err
	}
	out := make([]json.RawMessage, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if json.Valid([]byte(trimmed)) {
			out = append(out, json.RawMessage(trimmed))
		}
	}
	return out, nil
}

func (s *Supervisor) IncidentShow(id string) (string, error) {
	if !incident.ValidID(id) {
		return "", userErr("无效的故障 id %q（格式为 inc-<14 位数字>）", id)
	}
	text, err := incident.ShowText(s.paths, id)
	if err != nil {
		return "", &UserError{err}
	}
	return text, nil
}

const (
	LogsDefault = 100
	LogsMax     = 10000
)

func (s *Supervisor) LogPath(source, kind string) (string, error) {
	switch source {
	case "agent":
		paths := map[string]string{"stderr": s.paths.AgentStderrLog, "rpc": s.paths.AgentRPCEventsLog, "exits": s.paths.AgentExitsLog}
		if p, ok := paths[kind]; ok {
			return p, nil
		}
		return "", userErr("kind 必须是 stderr、rpc 或 exits，收到 %q", kind)
	case "gateway":
		return s.paths.GatewayLog, nil
	case "daemon":
		return s.paths.DaemonLog, nil
	default:
		return "", userErr("source 必须是 agent、gateway 或 daemon，收到 %q", source)
	}
}

func (s *Supervisor) Logs(source, kind string, n int) ([]string, error) {
	path, err := s.LogPath(source, kind)
	if err != nil {
		return nil, err
	}
	lines, err := proc.TailFile(path, n)
	if err != nil {
		return nil, err
	}
	if lines == nil {
		lines = []string{}
	}
	return lines, nil
}
