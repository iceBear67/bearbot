package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/classifierturn"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

type Gateway interface {
	Notify(text string)
	AgentStateChanged()
	WaitConnected(ctx context.Context) error
}

type Options struct {
	Paths   layout.Paths
	Users   *layout.Users
	Config  *config.Config
	Repo    *snapshot.Repo
	Gateway Gateway
	Logger  *slog.Logger
	State   *state.State
	Console bool
	Node    string
}

type StateError struct {
	State wire.AgentState
	Op    string
}

func (e *StateError) Error() string {
	if e.Op == "" {
		return fmt.Sprintf("当前状态为 %s，不接受这个请求", e.State)
	}
	return fmt.Sprintf("当前状态为 %s，不能执行 %s", e.State, e.Op)
}

type UserError struct{ Err error }

func (e *UserError) Error() string { return e.Err.Error() }
func (e *UserError) Unwrap() error { return e.Err }

func userErr(format string, args ...any) error { return &UserError{fmt.Errorf(format, args...)} }

type Supervisor struct {
	paths     layout.Paths
	users     *layout.Users
	cfg       *config.Config
	repo      *snapshot.Repo
	gw        Gateway
	log       *slog.Logger
	console   bool
	node      string
	checker   *check.Checker
	recorder  *classifierturn.Recorder
	incidents *incident.Manager

	stderrLog, rpcLog, exitsLog, classifierLog *proc.LogWriter

	hub          *hub
	change       changeLock
	classifierMu sync.Mutex
	cmds         chan command
	rollbackCh   chan *rollbackCmd

	mu               sync.Mutex
	st               *state.State
	wire             wire.AgentState
	reason           string
	cur              *agentProc
	gen, starts      int
	listening        bool
	needLastGood     bool
	pendingRollbacks map[*pendingRollback]struct{}
	resumeWaiters    []chan opResult
	rollbacks        uint64
	onStateChange    func(wire.AgentState, string)
	onRecoveryEvent  func(string, pirpc.Event)
}

func New(o Options) *Supervisor {
	s := &Supervisor{
		paths: o.Paths, users: o.Users, cfg: o.Config, repo: o.Repo, gw: o.Gateway, log: o.Logger,
		console: o.Console, node: o.Node,
		checker:          &check.Checker{Paths: o.Paths, Users: o.Users, Config: o.Config, Node: o.Node},
		recorder:         classifierturn.New(o.Paths, o.Users),
		stderrLog:        proc.NewLogWriter(o.Paths.AgentStderrLog, 500),
		rpcLog:           proc.NewLogWriter(o.Paths.AgentRPCEventsLog, 100),
		exitsLog:         proc.NewLogWriter(o.Paths.AgentExitsLog, 100),
		classifierLog:    proc.NewLogWriter(o.Paths.AgentClassifierLog, 100),
		hub:              &hub{subs: map[*Subscription]struct{}{}},
		change:           make(changeLock, 1),
		cmds:             make(chan command, 16),
		rollbackCh:       make(chan *rollbackCmd),
		st:               o.State,
		wire:             wire.Stopped,
		needLastGood:     true,
		pendingRollbacks: map[*pendingRollback]struct{}{},
	}
	s.incidents = incident.New(&incident.Host{
		Paths: o.Paths, Users: o.Users, Config: o.Config, Repo: o.Repo, Logger: o.Logger, Node: o.Node,
		State: s.stateCopy, Update: s.update, SetWire: s.setWire, Notify: s.notify, Check: s.Check,
		LockChanges: func(ctx context.Context) (func(), error) {
			return s.change.unlock, s.change.lock(ctx)
		},
		StartAgent: s.startAgent,
		StopAgent: func(context.Context) error {
			s.mu.Lock()
			ap := s.cur
			s.mu.Unlock()
			if ap == nil {
				return nil
			}
			return s.abortAndStop(ap)
		},
		OnRecoveryEvent: s.emitRecoveryEvent,
	})
	return s
}

func (s *Supervisor) Close() error {
	return errors.Join(s.stderrLog.Close(), s.rpcLog.Close(), s.exitsLog.Close(), s.classifierLog.Close())
}

func (s *Supervisor) StderrLog() *proc.LogWriter            { return s.stderrLog }
func (s *Supervisor) RecoveryLog(id string) *proc.LogWriter { return s.incidents.RecoveryLog(id) }
func (s *Supervisor) SetOnStateChange(fn func(wire.AgentState, string)) {
	s.mu.Lock()
	s.onStateChange = fn
	s.mu.Unlock()
}

func (s *Supervisor) SetOnRecoveryEvent(fn func(incidentID string, ev pirpc.Event)) {
	s.mu.Lock()
	s.onRecoveryEvent = fn
	s.mu.Unlock()
}

func (s *Supervisor) emitRecoveryEvent(incidentID string, ev pirpc.Event) {
	s.mu.Lock()
	fn := s.onRecoveryEvent
	s.mu.Unlock()
	if fn != nil {
		fn(incidentID, ev)
	}
}

// SetStateForTest 直接设置监督器当前状态，供跨包接口测试构造指定状态；不触发状态事件与回调。
func (s *Supervisor) SetStateForTest(st wire.AgentState, reason string) {
	s.mu.Lock()
	s.wire, s.reason = st, reason
	s.mu.Unlock()
}

func (s *Supervisor) ProcessInfo() (pid *int, startedAt *time.Time, st wire.AgentState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st = s.wire
	if s.cur != nil && !s.cur.p.Exited() {
		p := s.cur.p.PID()
		t := s.cur.p.StartedAt
		pid, startedAt = &p, &t
	}
	return pid, startedAt, st
}

func (s *Supervisor) CurrentSessionID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.st.SessionID
}

func nonEmptyPtr(r string) *string {
	if r == "" {
		return nil
	}
	return &r
}

func (s *Supervisor) WireState() (wire.AgentState, *string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.wire, nonEmptyPtr(s.reason)
}

func (s *Supervisor) CurrentState() wire.AgentState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.wire
}

func (s *Supervisor) Require(op string, allowed ...wire.AgentState) error {
	_, err := s.RequireGen(op, allowed...)
	return err
}

func (s *Supervisor) RequireGen(op string, allowed ...wire.AgentState) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !slices.Contains(allowed, s.wire) {
		return 0, &StateError{State: s.wire, Op: op}
	}
	if s.cur != nil {
		return s.cur.gen, nil
	}
	return 0, nil
}

func (s *Supervisor) setWire(st wire.AgentState, reason string) {
	s.mu.Lock()
	changed := s.wire != st || s.reason != reason
	prev := s.wire
	s.wire, s.reason = st, reason
	if changed {
		// Lock order: s.mu then hub.mu (matching Subscribe).
		s.hub.publish(wire.BridgeEvent{Type: wire.EventState, State: st, Reason: nonEmptyPtr(reason)})
	}
	cb := s.onStateChange
	s.mu.Unlock()
	if changed {
		s.log.Info("agent state", "from", prev, "to", st, "reason", reason)
		s.gw.AgentStateChanged()
		if cb != nil {
			cb(st, reason)
		}
	}
}

func (s *Supervisor) update(fn func(*state.State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s.st)
	return state.Save(s.paths.StateFile, s.st)
}

func (s *Supervisor) stateCopy() *state.State {
	s.mu.Lock()
	data, err := json.Marshal(s.st)
	s.mu.Unlock()
	var out state.State
	if err == nil {
		err = json.Unmarshal(data, &out)
	}
	if err != nil {
		panic(err)
	}
	return &out
}

func (s *Supervisor) notify(text string) {
	s.log.Info("notify", "text", text)
	s.gw.Notify(text)
}

type changeLock chan struct{}

func (l changeLock) lock(ctx context.Context) error {
	select {
	case l <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (l changeLock) unlock() { <-l }

func (s *Supervisor) Status(ctx context.Context) (*wire.StatusInfo, error) {
	s.mu.Lock()
	st := s.st
	info := &wire.StatusInfo{
		State: s.wire, Reason: nonEmptyPtr(s.reason), Console: s.console, Restarts: max(s.starts-1, 0),
		ProbationUntil:  wire.TimePtr(st.ProbationUntil),
		CrashesInWindow: len(recentCrashes(st.Crashes, s.cfg.Agent.CrashWindow, time.Now())),
		SessionID:       nonEmptyPtr(st.SessionID),
	}
	if ap := s.cur; ap != nil {
		info.PID, info.StartedAt = state.Ptr(ap.p.PID()), state.Ptr(wire.Time(ap.p.StartedAt))
	}
	running := st.RunningSnapshot
	if pa := st.PendingApply; pa != nil {
		info.PendingApply = &wire.PendingApplyInfo{Snapshot: pa.Snapshot, Summary: pa.Summary}
	}
	if oi := st.OpenIncident; oi != nil {
		info.Incident = &wire.IncidentInfo{ID: oi.ID, Trigger: oi.Trigger, Attempts: oi.Attempts}
	}
	if m := st.Maintenance; m != nil {
		info.Maintenance = &wire.MaintenanceInfo{Reason: m.Reason, IncidentID: m.IncidentID, Since: wire.Time(m.Since)}
	}
	if r := st.Rollback; r != nil {
		info.Rollback = &wire.RollbackInfo{ID: r.ID, Target: r.Target, Notified: r.Notified}
	}
	s.mu.Unlock()

	if running != "" {
		name, err := s.repo.NameOf(ctx, running)
		if err != nil {
			return nil, err
		}
		info.RunningSnapshot = &name
	}
	if commit, ok, err := s.repo.LastGood(ctx); err != nil {
		return nil, err
	} else if ok {
		name, err := s.repo.NameOf(ctx, commit)
		if err != nil {
			return nil, err
		}
		info.LastGood = &name
	}
	return info, nil
}

func recentCrashes(crashes []time.Time, window time.Duration, now time.Time) []time.Time {
	var out []time.Time
	for _, c := range crashes {
		if now.Sub(c) <= window {
			out = append(out, c)
		}
	}
	return out
}

const (
	subscriptionBuffer = 1024
	backlogLimit       = 500
)

type hub struct {
	mu      sync.Mutex
	subs    map[*Subscription]struct{}
	gen     int
	backlog []wire.BridgeEvent
}

type hubItem struct {
	ev  wire.BridgeEvent
	ack chan error
}

type Subscription struct {
	gen  int
	ch   chan hubItem
	gone chan struct{}
	once sync.Once
}

func (s *Subscription) drop() { s.once.Do(func() { close(s.gone) }) }

func (h *hub) setGen(gen int) {
	h.mu.Lock()
	h.gen, h.backlog = gen, nil
	h.mu.Unlock()
}

func (h *hub) send(sub *Subscription, it hubItem) bool {
	select {
	case sub.ch <- it:
		return true
	default:
		sub.drop()
		delete(h.subs, sub)
		return false
	}
}

func (h *hub) subscribe(initial wire.BridgeEvent) *Subscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	sub := &Subscription{gen: h.gen, ch: make(chan hubItem, subscriptionBuffer), gone: make(chan struct{})}
	h.subs[sub] = struct{}{}
	h.send(sub, hubItem{ev: initial})
	for _, ev := range h.backlog {
		h.send(sub, hubItem{ev: ev})
	}
	h.backlog = nil
	return sub
}

func (h *hub) unsubscribe(sub *Subscription) {
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
	sub.drop()
}

func (h *hub) publish(ev wire.BridgeEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs {
		h.send(sub, hubItem{ev: ev})
	}
}

func (h *hub) extensionError(gen int, ev wire.BridgeEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if gen != h.gen {
		return
	}
	delivered := false
	for sub := range h.subs {
		if sub.gen == gen && h.send(sub, hubItem{ev: ev}) {
			delivered = true
		}
	}
	if !delivered && len(h.backlog) < backlogLimit {
		h.backlog = append(h.backlog, ev)
	}
}

func (h *hub) pushIncident(gen int, ev wire.BridgeEvent) bool {
	h.mu.Lock()
	var acks []chan error
	for sub := range h.subs {
		if sub.gen == gen {
			ack := make(chan error, 1)
			if h.send(sub, hubItem{ev: ev, ack: ack}) {
				acks = append(acks, ack)
			}
		}
	}
	h.mu.Unlock()
	ok := false
	timeout := time.NewTimer(10 * time.Second)
	defer timeout.Stop()
	for _, ack := range acks {
		select {
		case err := <-ack:
			ok = ok || err == nil
		case <-timeout.C:
			return ok
		}
	}
	return ok
}

func (s *Supervisor) Subscribe() (*Subscription, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.wire.AgentProcessExists() {
		return nil, &StateError{State: s.wire}
	}
	return s.hub.subscribe(wire.BridgeEvent{Type: wire.EventState, State: s.wire, Reason: nonEmptyPtr(s.reason)}), nil
}

func (s *Supervisor) Unsubscribe(sub *Subscription) { s.hub.unsubscribe(sub) }

func (sub *Subscription) Next(ctx context.Context) (wire.BridgeEvent, func(error), bool) {
	select {
	case it := <-sub.ch:
		return it.ev, func(err error) {
			if it.ack != nil {
				it.ack <- err
			}
		}, true
	case <-sub.gone:
		return wire.BridgeEvent{}, nil, false
	case <-ctx.Done():
		return wire.BridgeEvent{}, nil, false
	}
}
