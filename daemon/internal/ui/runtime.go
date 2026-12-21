package ui

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
)

const (
	uiBackoffInitial = time.Second
	uiBackoffMax     = 60 * time.Second
	uiStableAfter    = 60 * time.Second
	uiLogRingLines   = 500
)

type RuntimeOptions struct {
	Paths  layout.Paths
	Users  *layout.Users
	Config *config.Config
	Logger *slog.Logger
}

type RuntimeInfo struct {
	Enabled   bool       `json:"enabled"`
	Running   bool       `json:"running"`
	PID       *int       `json:"pid,omitempty"`
	StartedAt *time.Time `json:"startedAt,omitempty"`
	Starts    int        `json:"starts"`
	Restarts  int        `json:"restarts"`
	LastExit  string     `json:"lastExit,omitempty"`
	Listen    string     `json:"listen"`
	BaseURL   string     `json:"baseUrl"`
	Passkey   bool       `json:"passkey"`
}

type Runtime struct {
	paths layout.Paths
	users *layout.Users
	cfg   *config.Config
	log   *slog.Logger
	ulog  *proc.LogWriter

	mu       sync.Mutex
	started  bool
	stopped  bool
	starts   int
	restarts int
	lastExit string
	process  *proc.Process
	stopCh   chan struct{}
	doneCh   chan struct{}
	stopOnce sync.Once
	stopErr  error
}

func NewRuntime(opts RuntimeOptions) (*Runtime, error) {
	if opts.Paths.Root == "" || opts.Paths.UILog == "" {
		return nil, errors.New("Web UI 运行时的路径配置不完整")
	}
	if opts.Users == nil {
		return nil, errors.New("Web UI 运行时缺少用户信息")
	}
	if opts.Config == nil {
		return nil, errors.New("Web UI 运行时缺少配置")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Runtime{
		paths:  opts.Paths,
		users:  opts.Users,
		cfg:    opts.Config,
		log:    opts.Logger,
		ulog:   proc.NewLogWriter(opts.Paths.UILog, uiLogRingLines),
		stopCh: make(chan struct{}),
	}, nil
}

func (r *Runtime) Enabled() bool        { return r.cfg.UI.Enabled }
func (r *Runtime) Log() *proc.LogWriter { return r.ulog }

func (r *Runtime) CurrentPID() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.process != nil && !r.process.Exited() {
		return r.process.PID()
	}
	return 0
}

func (r *Runtime) Info() RuntimeInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	info := RuntimeInfo{
		Enabled:  r.cfg.UI.Enabled,
		Starts:   r.starts,
		Restarts: r.restarts,
		LastExit: r.lastExit,
		Listen:   r.cfg.UI.Listen,
		BaseURL:  r.cfg.UI.BaseURL,
		Passkey:  r.cfg.UI.Passkey,
	}
	if r.process != nil && !r.process.Exited() {
		pid, started := r.process.PID(), r.process.StartedAt
		info.Running, info.PID, info.StartedAt = true, &pid, &started
	}
	return info
}

func (r *Runtime) Start(_ context.Context) error {
	if !r.cfg.UI.Enabled {
		return nil
	}
	if err := r.users.ValidateUI(); err != nil {
		return err
	}
	binInfo, err := os.Stat(r.paths.UIBin)
	if err != nil {
		return fmt.Errorf("找不到 bearbot-ui 可执行文件 %s：%w", r.paths.UIBin, err)
	}
	if !binInfo.Mode().IsRegular() || binInfo.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s 不是可执行的 bearbot-ui 文件", r.paths.UIBin)
	}
	r.mu.Lock()
	if r.started || r.stopped {
		r.mu.Unlock()
		return errors.New("Web UI 运行时已启动或已停止")
	}
	r.started = true
	r.doneCh = make(chan struct{})
	r.mu.Unlock()

	p, err := r.startChild()
	if err != nil {
		r.mu.Lock()
		close(r.doneCh)
		r.doneCh = nil
		r.mu.Unlock()
		return err
	}
	go r.supervise(p)
	return nil
}

func (r *Runtime) startChild() (*proc.Process, error) {
	fmt.Fprintf(r.ulog, "=== bearbot-ui 启动于 %s ===\n", time.Now().Format(time.RFC3339))
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped {
		return nil, errors.New("bearbotd 正在停止 Web UI")
	}
	args := []string{
		"--ctl-sock", r.paths.UICtlSock,
		"--listen", r.cfg.UI.Listen,
		"--base-url", r.cfg.UI.BaseURL,
		"--session-ttl", r.cfg.UI.SessionTTL.String(),
	}
	p, err := proc.Start(proc.Spec{
		Path:           r.paths.UIBin,
		Args:           args,
		Env:            r.paths.RootEnv(),
		Dir:            r.paths.Root,
		Credential:     r.users.Credential(r.users.UI),
		Stdout:         r.ulog,
		StderrToStdout: true,
	})
	if err != nil {
		return nil, fmt.Errorf("启动 bearbot-ui 失败：%w", err)
	}
	r.process = p
	r.starts++
	if r.starts > 1 {
		r.restarts++
	}
	r.log.Info("bearbot-ui started", "pid", p.PID(), "listen", r.cfg.UI.Listen, "baseUrl", r.cfg.UI.BaseURL)
	return p, nil
}

func (r *Runtime) supervise(p *proc.Process) {
	defer close(r.doneCh)
	backoff := uiBackoffInitial
	for {
		select {
		case <-r.stopCh:
			r.stopChild(p)
			return
		case <-p.Done():
		}
		exit := p.Exit()
		ran := time.Since(p.StartedAt)
		r.mu.Lock()
		r.lastExit = exit.String()
		if r.process == p {
			r.process = nil
		}
		stopped := r.stopped
		r.mu.Unlock()
		if stopped {
			return
		}
		r.log.Error("bearbot-ui exited unexpectedly", "pid", p.PID(), "exit", exit.String(), "ran", ran.Round(time.Millisecond).String())
		if ran >= uiStableAfter {
			backoff = uiBackoffInitial
		}
		timer := time.NewTimer(backoff)
		select {
		case <-r.stopCh:
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, uiBackoffMax)
		next, err := r.startChild()
		if err != nil {
			if r.isStopping() {
				return
			}
			r.log.Error("restart bearbot-ui failed", "err", err)
			// Keep waiting with backoff on next iteration by creating a closed wait loop
			for {
				t2 := time.NewTimer(backoff)
				select {
				case <-r.stopCh:
					t2.Stop()
					return
				case <-t2.C:
				}
				backoff = min(backoff*2, uiBackoffMax)
				next, err = r.startChild()
				if err == nil {
					break
				}
				if r.isStopping() {
					return
				}
				r.log.Error("restart bearbot-ui failed", "err", err)
			}
		}
		p = next
	}
}

func (r *Runtime) isStopping() bool {
	select {
	case <-r.stopCh:
		return true
	default:
		return false
	}
}

func (r *Runtime) termGrace() time.Duration {
	if r.cfg != nil && r.cfg.Daemon.TermGrace > 0 {
		return r.cfg.Daemon.TermGrace
	}
	return 10 * time.Second
}

func (r *Runtime) stopChild(p *proc.Process) {
	if p == nil || p.Exited() {
		return
	}
	if err := p.Terminate(r.termGrace()); err != nil {
		r.log.Error("terminate bearbot-ui", "pid", p.PID(), "err", err)
	} else {
		r.log.Info("bearbot-ui stopped", "pid", p.PID())
	}
	r.mu.Lock()
	if r.process == p {
		r.process = nil
	}
	r.mu.Unlock()
}

func (r *Runtime) Stop() error {
	r.stopOnce.Do(func() {
		r.mu.Lock()
		r.stopped = true
		close(r.stopCh)
		done := r.doneCh
		p := r.process
		r.mu.Unlock()
		if done != nil {
			<-done
		} else if p != nil {
			r.stopChild(p)
		}
		r.stopErr = r.ulog.Close()
	})
	return r.stopErr
}
