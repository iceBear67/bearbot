package testenv

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/proc"
)

var daemonBinary string

func RunWithDaemon(m *testing.M) int {
	dir, err := os.MkdirTemp("", "bearbotd-bin")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(dir)
	path, err := BuildDaemon(dir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	daemonBinary = path
	return m.Run()
}

func BuildDaemon(dir string) (string, error) {
	repo, err := RepoRoot()
	if err != nil {
		return "", err
	}
	goTool, err := exec.LookPath("go")
	if err != nil {
		return "", fmt.Errorf("构建 bearbotd 需要 go 命令：%w", err)
	}
	out := filepath.Join(dir, "bearbotd")
	if _, err := proc.RunChecked(context.Background(), proc.RunSpec{
		Path:    goTool,
		Args:    []string{"build", "-o", out, "./cmd/bearbotd"},
		Env:     os.Environ(),
		Dir:     filepath.Join(repo, "daemon"),
		Timeout: 10 * time.Minute,
	}); err != nil {
		return "", fmt.Errorf("构建 bearbotd 失败：%w", err)
	}
	return out, nil
}

func BuildUI(dir string) (string, error) {
	repo, err := RepoRoot()
	if err != nil {
		return "", err
	}
	goTool, err := exec.LookPath("go")
	if err != nil {
		return "", fmt.Errorf("构建 bearbot-ui 需要 go 命令：%w", err)
	}
	out := filepath.Join(dir, "bearbot-ui")
	if _, err := proc.RunChecked(context.Background(), proc.RunSpec{
		Path:    goTool,
		Args:    []string{"build", "-o", out, "./cmd/bearbot-ui"},
		Env:     os.Environ(),
		Dir:     filepath.Join(repo, "ui"),
		Timeout: 10 * time.Minute,
	}); err != nil {
		return "", fmt.Errorf("构建 bearbot-ui 失败：%w", err)
	}
	return out, nil
}

func (e *Env) InstallUIBinary(t testing.TB, binPath string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(e.Paths.UIBin), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(e.Paths.UIBin)
	if err := os.Symlink(binPath, e.Paths.UIBin); err != nil {
		t.Fatal(err)
	}
}

func DaemonBinary(t testing.TB) string {
	t.Helper()
	if daemonBinary == "" {
		t.Fatal("bearbotd 没有构建：在 TestMain 中使用 testenv.RunWithDaemon")
	}
	return daemonBinary
}

type Daemon struct {
	env    *Env
	proc   *proc.Process
	stderr *proc.Ring

	mu     sync.Mutex
	lines  []string
	notify chan struct{}
	eof    bool
}

func (e *Env) StartDaemon(t testing.TB, extraEnv ...string) *Daemon {
	t.Helper()
	return e.startDaemon(t, true, extraEnv)
}

func (e *Env) StartDaemonNoInput(t testing.TB, extraEnv ...string) *Daemon {
	t.Helper()
	return e.startDaemon(t, false, extraEnv)
}

func (e *Env) startDaemon(t testing.TB, stdinPipe bool, extraEnv []string) *Daemon {
	t.Helper()
	e.RequireGateway(t)
	bin := DaemonBinary(t)
	stderr := proc.NewRing(2000)
	p, err := proc.Start(proc.Spec{
		Path:      bin,
		Args:      []string{"--root", e.Root, "--rootless", "run"},
		Env:       append(os.Environ(), extraEnv...),
		Dir:       e.Root,
		StdinPipe: stdinPipe,
		Stderr:    stderr,
	})
	if err != nil {
		t.Fatal(err)
	}
	d := &Daemon{env: e, proc: p, stderr: stderr, notify: make(chan struct{})}
	go d.read()
	t.Cleanup(func() { d.Stop(t) })
	return d
}

func (d *Daemon) read() {
	r := bufio.NewReaderSize(d.proc.Stdout, 64*1024)
	for {
		line, err := r.ReadString('\n')
		if line != "" {
			d.mu.Lock()
			d.lines = append(d.lines, strings.TrimSuffix(line, "\n"))
			close(d.notify)
			d.notify = make(chan struct{})
			d.mu.Unlock()
		}
		if err != nil {
			d.mu.Lock()
			d.eof = true
			close(d.notify)
			d.notify = make(chan struct{})
			d.mu.Unlock()
			return
		}
	}
}

func (d *Daemon) Process() *proc.Process { return d.proc }

func (d *Daemon) Send(t testing.TB, line string) {
	t.Helper()
	if _, err := io.WriteString(d.proc.Stdin, line+"\n"); err != nil {
		t.Fatalf("write to bearbotd stdin: %v", err)
	}
}

func (d *Daemon) CloseInput(t testing.TB) {
	t.Helper()
	if err := d.proc.CloseStdin(); err != nil {
		t.Fatal(err)
	}
}

func (d *Daemon) Output() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string{}, d.lines...)
}

func (d *Daemon) Stderr() []string { return d.stderr.Lines(0) }

func (d *Daemon) WaitOutput(t testing.TB, timeout time.Duration, match func(line string) bool) string {
	t.Helper()
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	seen := 0
	for {
		d.mu.Lock()
		for ; seen < len(d.lines); seen++ {
			if match(d.lines[seen]) {
				line := d.lines[seen]
				d.mu.Unlock()
				return line
			}
		}
		eof, notify := d.eof, d.notify
		d.mu.Unlock()
		if eof {
			t.Fatalf("bearbotd stdout ended without the expected line\nstdout:\n%s\nstderr:\n%s", strings.Join(d.Output(), "\n"), strings.Join(d.Stderr(), "\n"))
		}
		select {
		case <-notify:
		case <-deadline.C:
			t.Fatalf("no expected bearbotd output within %v\nstdout:\n%s\nstderr:\n%s", timeout, strings.Join(d.Output(), "\n"), strings.Join(d.Stderr(), "\n"))
		}
	}
}

func (d *Daemon) WaitOutputContains(t testing.TB, timeout time.Duration, substr string) string {
	t.Helper()
	return d.WaitOutput(t, timeout, func(line string) bool { return strings.Contains(line, substr) })
}

const StopGrace = 60 * time.Second

func (d *Daemon) Stop(t testing.TB) {
	t.Helper()
	if d.proc.Exited() {
		return
	}
	if err := d.proc.Terminate(StopGrace); err != nil {
		t.Errorf("stop bearbotd: %v", err)
	}
}

func UnixClient(socket string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socket)
		},
	}}
}

func WaitForSocket(t testing.TB, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		c, err := net.Dial("unix", path)
		if err == nil {
			c.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("socket %s does not accept connections within %v: %v", path, timeout, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func jsonRequest(t testing.TB, client *http.Client, method, path string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, "http://bearbotd"+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	return resp
}

func (e *Env) CallAgent(t testing.TB, method, path string, body any, out any) int {
	t.Helper()
	resp := jsonRequest(t, UnixClient(e.Paths.AgentSock), method, path, body)
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			t.Fatalf("%s %s: decode %q: %v", method, path, data, err)
		}
	}
	return resp.StatusCode
}

type AdminResult struct {
	Lines []string
	OK    bool
	Error string
}

func (e *Env) CallAdmin(t testing.TB, method, path string, body any) AdminResult {
	t.Helper()
	resp := jsonRequest(t, UnixClient(e.Paths.AdminSock), method, path, body)
	defer resp.Body.Close()
	var res AdminResult
	dec := json.NewDecoder(resp.Body)
	for {
		var rec struct {
			Line  *string `json:"line"`
			Done  bool    `json:"done"`
			OK    bool    `json:"ok"`
			Error string  `json:"error"`
		}
		if err := dec.Decode(&rec); err != nil {
			if errors.Is(err, io.EOF) {
				t.Fatalf("%s %s: answer ended without done record (lines %q)", method, path, res.Lines)
			}
			t.Fatalf("%s %s: %v", method, path, err)
		}
		if rec.Done {
			res.OK, res.Error = rec.OK, rec.Error
			return res
		}
		if rec.Line == nil {
			t.Fatalf("%s %s: record without line or done", method, path)
		}
		res.Lines = append(res.Lines, *rec.Line)
	}
}
