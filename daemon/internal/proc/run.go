package proc

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

type RunSpec struct {
	Path, Dir  string
	Args, Env  []string
	Credential *syscall.Credential
	Timeout    time.Duration
	Stdin      io.Reader
	Stdout     io.Writer
}

type Result struct {
	Command                string
	Stdout, Stderr, Output []byte
	Exit                   ExitStatus
	TimedOut               bool
	Duration               time.Duration
}

func (r *Result) OK() bool { return !r.TimedOut && r.Exit.Success() }

func (r *Result) Err() error {
	if r.OK() {
		return nil
	}
	reason := r.Exit.String()
	if r.TimedOut {
		reason = fmt.Sprintf("超过 %s 没有结束，已终止", r.Duration.Round(time.Millisecond))
	}
	if out := strings.TrimSpace(string(r.Output)); out != "" {
		return fmt.Errorf("命令 %s 失败（%s），输出：\n%s", r.Command, reason, out)
	}
	return fmt.Errorf("命令 %s 失败（%s），没有输出", r.Command, reason)
}

type lockedBuffer struct {
	mu       *sync.Mutex
	own, all *bytes.Buffer
}

func (b lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.own.Write(p)
	b.all.Write(p)
	return len(p), nil
}

const outputLinger = 2 * time.Second

func Run(ctx context.Context, spec RunSpec) (*Result, error) {
	if spec.Timeout <= 0 {
		return nil, errors.New("proc.Run: Timeout must be positive")
	}
	var mu sync.Mutex
	var stdout, stderr, all bytes.Buffer
	var out io.Writer = lockedBuffer{&mu, &stdout, &all}
	if spec.Stdout != nil {
		out = spec.Stdout
	}
	start := time.Now()
	p, err := Start(Spec{
		Path: spec.Path, Args: spec.Args, Env: spec.Env, Dir: spec.Dir, Credential: spec.Credential,
		StdinPipe: spec.Stdin != nil, Stdout: out, Stderr: lockedBuffer{&mu, &stderr, &all},
	})
	if err != nil {
		return nil, err
	}
	var stdinDone chan error
	if spec.Stdin != nil {
		stdinDone = make(chan error, 1)
		go func() {
			_, err := io.Copy(p.Stdin, spec.Stdin)
			stdinDone <- cmp.Or(err, p.CloseStdin())
		}()
	}
	timer := time.NewTimer(spec.Timeout)
	defer timer.Stop()
	var timedOut bool
	var ctxErr error
	select {
	case <-p.Done():
	case <-timer.C:
		timedOut = true
	case <-ctx.Done():
		ctxErr = ctx.Err()
	}
	if timedOut || ctxErr != nil {
		if err := p.KillTree(); err != nil {
			return nil, err
		}
	}
	linger := time.AfterFunc(outputLinger, p.closeOutputs)
	<-p.OutputDone()
	linger.Stop()
	if err := cmp.Or(p.WaitErr(), p.OutputErr()); err != nil {
		return nil, err
	}
	var stdinErr error
	if stdinDone != nil {
		stdinErr = <-stdinDone
	}
	mu.Lock()
	res := &Result{
		Command: commandLine(spec.Path, spec.Args), Stdout: bytes.Clone(stdout.Bytes()),
		Stderr: bytes.Clone(stderr.Bytes()), Output: bytes.Clone(all.Bytes()),
		Exit: p.Exit(), TimedOut: timedOut, Duration: time.Since(start),
	}
	mu.Unlock()
	if ctxErr != nil {
		return res, ctxErr
	}
	if stdinErr != nil && res.OK() {
		return res, fmt.Errorf("命令 %s 没有读完标准输入：%w", res.Command, stdinErr)
	}
	return res, nil
}

func RunChecked(ctx context.Context, spec RunSpec) (*Result, error) {
	res, err := Run(ctx, spec)
	if err != nil {
		return res, err
	}
	return res, res.Err()
}

type AttachedSpec struct {
	Path, Dir  string
	Args, Env  []string
	Credential *syscall.Credential
}

func RunAttached(spec AttachedSpec) (ExitStatus, error) {
	cmd, err := newCommand(spec.Path, spec.Args, spec.Credential, false)
	if err != nil {
		return ExitStatus{}, fmt.Errorf("启动 %s 失败：%w", spec.Path, err)
	}
	cmd.Env, cmd.Dir = append([]string{}, spec.Env...), spec.Dir
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return ExitStatus{}, fmt.Errorf("启动 %s 失败：%w", spec.Path, err)
	}
	return waitCmd(cmd)
}

func commandLine(path string, args []string) string {
	parts := make([]string, len(args)+1)
	for i := range parts {
		a := path
		if i > 0 {
			a = args[i-1]
		}
		if a == "" || strings.ContainsAny(a, " \t\n\"'\\$") {
			a = fmt.Sprintf("%q", a)
		}
		parts[i] = a
	}
	return strings.Join(parts, " ")
}
