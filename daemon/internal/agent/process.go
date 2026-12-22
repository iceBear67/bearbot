package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/classifierturn"
	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

const (
	stderrRingLines     = 500
	lastExitStderrLines = 50
	incidentStderrLines = 200
)

type agentProc struct {
	s          *Supervisor
	gen        int
	sessionID  string
	p          *proc.Process
	rpc        *pirpc.Client
	stderr     *proc.Ring
	readyOnce  sync.Once
	readyCh    chan struct{}
	readyAt    time.Time
	probation  bool
	expected   atomic.Bool
	busy       atomic.Bool
	activity   chan struct{}
	finishOnce sync.Once
	finishErr  error
}

func (ap *agentProc) setBusy(b bool) {
	ap.busy.Store(b)
	select {
	case ap.activity <- struct{}{}:
	default:
	}
}

func (ap *agentProc) markReady() { ap.readyOnce.Do(func() { close(ap.readyCh) }) }

func (ap *agentProc) onEvent(ev pirpc.Event) {
	s := ap.s
	switch ev.Type {
	case "agent_start":
		ap.setBusy(true)
	case "agent_settled":
		ap.setBusy(false)
	}
	if ev.RPCLogged() {
		if _, err := s.rpcLog.Write(append(ev.LogRecord(), '\n')); err != nil {
			s.log.Error("write rpc-events.jsonl", "err", err)
		}
	}
	switch ev.Type {
	case "extension_error":
		x, ok := ev.ExtensionError()
		if !ok {
			s.log.Error("invalid extension_error record", "record", string(ev.Raw))
			return
		}
		s.log.Warn("extension_error", "pid", ap.p.PID(), "extensionPath", x.ExtensionPath, "event", x.Event, "error", x.Error)
		s.hub.extensionError(ap.gen, wire.BridgeEvent{Type: wire.EventExtensionError, ExtensionError: x})
	case "extension_ui_request":
		r, _ := ev.UIRequest()
		if ev.AutoCancelled {
			s.log.Info("dialog request cancelled", "pid", ap.p.PID(), "method", r.Method, "title", r.Title)
		} else {
			s.log.Debug("extension UI request", "pid", ap.p.PID(), "method", r.Method, "message", r.Message, "notifyType", r.NotifyType, "statusKey", r.StatusKey, "statusText", r.StatusText, "title", r.Title)
		}
	case "response":
		s.log.Debug("late RPC response", "pid", ap.p.PID(), "record", string(ev.Raw))
	}
}

func (s *Supervisor) spawn(sessionID string) (*agentProc, error) {
	ring := proc.NewRing(stderrRingLines)
	p, err := proc.Start(proc.Spec{
		Path: s.node, Args: append([]string{s.paths.PiBin}, s.paths.AgentArgs(sessionID)...),
		Env: s.paths.AgentEnv(s.cfg), Dir: s.paths.WorkspaceDir,
		Credential: s.users.Credential(s.users.Bearbot), StdinPipe: true, Stderr: io.MultiWriter(s.stderrLog, ring),
	})
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.gen++
	gen := s.gen
	s.mu.Unlock()
	s.hub.setGen(gen)
	ap := &agentProc{
		s: s, gen: gen, sessionID: sessionID, p: p, stderr: ring,
		readyCh: make(chan struct{}), activity: make(chan struct{}, 1),
	}
	ap.rpc = pirpc.New(p.Stdin, p.Stdout, pirpc.Options{OnEvent: ap.onEvent, IDPrefix: "d-"})
	go func() { <-p.Done(); ap.rpc.Close() }()
	s.log.Info("agent process started", "pid", p.PID(), "session", sessionID, "generation", gen)
	return ap, nil
}

func (s *Supervisor) recordSession(st *pirpc.State) error {
	if st.SessionID == "" {
		return nil
	}
	s.mu.Lock()
	same := s.st.SessionID == st.SessionID && s.st.SessionFile == st.SessionFile
	s.mu.Unlock()
	if same {
		return nil
	}
	s.log.Info("session recorded", "session", st.SessionID, "file", st.SessionFile)
	return s.update(func(x *state.State) { x.SessionID, x.SessionFile = st.SessionID, st.SessionFile })
}

func (s *Supervisor) rpcCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.cfg.Agent.RPCTimeout)
}

func (s *Supervisor) startAgent(ctx context.Context, probation bool) error {
	s.setWire(wire.Starting, "")
	if err := s.gw.WaitConnected(ctx); err != nil {
		return err
	}
	if loc, err := check.CheckLocation(s.paths); err != nil {
		return &incident.Failure{Trigger: incident.TriggerStartFailure, Detail: fmt.Sprintf("启动前的位置检查出错：%v", err)}
	} else if !loc.Passed {
		return &incident.Failure{Trigger: incident.TriggerStartFailure, Detail: "启动前的位置检查没有通过：" + loc.Message}
	}
	st := s.stateCopy()
	if pa := st.PendingApply; pa != nil {
		commit, err := s.repo.Resolve(ctx, pa.Snapshot)
		if err != nil {
			return err
		}
		if err := s.update(func(x *state.State) {
			x.RunningSnapshot, x.PendingApply, x.LastGoodPending, x.ProbationUntil = commit, nil, true, nil
			x.Deliver.Applied = &state.Applied{Snapshot: pa.Snapshot, Summary: pa.Summary, Origin: pa.Origin}
		}); err != nil {
			return err
		}
		s.log.Info("apply takes effect with this start", "snapshot", pa.Snapshot)
		probation = true
	} else if probation {
		if err := s.update(func(x *state.State) { x.LastGoodPending, x.ProbationUntil = true, nil }); err != nil {
			return err
		}
	}
	ap, err := s.spawn(st.SessionID)
	if err != nil {
		return &incident.Failure{Trigger: incident.TriggerStartFailure, Detail: "无法启动 pi：" + err.Error()}
	}
	s.mu.Lock()
	s.cur = ap
	s.starts++
	if probation {
		s.needLastGood = true
	}
	s.mu.Unlock()

	bootCtx, cancel := context.WithTimeout(ctx, s.cfg.Agent.StartTimeout)
	booted, err := ap.rpc.GetState(bootCtx, "boot")
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return errors.Join(ctx.Err(), s.killAgent(ap))
		}
		if ap.p.Exited() || errors.Is(err, pirpc.ErrStreamEnded) || errors.Is(err, pirpc.ErrClosed) {
			select {
			case <-ap.p.Done():
			case <-time.After(s.cfg.Daemon.TermGrace):
				if err := s.killAgent(ap); err != nil {
					return err
				}
			}
			return s.failStart(ap, fmt.Sprintf("agent 进程在响应 get_state 之前退出（%s）", ap.p.Exit()))
		}
		if err := s.killAgent(ap); err != nil {
			return err
		}
		return s.failStart(ap, fmt.Sprintf("agent 进程没有在 start_timeout（%s）内响应 get_state", s.cfg.Agent.StartTimeout))
	}
	if err := s.recordSession(booted); err != nil {
		return errors.Join(err, s.killAgent(ap))
	}
	timer := time.NewTimer(s.cfg.Agent.ReadyTimeout)
	defer timer.Stop()
	select {
	case <-ap.readyCh:
	case <-ap.p.Done():
		return s.failStart(ap, fmt.Sprintf("agent 进程在 bearbot-im 调用 /v1/bridge/ready 之前退出（%s）", ap.p.Exit()))
	case <-timer.C:
		ap.expected.Store(true)
		if err := ap.p.Stop(s.cfg.Daemon.TermGrace); err != nil {
			return err
		}
		return s.failStart(ap, fmt.Sprintf("bearbot-im 没有在 ready_timeout（%s）内调用 /v1/bridge/ready（它要先连接 gateway）", s.cfg.Agent.ReadyTimeout))
	case <-ctx.Done():
		err := s.stopAgent(ap, false)
		if errors.Is(err, errAlreadyExited) {
			err = s.afterExit(ap)
		}
		return errors.Join(ctx.Err(), err)
	}
	readyAt := time.Now()
	inProbation, err := s.probationAtReady(probation, readyAt)
	if err != nil {
		return errors.Join(err, s.killAgent(ap))
	}
	s.mu.Lock()
	ap.readyAt, ap.probation = readyAt, inProbation
	s.mu.Unlock()
	s.setWire(wire.Running, "")
	s.log.Info("agent ready", "pid", ap.p.PID(), "session", booted.SessionID, "probation", inProbation)
	return nil
}

func (s *Supervisor) probationAtReady(begins bool, readyAt time.Time) (bool, error) {
	if begins {
		end := readyAt.Add(s.cfg.Agent.Probation)
		return true, s.update(func(x *state.State) { x.ProbationUntil = &end })
	}
	s.mu.Lock()
	until := s.st.ProbationUntil
	s.mu.Unlock()
	if until == nil || readyAt.Before(*until) {
		return until != nil, nil
	}
	s.log.Info("probation ended while no agent process was ready; last-good moves after a continuous run", "probationUntil", *until)
	return false, s.update(func(x *state.State) { x.ProbationUntil, x.LastGoodPending = nil, false })
}

func (s *Supervisor) killAgent(ap *agentProc) error {
	ap.expected.Store(true)
	if err := ap.p.KillTree(); err != nil {
		return err
	}
	return s.afterExit(ap)
}

func (s *Supervisor) failStart(ap *agentProc, detail string) error {
	<-ap.p.Done()
	if err := s.afterExit(ap); err != nil {
		return err
	}
	exit := ap.p.Exit()
	s.log.Error("agent start failed", "pid", ap.p.PID(), "detail", detail)
	return &incident.Failure{Trigger: incident.TriggerStartFailure, Detail: detail, Exit: &exit, Stderr: ap.stderr.Lines(incidentStderrLines)}
}

var errAlreadyExited = errors.New("agent 进程已经自行退出")

func (s *Supervisor) stopAgent(ap *agentProc, preGetState bool) error {
	if ap.p.Exited() {
		return errAlreadyExited
	}
	if preGetState {
		ctx, cancel := s.rpcCtx(context.Background())
		st, err := ap.rpc.GetState(ctx, "")
		cancel()
		if err == nil {
			if err := s.recordSession(st); err != nil {
				return err
			}
		} else {
			s.log.Warn("get_state before stop failed; the last recorded session id stays", "pid", ap.p.PID(), "err", err)
		}
	}
	if ap.p.Exited() {
		return errAlreadyExited
	}
	ap.expected.Store(true)
	if err := ap.p.Stop(s.cfg.Daemon.TermGrace); err != nil {
		return err
	}
	return s.afterExit(ap)
}

func (s *Supervisor) abortAndStop(ap *agentProc) error {
	if ap.p.Exited() {
		return errAlreadyExited
	}
	go func() {
		c, cancel := s.rpcCtx(context.Background())
		defer cancel()
		if err := ap.rpc.Abort(c); err != nil {
			s.log.Info("abort before the stop did not complete", "pid", ap.p.PID(), "err", err)
		}
	}()
	return s.stopAgent(ap, true)
}

type exitRecord struct {
	At         time.Time `json:"at"`
	PID        int       `json:"pid"`
	Code       *int      `json:"code"`
	Signal     *string   `json:"signal"`
	Expected   bool      `json:"expected"`
	StderrTail string    `json:"stderrTail"`
}

func (s *Supervisor) afterExit(ap *agentProc) error {
	ap.finishOnce.Do(func() { ap.finishErr = s.finishExit(ap) })
	return ap.finishErr
}

func (s *Supervisor) finishExit(ap *agentProc) error {
	<-ap.p.Done()
	ap.rpc.Close()
	select {
	case <-ap.p.OutputDone():
	case <-time.After(time.Second):
	}
	exit, expected := ap.p.Exit(), ap.expected.Load()
	s.log.Info("agent process exited", "pid", ap.p.PID(), "exit", exit.String(), "expected", expected)
	if err := s.exitsLog.WriteRecord(exitRecord{
		At: time.Now(), PID: ap.p.PID(), Code: exit.Code, Signal: exit.Signal, Expected: expected,
		StderrTail: strings.Join(ap.stderr.Lines(lastExitStderrLines), "\n"),
	}); err != nil {
		return err
	}
	s.mu.Lock()
	if s.cur == ap {
		s.cur = nil
	}
	s.mu.Unlock()
	return s.compareClassifierAfterExit()
}

func (s *Supervisor) compareClassifierAfterExit() error {
	s.classifierMu.Lock()
	defer s.classifierMu.Unlock()
	pending, err := s.recorder.Pending()
	if err != nil {
		return err
	}
	if pending == nil {
		if s.stateCopy().ClassifierTurn != nil {
			return s.update(func(x *state.State) { x.ClassifierTurn = nil })
		}
		return nil
	}
	res, err := s.recorder.End("")
	if err != nil {
		return err
	}
	s.log.Info("classifier turn compared by the daemon", "turn", res.Turn.TurnID, "changed", res.Changed, "restored", res.Restored)
	return s.finishClassifierTurn(res, true)
}

func (s *Supervisor) finishClassifierTurn(res *classifierturn.EndResult, deliver bool) error {
	if err := s.update(func(x *state.State) {
		x.ClassifierTurn = nil
		if deliver && res.Changed {
			x.Deliver.ClassifierRestore = &state.ClassifierRestore{Restored: res.Restored, Detail: res.Detail}
		}
	}); err != nil || !res.Changed {
		return err
	}
	if err := s.classifierLog.WriteRecord(res.Record); err != nil {
		return err
	}
	s.notify(res.Detail)
	return nil
}
