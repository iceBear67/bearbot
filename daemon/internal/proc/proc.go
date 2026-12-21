package proc

import (
	"cmp"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type Spec struct {
	Path, Dir      string
	Args, Env      []string
	Credential     *syscall.Credential
	ExtraFiles     []*os.File
	StdinPipe      bool
	Stdout, Stderr io.Writer
	StderrToStdout bool
}

type ExitStatus struct {
	Code   *int    `json:"code"`
	Signal *string `json:"signal"`
}

const HelperCommand = "__spawn"

var dropCaps = []int{unix.CAP_NET_ADMIN, unix.CAP_NET_RAW, unix.CAP_SYS_ADMIN, unix.CAP_SYS_PTRACE, unix.CAP_SYS_RAWIO}

func RunHelper(args []string) error {
	sep := slices.Index(args, "--")
	if sep < 0 {
		return fmt.Errorf("%s：参数格式为 <uid> <gid> [groups...] -- <path> [args...]，缺少 --", HelperCommand)
	}
	if sep < 2 {
		return fmt.Errorf("%s：缺少 uid 或 gid", HelperCommand)
	}
	ids := make([]int, sep)
	for i, a := range args[:sep] {
		label := "附加组"
		if i == 0 {
			label = "uid"
		} else if i == 1 {
			label = "gid"
		}
		v, err := strconv.ParseUint(a, 10, 32)
		if err != nil {
			return fmt.Errorf("%s：无效的 %s %q：%w", HelperCommand, label, a, err)
		}
		ids[i] = int(v)
	}
	target := args[sep+1:]
	if len(target) == 0 {
		return fmt.Errorf("%s：缺少要执行的命令", HelperCommand)
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	for _, c := range dropCaps {
		if err := unix.Prctl(unix.PR_CAPBSET_DROP, uintptr(c), 0, 0, 0); err != nil && !errors.Is(err, unix.EINVAL) {
			return fmt.Errorf("%s：从 Bounding 集合移除 capability %d 失败：%w", HelperCommand, c, err)
		}
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	for _, step := range []struct {
		msg string
		fn  func() error
	}{
		{"设置附加组", func() error { return syscall.Setgroups(ids[2:]) }},
		{fmt.Sprintf("设置 gid %d", ids[1]), func() error { return syscall.Setgid(ids[1]) }},
		{fmt.Sprintf("设置 uid %d", ids[0]), func() error { return syscall.Setuid(ids[0]) }},
		{"清空 Permitted/Effective 能力集合", func() error { return unix.Capset(&header, &data[0]) }},
		{"清空 Ambient 能力集合", func() error { return unix.Prctl(unix.PR_CAP_AMBIENT, unix.PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) }},
		{"执行 " + target[0], func() error { return syscall.Exec(target[0], target, os.Environ()) }},
	} {
		if err := step.fn(); err != nil {
			return fmt.Errorf("%s：%s失败：%w", HelperCommand, step.msg, err)
		}
	}
	return nil
}

func helperArgs(cred *syscall.Credential, path string, args []string) []string {
	out := make([]string, 0, 5+len(cred.Groups)+len(args))
	out = append(out, HelperCommand, strconv.FormatUint(uint64(cred.Uid), 10), strconv.FormatUint(uint64(cred.Gid), 10))
	for _, g := range cred.Groups {
		out = append(out, strconv.FormatUint(uint64(g), 10))
	}
	return append(append(out, "--", path), args...)
}

func newCommand(path string, args []string, cred *syscall.Credential, setsid bool) (*exec.Cmd, error) {
	if os.Geteuid() == 0 && cred != nil {
		self, err := os.Executable()
		if err != nil {
			return nil, fmt.Errorf("找不到 bearbotd 自身的可执行文件：%w", err)
		}
		cmd := exec.Command(self, helperArgs(cred, path, args)...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: setsid}
		return cmd, nil
	}
	cmd := exec.Command(path, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: setsid, Credential: cred}
	return cmd, nil
}

func (s ExitStatus) String() string {
	switch {
	case s.Code != nil:
		return fmt.Sprintf("退出码 %d", *s.Code)
	case s.Signal != nil:
		return "信号 " + *s.Signal
	default:
		return "未知的退出状态"
	}
}

func (s ExitStatus) Success() bool { return s.Code != nil && *s.Code == 0 }

func waitCmd(cmd *exec.Cmd) (ExitStatus, error) {
	err := cmd.Wait()
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		return ExitStatus{}, err
	}
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok {
		if ws.Signaled() {
			name := cmp.Or(unix.SignalName(ws.Signal()), fmt.Sprintf("signal %d", int(ws.Signal())))
			return ExitStatus{Signal: &name}, nil
		}
		code := ws.ExitStatus()
		return ExitStatus{Code: &code}, nil
	}
	code := cmd.ProcessState.ExitCode()
	return ExitStatus{Code: &code}, nil
}

type Process struct {
	cmd                   *exec.Cmd
	Stdin, Stdout, Stderr *os.File
	StartedAt             time.Time
	done, outputDone      chan struct{}
	exit                  ExitStatus
	waitErr, stdinErr     error
	stdinOnce             sync.Once
	copyWG                sync.WaitGroup
	copyMu                sync.Mutex
	copyErr               error
	copyFrom              []*os.File
}

func Start(spec Spec) (_ *Process, retErr error) {
	if spec.Path == "" {
		return nil, errors.New("proc: empty Path")
	}
	cmd, err := newCommand(spec.Path, spec.Args, spec.Credential, true)
	if err != nil {
		return nil, fmt.Errorf("启动 %s 失败：%w", spec.Path, err)
	}
	cmd.Env, cmd.Dir, cmd.ExtraFiles = append([]string{}, spec.Env...), spec.Dir, spec.ExtraFiles

	p := &Process{cmd: cmd, done: make(chan struct{}), outputDone: make(chan struct{})}
	var opened, childEnds []*os.File
	var copies []func()
	defer func() {
		if retErr != nil {
			for _, f := range opened {
				f.Close()
			}
		}
	}()
	addOut := func(dst io.Writer, field **os.File) (*os.File, error) {
		r, w, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		opened, childEnds = append(opened, r, w), append(childEnds, w)
		if dst == nil {
			*field = r
		} else {
			p.copyFrom = append(p.copyFrom, r)
			copies = append(copies, func() { p.copyOutput(dst, r) })
		}
		return w, nil
	}
	if spec.StdinPipe {
		r, w, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		opened, childEnds = append(opened, r, w), append(childEnds, r)
		cmd.Stdin, p.Stdin = r, w
	}
	outW, err := addOut(spec.Stdout, &p.Stdout)
	if err != nil {
		return nil, err
	}
	cmd.Stdout = outW
	if spec.StderrToStdout {
		cmd.Stderr = outW
	} else if cmd.Stderr, err = addOut(spec.Stderr, &p.Stderr); err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("启动 %s 失败：%w", spec.Path, err)
	}
	p.StartedAt = time.Now()
	for _, f := range childEnds {
		f.Close()
	}
	for _, c := range copies {
		p.copyWG.Go(c)
	}
	go func() { p.copyWG.Wait(); close(p.outputDone) }()
	go func() {
		p.exit, p.waitErr = waitCmd(p.cmd)
		p.CloseStdin()
		close(p.done)
	}()
	return p, nil
}

func (p *Process) setCopyErr(err error) {
	p.copyMu.Lock()
	if p.copyErr == nil {
		p.copyErr = err
	}
	p.copyMu.Unlock()
}

func (p *Process) copyOutput(w io.Writer, r *os.File) {
	defer r.Close()
	buf := make([]byte, 64*1024)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				p.setCopyErr(werr)
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, os.ErrClosed) {
				p.setCopyErr(err)
			}
			return
		}
	}
}

func (p *Process) closeOutputs() {
	for _, f := range p.copyFrom {
		f.Close()
	}
}

func (p *Process) PID() int                    { return p.cmd.Process.Pid }
func (p *Process) Done() <-chan struct{}       { return p.done }
func (p *Process) OutputDone() <-chan struct{} { return p.outputDone }
func (p *Process) Exit() ExitStatus            { <-p.done; return p.exit }
func (p *Process) WaitErr() error              { <-p.done; return p.waitErr }

func (p *Process) Exited() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *Process) OutputErr() error {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	return p.copyErr
}

func (p *Process) CloseStdin() error {
	if p.Stdin == nil {
		return nil
	}
	p.stdinOnce.Do(func() {
		if err := p.Stdin.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
			p.stdinErr = err
		}
	})
	return p.stdinErr
}

func (p *Process) Signal(sig syscall.Signal) error {
	if err := p.cmd.Process.Signal(sig); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return err
	}
	return nil
}

func (p *Process) waitFor(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-p.done:
		return true
	case <-t.C:
		return false
	}
}

func (p *Process) killAndWait(entries []Entry) error {
	if err := KillAll(entries); err != nil {
		return err
	}
	if err := p.Signal(syscall.SIGKILL); err != nil {
		return err
	}
	<-p.done
	return nil
}

func (p *Process) Stop(grace time.Duration) error {
	initial, err := CollectTree(p.PID())
	if err != nil {
		return err
	}
	if err := p.CloseStdin(); err != nil {
		return err
	}
	if p.waitFor(grace) {
		return KillAll(initial)
	}
	return p.terminate(grace, initial)
}

func (p *Process) Terminate(grace time.Duration) error { return p.terminate(grace, nil) }

func (p *Process) terminate(grace time.Duration, earlier []Entry) error {
	tree, err := CollectTree(p.PID())
	if err != nil {
		return err
	}
	if err := p.Signal(syscall.SIGTERM); err != nil {
		return err
	}
	p.waitFor(grace)
	return p.killAndWait(mergeEntries(earlier, tree))
}

func (p *Process) KillTree() error {
	tree, err := CollectTree(p.PID())
	if err != nil {
		return err
	}
	return p.killAndWait(tree)
}
