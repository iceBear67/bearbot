package proc

import (
	"errors"
	"sync"
	"time"
)

const (
	DefaultBackoffInitial = time.Second
	DefaultBackoffMax     = 60 * time.Second
	DefaultStableAfter    = 60 * time.Second
)

// ErrStopping is returned when a SupervisedChild start is attempted after Stop has begun.
var ErrStopping = errors.New("进程监督器正在停止")

// SupervisedStats snapshots the live status and counters of a SupervisedChild.
type SupervisedStats struct {
	Running   bool
	PID       *int
	StartedAt *time.Time
	Starts    int
	Restarts  int
	Crashes   int
	LastExit  string
}

// SupervisedConfig configures a SupervisedChild restart supervisor.
type SupervisedConfig struct {
	BackoffInitial time.Duration
	BackoffMax     time.Duration
	StableAfter    time.Duration
	// WaitForRun is kept for caller compatibility; Stop() waits for Run()/StartInitial() whenever started
	// and returns without blocking if Run() was never entered, while any later Run() exits immediately.
	WaitForRun bool

	// Start launches one instance of the child process. Called while holding no internal lock
	// except serialized by the supervisor loop (stopping is checked under lock before/after).
	Start func() (*Process, error)

	// Watch observes a running process until it exits or stopCh closes and reports whether the run was stable.
	// If nil, waits for p.Done() and treats time.Since(p.StartedAt) >= StableAfter as stable.
	Watch func(p *Process, stopCh <-chan struct{}) (stable bool)

	OnStartError func(err error)
	OnExit       func(p *Process, stable bool)
	// OnFailure is called before sleeping after a start failure or unexpected exit.
	// It receives consecutive crashes since the last stable run and the current backoff,
	// and returns the backoff duration to sleep.
	OnFailure func(crashes int, backoff time.Duration) time.Duration
}

// SupervisedChild supervises a child *Process with 1s-60s exponential backoff and restart metrics.
type SupervisedChild struct {
	cfg            SupervisedConfig
	backoffInitial time.Duration
	backoffMax     time.Duration
	stableAfter    time.Duration

	startMu sync.Mutex

	mu          sync.Mutex
	started     bool
	stopped     bool
	stopGrace   time.Duration
	stopTermErr error
	process     *Process
	starts      int
	restarts    int
	crashes     int
	lastExit    string

	stopOnce sync.Once
	stopCh   chan struct{}
	doneCh   chan struct{}
}

// NewSupervisedChild creates a SupervisedChild with defaulted backoff/stability durations.
func NewSupervisedChild(cfg SupervisedConfig) *SupervisedChild {
	s := &SupervisedChild{
		cfg:            cfg,
		backoffInitial: cfg.BackoffInitial,
		backoffMax:     cfg.BackoffMax,
		stableAfter:    cfg.StableAfter,
		stopCh:         make(chan struct{}),
	}
	if s.backoffInitial <= 0 {
		s.backoffInitial = DefaultBackoffInitial
	}
	if s.backoffMax <= 0 {
		s.backoffMax = DefaultBackoffMax
	}
	if s.stableAfter <= 0 {
		s.stableAfter = DefaultStableAfter
	}
	return s
}

// StopCh returns the channel closed when Stop is initiated.
func (s *SupervisedChild) StopCh() <-chan struct{} { return s.stopCh }

// Stopping reports whether Stop has been initiated.
func (s *SupervisedChild) Stopping() bool {
	select {
	case <-s.stopCh:
		return true
	default:
		return false
	}
}

// CurrentPID returns the running child PID, or 0 if not running.
func (s *SupervisedChild) CurrentPID() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.process != nil && !s.process.Exited() {
		return s.process.PID()
	}
	return 0
}

// Stats returns a snapshot of the supervisor's running status and metrics.
func (s *SupervisedChild) Stats() SupervisedStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := SupervisedStats{
		Starts:   s.starts,
		Restarts: s.restarts,
		Crashes:  s.crashes,
		LastExit: s.lastExit,
	}
	if s.process != nil && !s.process.Exited() {
		pid, started := s.process.PID(), s.process.StartedAt
		st.Running, st.PID, st.StartedAt = true, &pid, &started
	}
	return st
}

// StartInitial starts the first child synchronously and launches the background supervision loop.
// If the first start fails, the error is returned and no background goroutine is left running.
func (s *SupervisedChild) StartInitial() (*Process, error) {
	s.mu.Lock()
	if s.started || s.stopped {
		s.mu.Unlock()
		return nil, ErrStopping
	}
	s.started = true
	done := make(chan struct{})
	s.doneCh = done
	s.mu.Unlock()

	p, err := s.startChild()
	if err != nil {
		s.mu.Lock()
		close(done)
		if s.doneCh == done {
			s.doneCh = nil
		}
		s.started = false
		s.mu.Unlock()
		return nil, err
	}
	go s.runLoop(p, done)
	return p, nil
}

// Run runs the supervision loop synchronously until Stop is called.
func (s *SupervisedChild) Run() {
	s.mu.Lock()
	if s.stopped || s.started {
		s.mu.Unlock()
		return
	}
	s.started = true
	done := make(chan struct{})
	s.doneCh = done
	s.mu.Unlock()
	s.runLoop(nil, done)
}

func (s *SupervisedChild) startChild() (*Process, error) {
	s.startMu.Lock()
	defer s.startMu.Unlock()

	s.mu.Lock()
	if s.stopped || s.Stopping() {
		s.mu.Unlock()
		return nil, ErrStopping
	}
	s.mu.Unlock()

	p, err := s.cfg.Start()
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	if s.stopped || s.Stopping() {
		grace := s.stopGrace
		s.mu.Unlock()
		if p != nil && !p.Exited() {
			if terr := p.Terminate(grace); terr != nil {
				s.mu.Lock()
				s.stopTermErr = errors.Join(s.stopTermErr, terr)
				s.mu.Unlock()
			}
		}
		return nil, ErrStopping
	}
	s.process = p
	s.starts++
	if s.starts > 1 {
		s.restarts++
	}
	s.mu.Unlock()
	return p, nil
}

func (s *SupervisedChild) runLoop(initial *Process, done chan struct{}) {
	defer close(done)
	backoff := s.backoffInitial
	for {
		var (
			p   *Process
			err error
		)
		if initial != nil {
			p = initial
			initial = nil
		} else {
			p, err = s.startChild()
			if errors.Is(err, ErrStopping) {
				return
			}
		}

		stable := false
		if err != nil {
			if s.cfg.OnStartError != nil {
				s.cfg.OnStartError(err)
			}
		} else {
			if s.cfg.Watch != nil {
				stable = s.cfg.Watch(p, s.stopCh)
			} else {
				<-p.Done()
				stable = time.Since(p.StartedAt) >= s.stableAfter
			}
			exit := p.Exit()
			s.mu.Lock()
			s.lastExit = exit.String()
			if s.process == p {
				s.process = nil
			}
			stopped := s.stopped
			s.mu.Unlock()
			if stopped || s.Stopping() {
				return
			}
			if s.cfg.OnExit != nil {
				s.cfg.OnExit(p, stable)
			}
		}

		s.mu.Lock()
		if stable {
			s.crashes = 0
			backoff = s.backoffInitial
		}
		s.crashes++
		crashes := s.crashes
		s.mu.Unlock()

		if s.cfg.OnFailure != nil {
			backoff = s.cfg.OnFailure(crashes, backoff)
		}

		t := time.NewTimer(backoff)
		select {
		case <-s.stopCh:
			t.Stop()
			return
		case <-t.C:
		}
		backoff = min(backoff*2, s.backoffMax)
	}
}

// Stop signals the supervisor to exit, terminates any running child with grace, and waits for the loop to exit.
func (s *SupervisedChild) Stop(grace time.Duration) error {
	s.mu.Lock()
	s.stopped = true
	if s.stopGrace == 0 {
		s.stopGrace = grace
	}
	s.stopOnce.Do(func() { close(s.stopCh) })
	p := s.process
	done := s.doneCh
	s.mu.Unlock()

	var err error
	if p != nil && !p.Exited() {
		err = p.Terminate(grace)
	}
	if done != nil {
		<-done
	}
	s.mu.Lock()
	termErr := s.stopTermErr
	s.mu.Unlock()
	return errors.Join(err, termErr)
}
