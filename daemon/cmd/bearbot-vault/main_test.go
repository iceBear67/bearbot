package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/sourcegraph/jsonrpc2"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/vault"
	"bearbot/daemon/internal/vault/netfilter"
	"bearbot/daemon/internal/vault/proto"
)

var vaultBinary string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "bbv")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	vaultBinary = filepath.Join(dir, "bearbot-vault")
	build := exec.Command("go", "build", "-o", vaultBinary, ".")
	build.Stdout = os.Stdout
	build.Stderr = os.Stderr
	if err := build.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "build bearbot-vault: %v\n", err)
		_ = os.RemoveAll(dir)
		os.Exit(1)
	}
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

type safeBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *safeBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *safeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type quietLogger struct{}

func (quietLogger) Printf(string, ...any) {}

type auditReport struct {
	events     []vault.AuditEvent
	generation uint64
}

type daemonPeer struct {
	mu      sync.Mutex
	audits  []auditReport
	auditCh chan auditReport
}

func newDaemonPeer() *daemonPeer {
	return &daemonPeer{auditCh: make(chan auditReport, 32)}
}

func (p *daemonPeer) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	if req.Notif {
		return
	}
	switch req.Method {
	case vault.MethodAuditReport:
		var params vault.AuditReportParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: vault.CodeInvalidParams, Message: err.Error()})
			return
		}
		rep := auditReport{
			events:     append([]vault.AuditEvent(nil), params.Events...),
			generation: params.AuditGeneration,
		}
		p.mu.Lock()
		p.audits = append(p.audits, rep)
		p.mu.Unlock()
		select {
		case p.auditCh <- rep:
		default:
		}
		_ = conn.Reply(ctx, req.ID, struct{}{})
	default:
		_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{
			Code:    vault.CodeMethodNotFound,
			Message: "Method not found: " + req.Method,
		})
	}
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}

func testInitParams(t *testing.T, version int64, secret string, listenPort int, ipv6 bool) vault.InitParams {
	t.Helper()
	certPEM, keyPEM, err := proto.GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	dummy, err := vault.NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	creds := []vault.Credential{{
		Name:         "example",
		Secret:       secret,
		Dummy:        dummy,
		Hosts:        []string{"example.com"},
		PathPrefixes: []string{"/"},
		Placements:   []string{"header:Authorization"},
		ApplyToHTTP:  false,
		UpdatedAt:    time.Unix(1700000000, 0).UTC(),
	}}
	return vault.InitParams{
		CACertPEM:         string(certPEM),
		CAKeyPEM:          string(keyPEM),
		Snapshot:          vault.SnapshotData{Version: version, Credentials: creds},
		InterceptTCPPorts: []int{80, 443},
		ListenPort:        listenPort,
		IPv6Available:     ipv6,
	}
}

type vaultProcess struct {
	cmd     *exec.Cmd
	output  *safeBuffer
	dir     string
	ln      *net.UnixListener
	peer    *daemonPeer
	conn    *jsonrpc2.Conn
	cancel  context.CancelFunc
	done    chan struct{}
	errMu   sync.Mutex
	exitErr error
	once    sync.Once
}

func startVaultBinary(t *testing.T) *vaultProcess {
	t.Helper()
	dir, err := os.MkdirTemp("", "bvd")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "ctl.sock")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}
	type acceptResult struct {
		conn net.Conn
		err  error
	}
	acceptCh := make(chan acceptResult, 1)
	go func() {
		c, err := ln.Accept()
		acceptCh <- acceptResult{conn: c, err: err}
	}()
	output := &safeBuffer{}
	cmd := exec.Command(vaultBinary, "--ctl-sock", sock)
	cmd.Stdout = output
	cmd.Stderr = output
	if err := cmd.Start(); err != nil {
		_ = ln.Close()
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}
	vp := &vaultProcess{cmd: cmd, output: output, dir: dir, ln: ln, done: make(chan struct{})}
	go func() {
		err := cmd.Wait()
		vp.errMu.Lock()
		vp.exitErr = err
		vp.errMu.Unlock()
		close(vp.done)
	}()
	t.Cleanup(vp.cleanup)

	var accepted acceptResult
	select {
	case accepted = <-acceptCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("bearbot-vault did not connect to control socket; output:\n%s", output.String())
	}
	if accepted.err != nil {
		t.Fatalf("accept control connection: %v; output:\n%s", accepted.err, output.String())
	}
	ctx, cancel := context.WithCancel(context.Background())
	vp.cancel = cancel
	vp.peer = newDaemonPeer()
	vp.conn = jsonrpc2.NewConn(ctx, jsonrpc2.NewPlainObjectStream(accepted.conn),
		jsonrpc2.AsyncHandler(vp.peer), jsonrpc2.SetLogger(quietLogger{}))
	return vp
}

func (vp *vaultProcess) waitExit(t *testing.T, timeout time.Duration) error {
	t.Helper()
	select {
	case <-vp.done:
		vp.errMu.Lock()
		defer vp.errMu.Unlock()
		return vp.exitErr
	case <-time.After(timeout):
		_ = vp.cmd.Process.Kill()
		<-vp.done
		t.Fatalf("bearbot-vault did not exit within %s; output:\n%s", timeout, vp.output.String())
		return nil
	}
}

func (vp *vaultProcess) cleanup() {
	vp.once.Do(func() {
		if vp.conn != nil {
			_ = vp.conn.Close()
		}
		if vp.cancel != nil {
			vp.cancel()
		}
		select {
		case <-vp.done:
		default:
			_ = vp.cmd.Process.Kill()
			<-vp.done
		}
		_ = vp.ln.Close()
		_ = os.RemoveAll(vp.dir)
	})
}

func TestVaultBinaryLifecycle(t *testing.T) {
	t.Run("control disconnect", func(t *testing.T) {
		testVaultBinarySession(t, false)
	})
	t.Run("SIGTERM", func(t *testing.T) {
		testVaultBinarySession(t, true)
	})
}

func testVaultBinarySession(t *testing.T, useSignal bool) {
	vp := startVaultBinary(t)
	ipv6, err := netfilter.IPv6Available()
	if err != nil {
		t.Fatal(err)
	}
	secret := "vault-test-secret-value"
	params := testInitParams(t, 1, secret, config.VaultListenPort, ipv6)
	dummy := params.Snapshot.Credentials[0].Dummy

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var initRes vault.InitResult
	if err := vp.conn.Call(ctx, vault.MethodInit, params, &initRes); err != nil {
		t.Fatalf("init: %v; output:\n%s", err, vp.output.String())
	}
	if initRes.Version != 1 || initRes.ListenPort != config.VaultListenPort || initRes.IPv6Available != ipv6 {
		t.Fatalf("init result = %+v", initRes)
	}

	pid := vp.cmd.Process.Pid
	limits, err := os.ReadFile(fmt.Sprintf("/proc/%d/limits", pid))
	if err != nil {
		t.Fatal(err)
	}
	foundCoreLimit := false
	for _, line := range strings.Split(string(limits), "\n") {
		if !strings.HasPrefix(line, "Max core file size") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 6 || fields[4] != "0" || fields[5] != "0" {
			t.Fatalf("core limit not disabled: %q", line)
		}
		foundCoreLimit = true
	}
	if !foundCoreLimit {
		t.Fatalf("Max core file size missing from limits:\n%s", limits)
	}

	// Verify PR_SET_DUMPABLE=0 took effect on Linux.
	if statusBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid)); err == nil {
		for _, line := range strings.Split(string(statusBytes), "\n") {
			if strings.HasPrefix(line, "Dumpable:") {
				if val := strings.TrimSpace(strings.TrimPrefix(line, "Dumpable:")); val != "0" {
					t.Fatalf("process Dumpable = %q, want 0", val)
				}
			}
		}
	}
	if os.Geteuid() != 0 {
		if _, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid)); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("PR_SET_DUMPABLE=0 should deny same-UID read of /proc/%d/environ, got err=%v", pid, err)
		}
		memInfo, err := os.Stat(fmt.Sprintf("/proc/%d/mem", pid))
		if err != nil {
			t.Fatalf("stat /proc/%d/mem: %v", pid, err)
		}
		if st, ok := memInfo.Sys().(*syscall.Stat_t); ok && st.Uid == uint32(os.Geteuid()) {
			t.Fatalf("PR_SET_DUMPABLE=0 should change /proc/%d/mem owner away from euid %d", pid, os.Geteuid())
		}
	}

	checkRejected := func(network, addr string) {
		t.Helper()
		conn, err := net.DialTimeout(network, addr, 2*time.Second)
		if err != nil {
			t.Fatalf("dial %s: %v", addr, err)
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var buf [1]byte
		n, err := conn.Read(buf[:])
		if n != 0 || !errors.Is(err, io.EOF) {
			t.Fatalf("direct connection to %s should be closed without response: n=%d err=%v", addr, n, err)
		}
	}
	checkRejected("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(config.VaultListenPort)))
	if ipv6 {
		checkRejected("tcp6", net.JoinHostPort("::1", strconv.Itoa(config.VaultListenPort)))
	}

	if useSignal {
		if err := vp.cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
	} else {
		_ = vp.conn.Close()
		vp.cancel()
	}
	if err := vp.waitExit(t, 5*time.Second); err != nil {
		t.Fatalf("bearbot-vault exit: %v; output:\n%s", err, vp.output.String())
	}
	out := vp.output.String()
	if strings.Contains(out, secret) || strings.Contains(out, dummy) {
		t.Fatalf("vault output leaked secret or dummy token:\n%s", out)
	}
}

type inProcessVault struct {
	app        *vaultApp
	peer       *daemonPeer
	conn       *jsonrpc2.Conn
	ln         *net.UnixListener
	dir        string
	listenPort int
	cancel     context.CancelFunc
	cleanup    func()
}

func startInProcessVault(t *testing.T) *inProcessVault {
	t.Helper()
	dir, err := os.MkdirTemp("", "bvi")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "ctl.sock")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}
	type acceptResult struct {
		conn *net.UnixConn
		err  error
	}
	acceptCh := make(chan acceptResult, 1)
	go func() {
		conn, err := ln.AcceptUnix()
		acceptCh <- acceptResult{conn: conn, err: err}
	}()
	logger := log.New(io.Discard, "", 0)
	port := freeLoopbackPort(t)
	app := newVaultApp(context.Background(), logger)
	app.listenPort = port
	nc, err := net.Dial("unix", sock)
	if err != nil {
		_ = ln.Close()
		app.cancel()
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}
	appConn := attachControlConn(app, nc, logger)
	accept := <-acceptCh
	if accept.err != nil {
		_ = appConn.Close()
		_ = ln.Close()
		app.cancel()
		_ = os.RemoveAll(dir)
		t.Fatal(accept.err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	peer := newDaemonPeer()
	conn := jsonrpc2.NewConn(ctx, jsonrpc2.NewPlainObjectStream(accept.conn),
		jsonrpc2.AsyncHandler(peer), jsonrpc2.SetLogger(quietLogger{}))
	iv := &inProcessVault{
		app: app, peer: peer, conn: conn, ln: ln, dir: dir, listenPort: port, cancel: cancel,
	}
	iv.cleanup = func() {
		_ = conn.Close()
		cancel()
		_ = app.shutdown()
		_ = appConn.Close()
		_ = ln.Close()
		_ = os.RemoveAll(dir)
	}
	t.Cleanup(iv.cleanup)
	return iv
}

func TestVaultAppSnapshotUpdateAndControlOps(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	params := testInitParams(t, 1, "old-secret", iv.listenPort, false)
	params.AuditGeneration = 5
	var initRes vault.InitResult
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &initRes); err != nil {
		t.Fatalf("init: %v", err)
	}
	if initRes.Version != 1 || initRes.ListenPort != iv.listenPort || initRes.IPv6Available {
		t.Fatalf("init result = %+v", initRes)
	}
	oldSnap := iv.app.snapshot.Load()
	if oldSnap == nil || oldSnap.Version() != 1 {
		t.Fatalf("initial snapshot = %v", oldSnap)
	}

	if err := iv.conn.Call(ctx, vault.MethodInit, params, &initRes); err == nil {
		t.Fatal("second init succeeded")
	}

	var res vault.SnapshotResult
	badCred := []vault.Credential{{
		Name:   "bad",
		Secret: "SECRET-MUST-NOT-LEAK",
		Dummy:  "bbv1_not-valid",
		Hosts:  []string{"example.com"},
	}}
	err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate,
		vault.SnapshotUpdateParams{Snapshot: vault.SnapshotData{Version: 2, Credentials: badCred}}, &res)
	var rpcErr *jsonrpc2.Error
	if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("invalid snapshot.update error = %v", err)
	}
	if strings.Contains(rpcErr.Message, "SECRET-MUST-NOT-LEAK") || strings.Contains(rpcErr.Message, "bbv1_not-valid") {
		t.Fatalf("error leaked secret or dummy: %q", rpcErr.Message)
	}
	if iv.app.snapshot.Load() != oldSnap {
		t.Fatal("failed snapshot.update replaced the snapshot")
	}

	dummy := params.Snapshot.Credentials[0].Dummy
	newCreds := []vault.Credential{{
		Name:         "example",
		Secret:       "new-secret",
		Dummy:        dummy,
		Hosts:        []string{"example.com"},
		PathPrefixes: []string{"/"},
		Placements:   []string{"header:Authorization"},
		UpdatedAt:    time.Unix(1700000100, 0).UTC(),
	}}
	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate,
		vault.SnapshotUpdateParams{Snapshot: vault.SnapshotData{Version: 2, Credentials: newCreds}}, &res); err != nil {
		t.Fatalf("snapshot.update: %v", err)
	}
	if res.Version != 2 {
		t.Fatalf("snapshot.update result = %+v", res)
	}
	newSnap := iv.app.snapshot.Load()
	if newSnap == oldSnap || newSnap == nil || newSnap.Version() != 2 {
		t.Fatalf("snapshot pointer not replaced: new=%v old=%v", newSnap, oldSnap)
	}
	if oldCred, ok := oldSnap.Lookup("example"); !ok || oldCred.Secret != "old-secret" {
		t.Fatalf("old snapshot lost its credential: %+v ok=%v", oldCred, ok)
	}
	if newCred, ok := newSnap.Lookup("example"); !ok || newCred.Secret != "new-secret" {
		t.Fatalf("new snapshot credential = %+v ok=%v", newCred, ok)
	}

	if iv.app.reporter == nil {
		t.Fatal("reporter not initialized")
	}
	iv.app.reporter.Observe("api-key", "observed.example.com")
	select {
	case rep := <-iv.peer.auditCh:
		if rep.generation != 5 || len(rep.events) != 1 || rep.events[0] != (vault.AuditEvent{Credential: "api-key", Host: "observed.example.com"}) {
			t.Fatalf("audit.report = %+v, want generation 5", rep)
		}
	case <-ctx.Done():
		t.Fatal("audit.report not received")
	}
	if err := iv.conn.Call(ctx, vault.MethodHostsClear, vault.HostsClearParams{AuditGeneration: 6}, nil); err != nil {
		t.Fatalf("hosts.clear = %v", err)
	}
	iv.app.reporter.Observe("api-key", "observed.example.com")
	select {
	case rep := <-iv.peer.auditCh:
		if rep.generation != 6 || len(rep.events) != 1 || rep.events[0] != (vault.AuditEvent{Credential: "api-key", Host: "observed.example.com"}) {
			t.Fatalf("audit.report after hosts.clear = %+v, want generation 6", rep)
		}
	case <-ctx.Done():
		t.Fatal("audit.report after hosts.clear not received")
	}

	for _, badHost := range []string{"bad host", "Example.COM", "example.com.", "example.com:443", ""} {
		if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
			vault.CloseIdleConnectionsParams{Hosts: []string{badHost}}, nil); err == nil {
			t.Fatalf("connections.close accepted non-normalized/invalid host %q", badHost)
		} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
			t.Fatalf("invalid connections.close(%q) error = %v", badHost, err)
		}
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections, json.RawMessage(`{}`), nil); err == nil {
		t.Fatal("connections.close accepted missing hosts")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("missing hosts error = %v", err)
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
		vault.CloseIdleConnectionsParams{Hosts: []string{"example.com"}}, nil); err != nil {
		t.Fatalf("connections.close hosts = %v", err)
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
		vault.CloseIdleConnectionsParams{Hosts: []string{}}, nil); err != nil {
		t.Fatalf("connections.close all = %v", err)
	}

	// Direct unredirected connection to the in-process listener must be closed immediately.
	directConn, err := net.DialTimeout("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(iv.listenPort)), 2*time.Second)
	if err != nil {
		t.Fatalf("dial in-process listener: %v", err)
	}
	defer directConn.Close()
	_ = directConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var one [1]byte
	if n, err := directConn.Read(one[:]); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("direct connection should close immediately: n=%d err=%v", n, err)
	}

	if err := iv.conn.Call(ctx, "nope", struct{}{}, nil); err == nil {
		t.Fatal("unknown method succeeded")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeMethodNotFound {
		t.Fatalf("unknown method error = %v", err)
	}
}

func TestVaultSnapshotUpdateRejectsStaleAndConflictingVersions(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	params := testInitParams(t, 1, "sec-1", iv.listenPort, false)
	var initRes vault.InitResult
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &initRes); err != nil {
		t.Fatalf("init: %v", err)
	}
	var res vault.SnapshotResult

	d3 := "bbv1_" + strings.Repeat("a", 32)
	snap3 := vault.SnapshotData{
		Version: 3,
		Credentials: []vault.Credential{{
			Name:   "c3",
			Secret: "sec-3",
			Dummy:  d3,
			Hosts:  []string{"v3.example.com"},
		}},
	}
	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: snap3}, &res); err != nil {
		t.Fatalf("push v3: %v", err)
	}
	if res.Version != 3 || iv.app.snapshot.Load().Version() != 3 {
		t.Fatalf("after v3: res=%+v app=%d", res, iv.app.snapshot.Load().Version())
	}

	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: snap3}, &res); err != nil {
		t.Fatalf("repeat v3: %v", err)
	}
	if res.Version != 3 {
		t.Fatalf("repeat v3 version = %d, want 3", res.Version)
	}

	conflict3 := snap3
	conflict3.Credentials = []vault.Credential{{
		Name:   "c3",
		Secret: "other-sec-3",
		Dummy:  snap3.Credentials[0].Dummy,
		Hosts:  []string{"other.example.com"},
	}}
	var rpcErr *jsonrpc2.Error
	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: conflict3}, &res); err == nil {
		t.Fatal("conflicting v3 succeeded")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("conflicting v3 error = %v", err)
	}

	d2 := "bbv1_" + strings.Repeat("b", 32)
	stale2 := vault.SnapshotData{
		Version: 2,
		Credentials: []vault.Credential{{
			Name:   "c2",
			Secret: "sec-2",
			Dummy:  d2,
			Hosts:  []string{"v2.example.com"},
		}},
	}
	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: stale2}, &res); err == nil {
		t.Fatal("stale v2 succeeded")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("stale v2 error = %v", err)
	}
	if iv.app.snapshot.Load().Version() != 3 {
		t.Fatalf("snapshot reverted to %d, want 3", iv.app.snapshot.Load().Version())
	}
}

func TestVaultBinaryFlagErrors(t *testing.T) {
	cases := []struct {
		name     string
		args     []string
		wantCode int
		wantErr  string
	}{
		{"missing ctl-sock", nil, 2, "缺少 --ctl-sock"},
		{"positional arg", []string{"--ctl-sock", "/tmp/x", "extra"}, 2, "不接受位置参数"},
		{"unknown flag", []string{"--bogus-flag"}, 2, "flag provided but not defined"},
		{"missing socket file", []string{"--ctl-sock", filepath.Join(t.TempDir(), "does-not-exist.sock")}, 1, "连接控制 socket"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(vaultBinary, tc.args...)
			out, err := cmd.CombinedOutput()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || exitErr.ExitCode() != tc.wantCode {
				t.Fatalf("args %v: err=%v want exit %d\noutput:\n%s", tc.args, err, tc.wantCode, out)
			}
			if !strings.Contains(string(out), tc.wantErr) {
				t.Fatalf("args %v: output %q lacks %q", tc.args, out, tc.wantErr)
			}
		})
	}
}

func TestVaultAppPreInitInvalidInitAndUnknownFields(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Pre-init RPC rejection.
	var rpcErr *jsonrpc2.Error
	for _, tc := range []struct {
		method string
		params any
	}{
		{vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: vault.SnapshotData{Version: 1, Credentials: []vault.Credential{}}}},
		{vault.MethodHostsClear, vault.HostsClearParams{AuditGeneration: 1}},
		{vault.MethodCloseIdleConnections, vault.CloseIdleConnectionsParams{Hosts: []string{}}},
	} {
		err := iv.conn.Call(ctx, tc.method, tc.params, nil)
		if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInternal {
			t.Fatalf("pre-init %s error = %v, want CodeInternal", tc.method, err)
		}
	}

	// handleInit bad PEM, bad port, bad upstream_proxy, bad snapshot.
	base := testInitParams(t, 1, "secret", iv.listenPort, false)
	badInits := []struct {
		name           string
		mutate         func(*vault.InitParams)
		wantContains   string
		wantNotContain string
	}{
		{name: "bad cert PEM", mutate: func(p *vault.InitParams) { p.CACertPEM = "not-a-cert" }},
		{name: "bad key PEM", mutate: func(p *vault.InitParams) { p.CAKeyPEM = "not-a-key" }},
		{name: "wrong listen port", mutate: func(p *vault.InitParams) { p.ListenPort = iv.listenPort + 1 }},
		{name: "zero listen port", mutate: func(p *vault.InitParams) { p.ListenPort = 0 }},
		{name: "port collides with intercept", mutate: func(p *vault.InitParams) { p.InterceptTCPPorts = []int{80, iv.listenPort} }},
		{
			name:           "invalid upstream_proxy redacts password",
			mutate:         func(p *vault.InitParams) { p.UpstreamProxy = "http://user:proxy-secret-password@host:bad" },
			wantContains:   "upstream_proxy",
			wantNotContain: "proxy-secret-password",
		},
		{name: "bad snapshot dummy", mutate: func(p *vault.InitParams) { p.Snapshot.Credentials[0].Dummy = "bbv1_bad" }},
		{name: "negative snapshot version", mutate: func(p *vault.InitParams) { p.Snapshot.Version = -1 }},
		{name: "nil snapshot credentials", mutate: func(p *vault.InitParams) { p.Snapshot.Credentials = nil }},
	}
	for _, tc := range badInits {
		p := base
		p.Snapshot.Credentials = append([]vault.Credential(nil), base.Snapshot.Credentials...)
		p.InterceptTCPPorts = append([]int(nil), base.InterceptTCPPorts...)
		tc.mutate(&p)
		err := iv.conn.Call(ctx, vault.MethodInit, p, nil)
		if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
			t.Fatalf("bad init (%s) error = %v, want CodeInvalidParams", tc.name, err)
		}
		if tc.wantContains != "" && !strings.Contains(err.Error(), tc.wantContains) {
			t.Fatalf("bad init (%s) error = %v, want substring %q", tc.name, err, tc.wantContains)
		}
		if tc.wantNotContain != "" && strings.Contains(err.Error(), tc.wantNotContain) {
			t.Fatalf("bad init (%s) error leaked %q: %v", tc.name, tc.wantNotContain, err)
		}
		if iv.app.snapshot.Load() != nil {
			t.Fatalf("bad init (%s) stored a snapshot", tc.name)
		}
	}

	// Unknown fields rejected on init before initialization.
	rawInit, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	withExtra := append(rawInit[:len(rawInit)-1], []byte(`,"unknownField":123}`)...)
	err = iv.conn.Call(ctx, vault.MethodInit, json.RawMessage(withExtra), nil)
	if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("init with unknown field error = %v, want CodeInvalidParams", err)
	}

	// Valid init still succeeds after all rejected attempts.
	var initRes vault.InitResult
	if err := iv.conn.Call(ctx, vault.MethodInit, base, &initRes); err != nil {
		t.Fatalf("valid init after failures: %v", err)
	}

	// Unknown fields rejected on post-init RPCs.
	for _, tc := range []struct {
		method string
		raw    string
	}{
		{vault.MethodSnapshotUpdate, `{"snapshot":{"version":2,"credentials":[]},"extra":1}`},
		{vault.MethodHostsClear, `{"auditGeneration":1,"extra":true}`},
		{vault.MethodCloseIdleConnections, `{"hosts":[],"extra":"nope"}`},
	} {
		err := iv.conn.Call(ctx, tc.method, json.RawMessage(tc.raw), nil)
		if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
			t.Fatalf("%s unknown field error = %v, want CodeInvalidParams", tc.method, err)
		}
	}

	// Notification ignored without breaking subsequent calls.
	if err := iv.conn.Notify(ctx, vault.MethodHostsClear, vault.HostsClearParams{AuditGeneration: 99}); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections, vault.CloseIdleConnectionsParams{Hosts: []string{}}, nil); err != nil {
		t.Fatalf("call after Notify: %v", err)
	}
}

func hasNetAdminCap() bool {
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&hdr, &data[0]); err != nil {
		return false
	}
	eff := uint64(data[0].Effective) | uint64(data[1].Effective)<<32
	return eff&(uint64(1)<<unix.CAP_NET_ADMIN) != 0
}

func TestVaultHandleConnectionRejectsNonInterceptedPortAndLocalAddr(t *testing.T) {
	if !hasNetAdminCap() {
		t.Skip("需要 CAP_NET_ADMIN，跳过真实 nftables 重定向连接测试")
	}
	_ = netfilter.Remove()
	t.Cleanup(func() { _ = netfilter.Remove() })

	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Find a non-loopback local IPv4 interface address so nftables output_nat redirects it (non-127/8).
	var localNonLoop net.IP
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				if v4 := ipn.IP.To4(); v4 != nil && !v4.IsLoopback() {
					localNonLoop = v4
					break
				}
			}
		}
		if localNonLoop != nil {
			break
		}
	}
	if localNonLoop == nil {
		t.Skip("找不到非回环 IPv4 接口地址")
	}

	interceptedPort := freeLoopbackPort(t)
	uninterceptedPort := freeLoopbackPort(t)
	for uninterceptedPort == interceptedPort || uninterceptedPort == iv.listenPort {
		uninterceptedPort = freeLoopbackPort(t)
	}
	params := testInitParams(t, 1, "secret", iv.listenPort, false)
	params.InterceptTCPPorts = []int{interceptedPort}
	var initRes vault.InitResult
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &initRes); err != nil {
		t.Fatalf("init: %v", err)
	}

	// Redirect both ports to vault's listenPort; vault only allows interceptedPort and rejects local interface IPs.
	if err := netfilter.Install(netfilter.Config{
		SkUID:             uint32(os.Getuid()),
		InterceptTCPPorts: []int{interceptedPort, uninterceptedPort},
		ListenPort:        uint16(iv.listenPort),
	}); err != nil {
		t.Fatalf("netfilter.Install: %v", err)
	}

	checkClosed := func(label string, port int) {
		t.Helper()
		conn, err := net.DialTimeout("tcp4", net.JoinHostPort(localNonLoop.String(), strconv.Itoa(port)), 2*time.Second)
		if err != nil {
			t.Fatalf("%s dial: %v", label, err)
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var b [1]byte
		if n, err := conn.Read(b[:]); n != 0 || !errors.Is(err, io.EOF) {
			t.Fatalf("%s expected immediate close, got n=%d err=%v", label, n, err)
		}
	}
	checkClosed("non-intercepted port", uninterceptedPort)
	checkClosed("local interface address", interceptedPort)
}

func TestSnapshotsEqualDiffMatrix(t *testing.T) {
	d1, err := vault.NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	d2, err := vault.NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	baseCred := func() vault.Credential {
		return vault.Credential{
			Name:          "api",
			Secret:        "secret-1",
			Dummy:         d1,
			Hosts:         []string{"api.example.com"},
			PathPrefixes:  []string{"/v1"},
			Placements:    []string{"header:Authorization"},
			ApplyToHTTP:   false,
			CleanResponse: true,
		}
	}
	makeSnap := func(version int64, creds ...vault.Credential) *vault.Snapshot {
		t.Helper()
		snap, err := vault.NewSnapshot(version, creds)
		if err != nil {
			t.Fatalf("NewSnapshot: %v", err)
		}
		return snap
	}

	base := makeSnap(5, baseCred())
	same := makeSnap(5, baseCred())
	if !snapshotsEqual(base, base) {
		t.Fatal("snapshotsEqual(base, base) = false, want true")
	}
	if !snapshotsEqual(base, same) {
		t.Fatal("snapshotsEqual(base, same) = false, want true")
	}
	if snapshotsEqual(base, nil) || snapshotsEqual(nil, base) {
		t.Fatal("snapshotsEqual with nil = true, want false")
	}
	if !snapshotsEqual(nil, nil) {
		t.Fatal("snapshotsEqual(nil, nil) = false, want true")
	}
	if snapshotsEqual(base, makeSnap(6, baseCred())) {
		t.Fatal("snapshotsEqual ignored version difference")
	}
	otherCred := baseCred()
	otherCred.Name = "api2"
	otherCred.Dummy = d2
	if snapshotsEqual(base, makeSnap(5, baseCred(), otherCred)) {
		t.Fatal("snapshotsEqual ignored credential slice length difference")
	}

	cases := []struct {
		name   string
		mutate func(*vault.Credential)
	}{
		{"Name", func(c *vault.Credential) { c.Name = "other" }},
		{"Secret", func(c *vault.Credential) { c.Secret = "secret-2" }},
		{"Dummy", func(c *vault.Credential) { c.Dummy = d2 }},
		{"ApplyToHTTP", func(c *vault.Credential) { c.ApplyToHTTP = true }},
		{"CleanResponse", func(c *vault.Credential) { c.CleanResponse = false }},
		{"Hosts", func(c *vault.Credential) { c.Hosts = []string{"other.example.com"} }},
		{"PathPrefixes", func(c *vault.Credential) { c.PathPrefixes = []string{"/v2"} }},
		{"Placements", func(c *vault.Credential) { c.Placements = []string{"query:token"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := baseCred()
			tc.mutate(&c)
			diff := makeSnap(5, c)
			if snapshotsEqual(base, diff) {
				t.Fatalf("snapshotsEqual failed to detect difference in %s", tc.name)
			}
		})
	}
}

func TestVaultAppHandleInitAfterShutdown(t *testing.T) {
	app := newVaultApp(context.Background(), log.New(io.Discard, "", 0))
	port := freeLoopbackPort(t)
	app.listenPort = port
	if err := app.shutdown(); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	params := testInitParams(t, 1, "secret", port, false)
	_, err := app.handleInit(nil, params)
	var rpcErr *vault.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInternal || !strings.Contains(rpcErr.Message, "正在关闭") {
		t.Fatalf("handleInit after shutdown = %v, want CodeInternal closing error", err)
	}
	if app.snapshot.Load() != nil {
		t.Fatal("handleInit after shutdown stored snapshot")
	}
}
