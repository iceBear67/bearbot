package testenv

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"

	"bearbot/daemon/internal/proc"
)

type TerminalDaemon struct {
	cmd    *exec.Cmd
	pty    *os.File
	stderr *proc.Ring
	done   chan struct{}

	mu     sync.Mutex
	out    bytes.Buffer
	notify chan struct{}
}

func (e *Env) StartDaemonOnTerminal(t testing.TB, extraEnv ...string) *TerminalDaemon {
	t.Helper()
	e.RequireGateway(t)
	bin := DaemonBinary(t)
	master, tty, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := pty.Setsize(master, &pty.Winsize{Rows: 40, Cols: 160}); err != nil {
		t.Fatal(err)
	}
	d := &TerminalDaemon{pty: master, stderr: proc.NewRing(2000), done: make(chan struct{}), notify: make(chan struct{})}
	cmd := exec.Command(bin, "--root", e.Root, "--rootless", "run")
	cmd.Env = append(append(os.Environ(), "TERM=xterm-256color"), extraEnv...)
	cmd.Dir = e.Root
	cmd.Stdin, cmd.Stdout = tty, tty
	cmd.Stderr = d.stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		tty.Close()
		master.Close()
		t.Fatal(err)
	}
	if err := tty.Close(); err != nil {
		t.Fatal(err)
	}
	d.cmd = cmd
	go d.read()
	go func() {
		cmd.Wait()
		close(d.done)
	}()
	t.Cleanup(func() {
		d.Stop(t)
		master.Close()
	})
	return d
}

func (d *TerminalDaemon) read() {
	buf := make([]byte, 64*1024)
	for {
		n, err := d.pty.Read(buf)
		if n > 0 {
			d.mu.Lock()
			d.out.Write(buf[:n])
			close(d.notify)
			d.notify = make(chan struct{})
			d.mu.Unlock()
		}
		if err != nil {
			d.mu.Lock()
			close(d.notify)
			d.notify = make(chan struct{})
			d.mu.Unlock()
			return
		}
	}
}

func (d *TerminalDaemon) PID() int { return d.cmd.Process.Pid }

func (d *TerminalDaemon) Done() <-chan struct{} { return d.done }

func (d *TerminalDaemon) Type(t testing.TB, keys string) {
	t.Helper()
	if _, err := io.WriteString(d.pty, keys); err != nil {
		t.Fatalf("write to the terminal: %v", err)
	}
}

var terminalControl = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[=>]`)

func (d *TerminalDaemon) Text() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return terminalControl.ReplaceAllString(d.out.String(), "")
}

func (d *TerminalDaemon) WaitText(t testing.TB, timeout time.Duration, skip int, want string) int {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		d.mu.Lock()
		text := terminalControl.ReplaceAllString(d.out.String(), "")
		notify := d.notify
		d.mu.Unlock()
		if len(text) >= skip && strings.Contains(text[skip:], want) {
			return len(text)
		}
		select {
		case <-notify:
		case <-d.done:
			text = d.Text()
			if len(text) >= skip && strings.Contains(text[skip:], want) {
				return len(text)
			}
			t.Fatalf("bearbotd exited; the terminal does not show %q:\n%s\nstderr:\n%s", want, text, strings.Join(d.stderr.Lines(0), "\n"))
		case <-timer.C:
			t.Fatalf("the terminal does not show %q within %v:\n%s\nstderr:\n%s", want, timeout, text, strings.Join(d.stderr.Lines(0), "\n"))
		}
	}
}

func (d *TerminalDaemon) Stop(t testing.TB) {
	t.Helper()
	select {
	case <-d.done:
		return
	default:
	}
	if err := syscall.Kill(d.PID(), syscall.SIGTERM); err != nil {
		t.Errorf("SIGTERM bearbotd: %v", err)
	}
	select {
	case <-d.done:
	case <-time.After(StopGrace):
		entries, err := proc.CollectTree(d.PID())
		if err == nil {
			err = proc.KillAll(entries)
		}
		<-d.done
		t.Errorf("bearbotd did not stop within %v after SIGTERM (%v)", StopGrace, err)
	}
}
