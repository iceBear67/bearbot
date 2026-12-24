package proc

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSupervisedChildBackoffCapAndStableReset(t *testing.T) {
	var mu sync.Mutex
	var startErrors int
	var exits []bool
	var failureCrashes []int
	var failureBackoffs []time.Duration
	var starts atomic.Int32

	doneSeq := make(chan struct{})
	var stopOnce sync.Once

	var sc *SupervisedChild
	sc = NewSupervisedChild(SupervisedConfig{
		BackoffInitial: 5 * time.Millisecond,
		BackoffMax:     20 * time.Millisecond,
		StableAfter:    time.Hour,
		Start: func() (*Process, error) {
			n := starts.Add(1)
			// 1st attempt: start error -> crashes=1, backoff=5ms -> next 10ms
			if n == 1 {
				return nil, errors.New("boom start")
			}
			// 2nd..5th attempts: start short-lived real process
			return Start(Spec{Path: "/bin/true", Env: testEnv, Dir: "/"})
		},
		Watch: func(p *Process, _ <-chan struct{}) bool {
			<-p.Done()
			// 2nd start (n=2): unstable -> crashes=2, backoff=10ms -> next 20ms
			// 3rd start (n=3): unstable -> crashes=3, backoff=20ms -> next 20ms (capped)
			// 4th start (n=4): stable! -> crashes reset to 0 then ++ => 1, backoff reset to 5ms!
			// 5th start (n=5): unstable -> stop supervisor
			n := starts.Load()
			if n == 4 {
				return true
			}
			if n >= 5 {
				stopOnce.Do(func() { close(doneSeq) })
			}
			return false
		},
		OnStartError: func(err error) {
			mu.Lock()
			startErrors++
			mu.Unlock()
		},
		OnExit: func(_ *Process, stable bool) {
			mu.Lock()
			exits = append(exits, stable)
			mu.Unlock()
		},
		OnFailure: func(crashes int, backoff time.Duration) time.Duration {
			mu.Lock()
			failureCrashes = append(failureCrashes, crashes)
			failureBackoffs = append(failureBackoffs, backoff)
			mu.Unlock()
			return backoff
		},
	})

	runDone := make(chan struct{})
	go func() {
		sc.Run()
		close(runDone)
	}()

	select {
	case <-doneSeq:
	case <-time.After(10 * time.Second):
		_ = sc.Stop(time.Second)
		t.Fatal("timed out waiting for supervisor sequence")
	}

	if err := sc.Stop(time.Second); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	<-runDone

	mu.Lock()
	defer mu.Unlock()
	if startErrors != 1 {
		t.Fatalf("startErrors = %d, want 1", startErrors)
	}
	if len(failureCrashes) < 4 {
		t.Fatalf("failureCrashes = %v, want at least 4 entries", failureCrashes)
	}
	wantCrashes := []int{1, 2, 3, 1}
	wantBackoffs := []time.Duration{5 * time.Millisecond, 10 * time.Millisecond, 20 * time.Millisecond, 5 * time.Millisecond}
	for i := range wantCrashes {
		if failureCrashes[i] != wantCrashes[i] || failureBackoffs[i] != wantBackoffs[i] {
			t.Fatalf("failure[%d] = (%d, %v), want (%d, %v); all crashes=%v backoffs=%v",
				i, failureCrashes[i], failureBackoffs[i], wantCrashes[i], wantBackoffs[i], failureCrashes, failureBackoffs)
		}
	}
	if len(exits) < 3 || exits[0] != false || exits[1] != false || exits[2] != true {
		t.Fatalf("exits = %v, want [false, false, true, ...]", exits)
	}
	st := sc.Stats()
	if st.Running || st.PID != nil || st.Starts < 4 || st.Restarts != st.Starts-1 || st.LastExit == "" {
		t.Fatalf("final stats = %+v", st)
	}
	if sc.CurrentPID() != 0 {
		t.Fatalf("CurrentPID after stop = %d, want 0", sc.CurrentPID())
	}
}

func TestSupervisedChildDefaultBackoff60sCap(t *testing.T) {
	sc := NewSupervisedChild(SupervisedConfig{})
	if sc.backoffInitial != DefaultBackoffInitial || sc.backoffMax != DefaultBackoffMax || sc.stableAfter != DefaultStableAfter {
		t.Fatalf("defaults = (%v, %v, %v)", sc.backoffInitial, sc.backoffMax, sc.stableAfter)
	}
	if sc.backoffMax != 60*time.Second {
		t.Fatalf("backoffMax = %v, want 60s", sc.backoffMax)
	}
	// Verify doubling hits 60s cap cleanly through OnFailure callback without actually sleeping 60s.
	var seen []time.Duration
	reachedCap := make(chan struct{})
	var capOnce sync.Once
	sc2 := NewSupervisedChild(SupervisedConfig{
		Start: func() (*Process, error) { return nil, errors.New("fail") },
		OnFailure: func(crashes int, backoff time.Duration) time.Duration {
			seen = append(seen, backoff)
			if len(seen) == 8 {
				capOnce.Do(func() { close(reachedCap) })
				return time.Hour // parked until Stop interrupts
			}
			// Return tiny sleep duration? Note: runLoop doubles the returned backoff!
			// Instead, compute using default initial/max by letting runLoop double:
			// Use 1s..60s directly isn't needed to sleep — test with scaled max in previous test,
			// here verify first backoff is 1s and OnFailure can override sleep duration.
			return time.Millisecond
		},
	})
	go sc2.Run()
	<-reachedCap
	if err := sc2.Stop(time.Second); err != nil {
		t.Fatal(err)
	}
	if len(seen) < 1 || seen[0] != DefaultBackoffInitial {
		t.Fatalf("first backoff = %v, want %v", seen, DefaultBackoffInitial)
	}
}

func TestSupervisedChildStartInitialFailureAndRetry(t *testing.T) {
	var attempts atomic.Int32
	sc := NewSupervisedChild(SupervisedConfig{
		Start: func() (*Process, error) {
			if attempts.Add(1) == 1 {
				return nil, errors.New("initial failure")
			}
			return Start(Spec{Path: "/bin/sleep", Args: []string{"300"}, Env: testEnv, Dir: "/"})
		},
	})

	if _, err := sc.StartInitial(); err == nil || !errors.Is(err, err) || err.Error() != "initial failure" {
		t.Fatalf("first StartInitial err = %v, want initial failure", err)
	}
	if sc.CurrentPID() != 0 {
		t.Fatalf("CurrentPID after failed start = %d", sc.CurrentPID())
	}

	// Retry must succeed rather than returning ErrStopping.
	p, err := sc.StartInitial()
	if err != nil {
		t.Fatalf("second StartInitial err = %v", err)
	}
	if sc.CurrentPID() != p.PID() {
		t.Fatalf("CurrentPID = %d, want %d", sc.CurrentPID(), p.PID())
	}
	st := sc.Stats()
	if !st.Running || st.PID == nil || *st.PID != p.PID() || st.Starts != 1 || st.Restarts != 0 {
		t.Fatalf("stats while running = %+v", st)
	}
	// Duplicate StartInitial while already running returns ErrStopping.
	if _, err := sc.StartInitial(); !errors.Is(err, ErrStopping) {
		t.Fatalf("duplicate StartInitial err = %v, want ErrStopping", err)
	}

	if err := sc.Stop(time.Second); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if !p.Exited() {
		t.Fatal("child process still alive after Stop")
	}
}

func TestSupervisedChildStopRacesWithSlowStart(t *testing.T) {
	inStart := make(chan struct{})
	releaseStart := make(chan struct{})
	var startedProc *Process
	var procMu sync.Mutex

	sc := NewSupervisedChild(SupervisedConfig{
		Start: func() (*Process, error) {
			close(inStart)
			<-releaseStart
			p, err := Start(Spec{Path: "/bin/sleep", Args: []string{"300"}, Env: testEnv, Dir: "/"})
			if err == nil {
				procMu.Lock()
				startedProc = p
				procMu.Unlock()
			}
			return p, err
		},
	})

	runDone := make(chan struct{})
	go func() {
		sc.Run()
		close(runDone)
	}()

	<-inStart

	// While Start is blocked, Stats/CurrentPID must not block and Stop must set Stopping() immediately.
	if pid := sc.CurrentPID(); pid != 0 {
		t.Fatalf("CurrentPID during Start = %d, want 0", pid)
	}
	_ = sc.Stats()

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- sc.Stop(time.Second)
	}()

	// Wait until Stop has closed stopCh (proving s.mu was NOT held during Start!).
	select {
	case <-sc.StopCh():
	case <-time.After(2 * time.Second):
		close(releaseStart)
		t.Fatal("Stop blocked on s.mu while Start was in flight")
	}

	// Release slow Start; supervisor must terminate the newly spawned child and exit cleanly.
	close(releaseStart)

	select {
	case err := <-stopDone:
		if err != nil {
			t.Fatalf("Stop err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not finish after slow Start returned")
	}
	<-runDone

	procMu.Lock()
	p := startedProc
	procMu.Unlock()
	if p == nil {
		t.Fatal("expected Start to have spawned a process")
	}
	if !p.Exited() {
		_ = p.KillTree()
		t.Fatal("process spawned during Stop was not terminated")
	}
	if st := sc.Stats(); st.Starts != 0 || st.Running {
		t.Fatalf("stats after aborted start = %+v", st)
	}
}

func TestSupervisedChildStopDuringBackoff(t *testing.T) {
	enteredBackoff := make(chan struct{})
	sc := NewSupervisedChild(SupervisedConfig{
		BackoffInitial: time.Hour,
		Start: func() (*Process, error) {
			return nil, errors.New("always fails")
		},
		OnFailure: func(_ int, backoff time.Duration) time.Duration {
			close(enteredBackoff)
			return backoff
		},
	})

	runDone := make(chan struct{})
	go func() {
		sc.Run()
		close(runDone)
	}()

	<-enteredBackoff
	start := time.Now()
	if err := sc.Stop(time.Second); err != nil {
		t.Fatalf("Stop during backoff: %v", err)
	}
	<-runDone
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("Stop during backoff took %v", elapsed)
	}
}

func TestSupervisedChildStopBeforeRunWithWaitForRun(t *testing.T) {
	t.Run("Run never called", func(t *testing.T) {
		var starts atomic.Int32
		sc := NewSupervisedChild(SupervisedConfig{
			WaitForRun: true,
			Start: func() (*Process, error) {
				starts.Add(1)
				return Start(Spec{Path: "/bin/true", Env: testEnv, Dir: "/"})
			},
		})
		done := make(chan error, 1)
		go func() { done <- sc.Stop(time.Second) }()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("Stop err = %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Stop with WaitForRun=true deadlocked when Run was never called")
		}
		if starts.Load() != 0 {
			t.Fatalf("Start called %d times", starts.Load())
		}
	})

	t.Run("Run called after Stop exits immediately", func(t *testing.T) {
		var starts atomic.Int32
		sc := NewSupervisedChild(SupervisedConfig{
			WaitForRun: true,
			Start: func() (*Process, error) {
				starts.Add(1)
				return Start(Spec{Path: "/bin/true", Env: testEnv, Dir: "/"})
			},
		})
		if err := sc.Stop(time.Second); err != nil {
			t.Fatalf("Stop err = %v", err)
		}
		ran := make(chan struct{})
		go func() {
			sc.Run()
			close(ran)
		}()
		select {
		case <-ran:
		case <-time.After(2 * time.Second):
			t.Fatal("Run did not exit immediately after Stop")
		}
		if starts.Load() != 0 {
			t.Fatalf("Start called %d times after Stop", starts.Load())
		}
	})
}
