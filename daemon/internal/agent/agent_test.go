package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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

// TestSubscribeSeesTheNewestState (contracts 6 GET /v1/bridge/events): an events connection opened while the state
// changes starts with the new state or receives the change, so its last state record is always the current state.
// The supervisor and its gateway link are real; the gateway is not started (AgentStateChanged only queues the
// agent.state request).
func TestSubscribeSeesTheNewestState(t *testing.T) {
	e := testenv.New(t)
	u := e.Users(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{Paths: e.Paths, Users: u, Config: cfg, Gateway: gw, Logger: log, State: state.New()})
	defer s.Close()
	for i := range 200000 {
		s.setWire(wire.Running, "")
		var sub *Subscription
		var subErr error
		var wg sync.WaitGroup
		wg.Go(func() { sub, subErr = s.Subscribe() })
		wg.Go(func() { s.setWire(wire.Draining, "应用") })
		wg.Wait()
		if subErr != nil {
			t.Fatal(subErr)
		}
		var last wire.AgentState
		for drained := false; !drained; {
			select {
			case it := <-sub.ch:
				if it.ev.Type == wire.EventState {
					last = it.ev.State
				}
			default:
				drained = true
			}
		}
		s.Unsubscribe(sub)
		if last != wire.Draining {
			t.Fatalf("round %d: the last state record of the new events connection is %q, the state is draining", i, last)
		}
	}
}

func TestExitedProcessNotMarkedExpectedOnStopOrRollback(t *testing.T) {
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
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{Paths: e.Paths, Users: u, Config: cfg, Gateway: gw, Logger: log, State: state.New()})
	defer s.Close()

	p, err := proc.Start(proc.Spec{
		Path:      "/bin/sh",
		Args:      []string{"-c", "exit 1"},
		Dir:       e.Paths.WorkspaceDir,
		StdinPipe: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	<-p.Done()

	ap := &agentProc{
		s:        s,
		gen:      1,
		p:        p,
		rpc:      pirpc.New(p.Stdin, p.Stdout, pirpc.Options{}),
		stderr:   proc.NewRing(10),
		readyCh:  make(chan struct{}),
		activity: make(chan struct{}, 1),
	}
	if err := s.stopAgent(ap, false); !errors.Is(err, errAlreadyExited) {
		t.Fatalf("stopAgent on exited process = %v, want errAlreadyExited", err)
	}
	if ap.expected.Load() {
		t.Fatal("ap.expected was set to true for an already-exited process")
	}

	s.mu.Lock()
	s.cur = ap
	s.wire = wire.Running
	s.mu.Unlock()

	if _, err := s.unexpectedExit(ap, "", nil); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(e.Paths.AgentExitsLog)
	if err != nil {
		t.Fatal(err)
	}
	var rec exitRecord
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(data))), &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Expected {
		t.Fatalf("exits.jsonl recorded expected=true: %+v", rec)
	}
	if st := s.stateCopy(); st.Deliver.LastExit == nil || len(st.Crashes) != 1 {
		t.Fatalf("unexpected exit not recorded: lastExit=%v crashes=%v", st.Deliver.LastExit, st.Crashes)
	}

	// Test monitor when ap.p.Done() and rollbackCh are ready concurrently.
	p2, err := proc.Start(proc.Spec{
		Path:      "/bin/sh",
		Args:      []string{"-c", "exit 1"},
		Dir:       e.Paths.WorkspaceDir,
		StdinPipe: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	<-p2.Done()
	ap2 := &agentProc{
		s:        s,
		gen:      2,
		p:        p2,
		rpc:      pirpc.New(p2.Stdin, p2.Stdout, pirpc.Options{}),
		stderr:   proc.NewRing(10),
		readyCh:  make(chan struct{}),
		activity: make(chan struct{}, 1),
		readyAt:  time.Now(),
	}
	s.mu.Lock()
	s.cur = ap2
	s.wire = wire.Running
	s.mu.Unlock()

	rb := &rollbackCmd{reply: make(chan opResult, 1)}
	doneMon := make(chan struct{})
	go func() {
		defer close(doneMon)
		step, err := s.monitor(context.Background())
		if err != nil {
			t.Errorf("monitor err = %v", err)
			return
		}
		if _, ok := step.(startStep); !ok {
			t.Errorf("monitor step = %T, want startStep", step)
		}
	}()
	select {
	case s.rollbackCh <- rb:
		res := <-rb.reply
		if res.err == nil {
			t.Fatal("rollback succeeded on exited process, want error")
		}
	case <-doneMon:
	}
	<-doneMon
	if ap2.expected.Load() {
		t.Fatal("ap2.expected was set to true")
	}
}

func TestSnapshotRestoreEmptyPaths(t *testing.T) {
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
	repo, err := snapshot.Open(e.Paths, u, cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	extDir := filepath.Join(e.Paths.WorkspaceDir, ".pi", "extensions")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	extFile := filepath.Join(extDir, "ext.ts")
	if err := os.WriteFile(extFile, []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Init(ctx); err != nil {
		t.Fatal(err)
	}

	// Modify ext.ts and add extra.ts after init.
	if err := os.WriteFile(extFile, []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	extraFile := filepath.Join(extDir, "extra.ts")
	if err := os.WriteFile(extraFile, []byte("extra\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.DiscardHandler)
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{Paths: e.Paths, Users: u, Config: cfg, Repo: repo, Gateway: gw, Logger: log, State: state.New()})
	defer s.Close()

	s.mu.Lock()
	s.wire = wire.Running
	s.cur = &agentProc{gen: 1}
	s.mu.Unlock()

	// 1. Explicit empty paths []string{} must restore nothing.
	res, err := s.SnapshotRestore(ctx, snapshot.InitTag, []string{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Restored) != 0 {
		t.Fatalf("restored = %v, want empty", res.Restored)
	}
	gotExt, _ := os.ReadFile(extFile)
	gotExtra, _ := os.ReadFile(extraFile)
	if string(gotExt) != "v2\n" || string(gotExtra) != "extra\n" {
		t.Fatalf("empty paths modified files: ext=%q extra=%q", gotExt, gotExtra)
	}

	// 2. Specific path restores only that path.
	res2, err := s.SnapshotRestore(ctx, snapshot.InitTag, []string{"workspace/.pi/extensions/ext.ts"})
	if err != nil {
		t.Fatal(err)
	}
	if len(res2.Restored) != 1 {
		t.Fatalf("restored = %v, want 1 file", res2.Restored)
	}
	gotExt, _ = os.ReadFile(extFile)
	if string(gotExt) != "v1\n" {
		t.Fatalf("ext = %q, want v1", gotExt)
	}
	if _, err := os.Stat(extraFile); err != nil {
		t.Fatalf("extra.ts should still exist: %v", err)
	}

	// 3. Nil paths restores all restart-effective paths, removing extra.ts.
	res3, err := s.SnapshotRestore(ctx, snapshot.InitTag, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res3.Restored) != 1 {
		t.Fatalf("restored = %v, want 1 file", res3.Restored)
	}
	if _, err := os.Stat(extraFile); !os.IsNotExist(err) {
		t.Fatalf("extra.ts should be removed, stat err = %v", err)
	}
}

func TestClassifierTurnStartLateRequestRejected(t *testing.T) {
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
	if err := os.WriteFile(e.Paths.ClassifierMD, []byte("initial rules\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{Paths: e.Paths, Users: u, Config: cfg, Gateway: gw, Logger: log, State: state.New()})
	defer s.Close()

	p1, err := proc.Start(proc.Spec{Path: "/bin/sh", Args: []string{"-c", "sleep 5"}, Dir: e.Paths.WorkspaceDir, StdinPipe: true})
	if err != nil {
		t.Fatal(err)
	}
	ap1 := &agentProc{
		s: s, gen: 1, p: p1, rpc: pirpc.New(p1.Stdin, p1.Stdout, pirpc.Options{}),
		stderr: proc.NewRing(10), readyCh: make(chan struct{}), activity: make(chan struct{}, 1),
	}
	s.mu.Lock()
	s.cur = ap1
	s.wire = wire.Running
	s.mu.Unlock()

	gen1, err := s.RequireGen("", AgentStates...)
	if err != nil || gen1 != 1 {
		t.Fatalf("RequireGen = %d, %v", gen1, err)
	}

	// Process 1 exits and finishExit clears s.cur.
	_ = p1.Stop(time.Second)
	if err := s.afterExit(ap1); err != nil {
		t.Fatal(err)
	}

	// Late request from gen1 must be rejected with ConflictError without writing pending turn.
	if _, err := s.ClassifierTurnStart(gen1, "turn-late", []string{"u1"}); err == nil {
		t.Fatal("late ClassifierTurnStart succeeded, want error")
	} else if varErr := (*ConflictError)(nil); !errors.As(err, &varErr) {
		t.Fatalf("late ClassifierTurnStart err = %T (%v), want *ConflictError", err, err)
	}
	if pending, err := s.recorder.Pending(); err != nil || pending != nil {
		t.Fatalf("pending = %+v, %v; want nil", pending, err)
	}
	if st := s.stateCopy(); st.ClassifierTurn != nil {
		t.Fatalf("state.ClassifierTurn = %+v, want nil", st.ClassifierTurn)
	}

	// Start process 2 (gen 2).
	p2, err := proc.Start(proc.Spec{Path: "/bin/sh", Args: []string{"-c", "sleep 5"}, Dir: e.Paths.WorkspaceDir, StdinPipe: true})
	if err != nil {
		t.Fatal(err)
	}
	defer p2.Stop(time.Second)
	ap2 := &agentProc{
		s: s, gen: 2, p: p2, rpc: pirpc.New(p2.Stdin, p2.Stdout, pirpc.Options{}),
		stderr: proc.NewRing(10), readyCh: make(chan struct{}), activity: make(chan struct{}, 1),
	}
	s.mu.Lock()
	s.cur = ap2
	s.wire = wire.Running
	s.mu.Unlock()

	gen2, err := s.RequireGen("", AgentStates...)
	if err != nil || gen2 != 2 {
		t.Fatalf("RequireGen = %d, %v", gen2, err)
	}
	if _, err := s.ClassifierTurnStart(gen2, "turn-new", []string{"u2"}); err != nil {
		t.Fatalf("gen2 ClassifierTurnStart = %v", err)
	}
	// Late ClassifierTurnEnd from gen1 must also be rejected.
	if _, err := s.ClassifierTurnEnd(gen1, "turn-new"); err == nil {
		t.Fatal("late ClassifierTurnEnd succeeded, want error")
	}
	if _, err := s.ClassifierTurnEnd(gen2, "turn-new"); err != nil {
		t.Fatalf("gen2 ClassifierTurnEnd = %v", err)
	}
}
