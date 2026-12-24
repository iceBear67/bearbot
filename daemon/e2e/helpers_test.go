package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
)

func TestMain(m *testing.M) {
	code := testenv.RunWithDaemon(m)
	cleanupUIBin()
	cleanupUVCache()
	os.Exit(code)
}

var (
	bedSlots = make(chan struct{}, min(max(runtime.GOMAXPROCS(0), 2), 12))

	uvCacheOnce sync.Once
	uvCacheRoot string
	uvCacheDir  string
	uvCacheErr  error
)

func sharedUVCache(t *testing.T, uvBin, pythonBin string) string {
	t.Helper()
	uvCacheOnce.Do(func() {
		uvCacheRoot, uvCacheErr = os.MkdirTemp("", "bearbot-uv-cache")
		if uvCacheErr != nil {
			return
		}
		uvCacheDir = filepath.Join(uvCacheRoot, "uv-cache")
		venv := filepath.Join(uvCacheRoot, "seed-venv")
		if uvCacheErr = os.MkdirAll(uvCacheDir, 0o755); uvCacheErr != nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(ctx, uvBin, "venv", "--seed", "--python", pythonBin, venv)
		cmd.Env = append(os.Environ(), "UV_CACHE_DIR="+uvCacheDir, "UV_LINK_MODE=copy")
		if out, err := cmd.CombinedOutput(); err != nil {
			uvCacheErr = errors.New("warm uv cache: " + err.Error() + "\n" + string(out))
			return
		}
		_ = os.RemoveAll(venv)
	})
	if uvCacheErr != nil {
		t.Fatal(uvCacheErr)
	}
	return uvCacheDir
}

func cleanupUVCache() {
	if uvCacheRoot != "" {
		_ = os.RemoveAll(uvCacheRoot)
	}
}

type bed struct {
	t   *testing.T
	env *testenv.Env
	d   *testenv.Daemon
}

func requireComponents(t *testing.T, e *testenv.Env) {
	t.Helper()
	e.RequireGateway(t)
	for _, rel := range []string{"extensions/bearbot-im/index.ts", "extensions/bearbot-im/package.json", "extensions/bearbot-recovery/index.ts", "sdk/index.ts", "recovery-profile/settings.json"} {
		e.RequireRepoFile(t, rel)
	}
}

func fastConfig() testenv.Config {
	c := testenv.DefaultConfig()
	c.TermGrace = "1s"
	c.ShutdownGrace = "5s"
	c.StartTimeout = "2m"
	c.ReadyTimeout = "40s"
	c.HeartbeatInterval = "2s"
	c.RPCTimeout = "5s"
	c.Probation = "2s"
	c.DrainTimeout = "30s"
	c.RecoveryTimeout = "1m"
	c.HookTimeout = "10s"
	return c
}

func newBed(t *testing.T, configure func(*testenv.Env, *testenv.Config)) *bed {
	t.Helper()
	bedSlots <- struct{}{}
	t.Cleanup(func() { <-bedSlots })
	e := testenv.New(t)
	requireComponents(t, e)
	cacheParent := filepath.Join(e.Paths.BearbotHome, ".cache")
	if err := os.MkdirAll(cacheParent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sharedUVCache(t, e.Paths.Uv, e.Paths.Python), filepath.Join(cacheParent, "uv")); err != nil {
		t.Fatal(err)
	}
	cfg := fastConfig()
	if configure != nil {
		configure(e, &cfg)
	}
	e.WriteConfig(t, cfg)
	b := &bed{t: t, env: e}
	t.Cleanup(func() {
		// The daemons were stopped already (their cleanups were registered later). With GOFLAGS=-race the binary
		// reports data races on stderr.
		if b.d != nil && strings.Contains(strings.Join(b.d.Stderr(), "\n"), "WARNING: DATA RACE") {
			t.Error("bearbotd reported a data race")
		}
		if t.Failed() {
			b.dumpLogs()
		}
	})
	return b
}

func (b *bed) start(extraEnv ...string) *testenv.Daemon {
	b.t.Helper()
	b.d = b.env.StartDaemon(b.t, extraEnv...)
	return b.d
}

func (b *bed) startRunning(waitConsole bool, extraEnv ...string) *testenv.Daemon {
	b.t.Helper()
	d := b.start(extraEnv...)
	if waitConsole {
		d.WaitOutputContains(b.t, 90*time.Second, "控制台已连接")
	}
	b.waitState("running", 90*time.Second)
	return d
}

func (b *bed) waitRecoveryLog(id, marker string, timeout time.Duration) {
	b.t.Helper()
	b.waitFor("recovery log "+marker, timeout, func() bool {
		return fileExists(b.env.Paths.RecoveryLog(id)) && strings.Contains(b.readFile(b.env.Paths.RecoveryLog(id)), marker)
	})
}

func writeModelProfile(t *testing.T, dir string, dirMode, fileMode os.FileMode, retryJSON string) {
	t.Helper()
	if err := os.MkdirAll(dir, dirMode); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "models.json"), testenv.ModelsJSON(unreachableModel), fileMode); err != nil {
		t.Fatal(err)
	}
	settings := `{"quietStartup": true, "defaultProjectTrust": "never", "defaultProvider": "testprovider", "defaultModel": "unreachable", "retry": ` + retryJSON + "}\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(settings), fileMode); err != nil {
		t.Fatal(err)
	}
}

func writeRecoveryOverride(t *testing.T, e *testenv.Env, retryJSON string) {
	t.Helper()
	writeModelProfile(t, e.Paths.RecoveryOverrideDir, 0o700, 0o600, retryJSON)
}

const (
	retryDisabled = `{"enabled": false}`
	retrySlow     = `{"enabled": true, "maxRetries": 5, "baseDelayMs": 4000}`
	retryShort    = `{"enabled": true, "maxRetries": 2, "baseDelayMs": 2000}`
)

func (b *bed) dumpLogs() {
	p := b.env.Paths
	for _, f := range []struct {
		path string
		n    int
	}{{p.DaemonLog, 400}, {p.GatewayLog, 150}, {p.AgentStderrLog, 150}, {p.AgentExitsLog, 20}} {
		lines, err := proc.TailFile(f.path, f.n)
		if err != nil {
			b.t.Logf("read %s: %v", f.path, err)
			continue
		}
		b.t.Logf("==== %s (last %d lines)\n%s", f.path, f.n, strings.Join(lines, "\n"))
	}
	if b.d != nil {
		b.t.Logf("==== bearbotd stdout\n%s\n==== bearbotd stderr\n%s", strings.Join(b.d.Output(), "\n"), strings.Join(b.d.Stderr(), "\n"))
	}
}

func (b *bed) state() *state.State {
	b.t.Helper()
	st, exists, err := state.Load(b.env.Paths.StateFile)
	if err != nil {
		b.t.Fatal(err)
	}
	if !exists {
		b.t.Fatal("state.json does not exist")
	}
	return st
}

type statusInfo struct {
	State           string  `json:"state"`
	Reason          *string `json:"reason"`
	PID             *int    `json:"pid"`
	Restarts        int     `json:"restarts"`
	CrashesInWindow int     `json:"crashesInWindow"`
	ProbationUntil  *string `json:"probationUntil"`
	SessionID       *string `json:"sessionId"`
	RunningSnapshot *string `json:"runningSnapshot"`
	LastGood        *string `json:"lastGood"`
	PendingApply    *struct {
		Snapshot string `json:"snapshot"`
	} `json:"pendingApply"`
	Incident *struct {
		ID       string `json:"id"`
		Trigger  string `json:"trigger"`
		Attempts int    `json:"attempts"`
	} `json:"incident"`
	Maintenance *struct {
		Reason     string  `json:"reason"`
		IncidentID *string `json:"incidentId"`
	} `json:"maintenance"`
	Rollback *struct {
		ID int `json:"id"`
	} `json:"rollback"`
	Console bool `json:"console"`
}

func (b *bed) agentStatus() (statusInfo, int) {
	b.t.Helper()
	var info statusInfo
	code := b.call(http.MethodGet, "/v1/status", nil, &info)
	return info, code
}

func (b *bed) call(method, path string, body, out any) int {
	b.t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			b.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, "http://bearbotd"+path, reader)
	if err != nil {
		b.t.Fatal(err)
	}
	resp, err := testenv.UnixClient(b.env.Paths.AgentSock).Do(req)
	if err != nil {
		b.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		b.t.Fatal(err)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			b.t.Fatalf("%s %s: decode %q: %v", method, path, data, err)
		}
	}
	return resp.StatusCode
}

func (b *bed) waitState(want string, timeout time.Duration) {
	b.t.Helper()
	deadline := time.Now().Add(timeout)
	testenv.WaitForSocket(b.t, b.env.Paths.AgentSock, timeout)
	last := ""
	for {
		var body map[string]any
		code := b.call(http.MethodGet, "/v1/status", nil, &body)
		switch code {
		case http.StatusOK:
			last, _ = body["state"].(string)
		case http.StatusConflict:
			msg, _ := body["error"].(string)
			last = strings.TrimSuffix(strings.TrimPrefix(msg, "当前状态为 "), "，不接受这个请求")
		default:
			b.t.Fatalf("GET /v1/status: %d %v", code, body)
		}
		if last == want {
			return
		}
		if time.Now().After(deadline) {
			b.t.Fatalf("state %q not reached within %v; last state %q", want, timeout, last)
		}
		time.Sleep(30 * time.Millisecond)
	}
}

func (b *bed) waitFor(what string, timeout time.Duration, cond func() bool) {
	b.t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			b.t.Fatalf("%s: not reached within %v", what, timeout)
		}
		time.Sleep(30 * time.Millisecond)
	}
}

func (b *bed) cli(args ...string) (string, string, int) {
	b.t.Helper()
	out, errOut, code, err := runCLI(testenv.DaemonBinary(b.t), b.env.Root, args...)
	if err != nil {
		b.t.Fatalf("bearbotd %v: %v", args, err)
	}
	return out, errOut, code
}

type cliResult struct {
	out, errOut string
	code        int
	err         error
}

func (b *bed) cliAsync(args ...string) <-chan cliResult {
	b.t.Helper()
	bin := testenv.DaemonBinary(b.t)
	ch := make(chan cliResult, 1)
	go func() {
		out, errOut, code, err := runCLI(bin, b.env.Root, args...)
		ch <- cliResult{out, errOut, code, err}
	}()
	return ch
}

func runCLI(bin, root string, args ...string) (string, string, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, append([]string{"--root", root, "--rootless"}, args...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	var exitErr *exec.ExitError
	switch {
	case errors.As(err, &exitErr):
		return stdout.String(), stderr.String(), exitErr.ExitCode(), nil
	case err != nil:
		return "", "", 0, err
	}
	return stdout.String(), stderr.String(), 0, nil
}

type answer struct {
	code int
	data []byte
	err  error
}

func (b *bed) callAsync(method, path string, body any) <-chan answer {
	socket := b.env.Paths.AgentSock
	ch := make(chan answer, 1)
	go func() {
		code, data, err := agentRequest(socket, method, path, body)
		ch <- answer{code, data, err}
	}()
	return ch
}

func agentRequest(socket, method, path string, body any) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, "http://bearbotd"+path, reader)
	if err != nil {
		return 0, nil, err
	}
	resp, err := testenv.UnixClient(socket).Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return resp.StatusCode, data, err
}

func (b *bed) errorText(what string, a answer, status int) string {
	b.t.Helper()
	if a.err != nil {
		b.t.Fatalf("%s: %v", what, a.err)
	}
	var body map[string]any
	if err := json.Unmarshal(a.data, &body); err != nil {
		b.t.Fatalf("%s: decode %q: %v", what, a.data, err)
	}
	msg, ok := body["error"].(string)
	if a.code != status || !ok {
		b.t.Fatalf("%s: %d %s, want %d with an error", what, a.code, a.data, status)
	}
	return msg
}

func (b *bed) checkDirs() map[string]bool {
	b.t.Helper()
	entries, err := os.ReadDir(b.env.Paths.ChecksDir)
	if err != nil {
		b.t.Fatal(err)
	}
	names := map[string]bool{}
	for _, e := range entries {
		names[e.Name()] = true
	}
	return names
}

func (b *bed) waitCheckRunning(before map[string]bool) {
	b.t.Helper()
	b.waitFor("a check started", 30*time.Second, func() bool {
		for name := range b.checkDirs() {
			if !before[name] && fileExists(filepath.Join(b.env.Paths.ChecksDir, name, "tsconfig.json")) {
				return true
			}
		}
		return false
	})
}

func (b *bed) countLines(path, s string) int {
	b.t.Helper()
	n := 0
	for _, l := range b.logLines(path) {
		if strings.Contains(l, s) {
			n++
		}
	}
	return n
}

func (b *bed) lastLine(path, s string) string {
	b.t.Helper()
	lines := b.logLines(path)
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.Contains(lines[i], s) {
			return lines[i]
		}
	}
	b.t.Fatalf("%s has no line with %q", path, s)
	return ""
}

func (b *bed) waitRunningWith(notPID int, snapshot string, timeout time.Duration) statusInfo {
	b.t.Helper()
	var info statusInfo
	b.waitFor("running with a new process", timeout, func() bool {
		var code int
		info, code = b.agentStatus()
		return code == 200 && info.State == "running" && info.PID != nil && *info.PID != notPID &&
			(snapshot == "" || info.RunningSnapshot != nil && *info.RunningSnapshot == snapshot)
	})
	return info
}

func (b *bed) apply(summary, want string) {
	b.t.Helper()
	var applied map[string]any
	if code := b.call("POST", "/v1/apply", map[string]any{"summary": summary, "origin": map[string]any{"thread": "console:main", "requester": "console:operator"}}, &applied); code != 200 || applied["accepted"] != true || applied["snapshot"] != want {
		b.t.Fatalf("apply %q: %d %v", summary, code, applied)
	}
}

func procStat(t *testing.T, pid int) (session, tty int) {
	t.Helper()
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		t.Fatal(err)
	}
	end := bytes.LastIndexByte(data, ')')
	fields := strings.Fields(string(data[end+2:]))
	session, err = strconv.Atoi(fields[3])
	if err != nil {
		t.Fatal(err)
	}
	tty, err = strconv.Atoi(fields[4])
	if err != nil {
		t.Fatal(err)
	}
	return session, tty
}

func gone(pid int) bool {
	e, err := proc.ReadEntry(pid)
	return err != nil || e.State == 'Z'
}

func (b *bed) ext(name, content string) string {
	b.t.Helper()
	return b.env.WriteFile(b.t, "/bearbot/workspace/.pi/extensions/"+name, content)
}

func (b *bed) console(line, want string, timeout time.Duration) string {
	b.t.Helper()
	skip := len(b.d.Output())
	b.d.Send(b.t, line)
	return b.outputAfter(skip, want, timeout)
}

func (b *bed) outputAfter(skip int, want string, timeout time.Duration) string {
	b.t.Helper()
	n := 0
	return b.d.WaitOutput(b.t, timeout, func(line string) bool {
		n++
		return n > skip && strings.Contains(line, want)
	})
}

func (b *bed) readFile(path string) string {
	b.t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		b.t.Fatal(err)
	}
	return string(data)
}

func (b *bed) logLines(path string) []string {
	b.t.Helper()
	lines, err := proc.TailFile(path, 0)
	if err != nil {
		b.t.Fatal(err)
	}
	return lines
}

func (b *bed) gitTags() []string {
	b.t.Helper()
	out, err := exec.Command("git", "--git-dir="+b.env.Paths.SnapshotsGit, "tag", "--list").Output()
	if err != nil {
		b.t.Fatal(err)
	}
	return strings.Fields(string(out))
}

func (b *bed) gitFiles(ref string) []string {
	b.t.Helper()
	out, err := exec.Command("git", "--git-dir="+b.env.Paths.SnapshotsGit, "ls-tree", "-r", "--name-only", ref).Output()
	if err != nil {
		b.t.Fatalf("ls-tree %s: %v", ref, err)
	}
	return strings.Fields(string(out))
}

func (b *bed) gitRev(ref string) string {
	b.t.Helper()
	out, err := exec.Command("git", "--git-dir="+b.env.Paths.SnapshotsGit, "rev-parse", "--verify", ref+"^{commit}").Output()
	if err != nil {
		b.t.Fatalf("rev-parse %s: %v", ref, err)
	}
	return strings.TrimSpace(string(out))
}

func contains(list []string, s string) bool { return slices.Contains(list, s) }

func fileExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}
