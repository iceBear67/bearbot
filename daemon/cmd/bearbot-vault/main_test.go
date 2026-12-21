package main

import (
	"bytes"
	"context"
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

type daemonPeer struct {
	mu      sync.Mutex
	ready   []vault.ReadyParams
	audits  [][]string
	readyCh chan vault.ReadyParams
	auditCh chan []string
}

func newDaemonPeer() *daemonPeer {
	return &daemonPeer{
		readyCh: make(chan vault.ReadyParams, 16),
		auditCh: make(chan []string, 32),
	}
}

func (p *daemonPeer) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	if req.Notif {
		return
	}
	switch req.Method {
	case vault.MethodReady:
		var params vault.ReadyParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: vault.CodeInvalidParams, Message: err.Error()})
			return
		}
		p.mu.Lock()
		p.ready = append(p.ready, params)
		p.mu.Unlock()
		select {
		case p.readyCh <- params:
		default:
		}
		_ = conn.Reply(ctx, req.ID, vault.AckResult{OK: true})
	case vault.MethodAuditReport:
		var params vault.AuditReportParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: vault.CodeInvalidParams, Message: err.Error()})
			return
		}
		copied := append([]string(nil), params.Hosts...)
		p.mu.Lock()
		p.audits = append(p.audits, copied)
		p.mu.Unlock()
		select {
		case p.auditCh <- copied:
		default:
		}
		_ = conn.Reply(ctx, req.ID, vault.AckResult{OK: true})
	default:
		_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{
			Code:    vault.CodeMethodNotFound,
			Message: "Method not found: " + req.Method,
		})
	}
}

func testInitParams(t *testing.T, version int64, secret string, ipv6 bool) vault.InitParams {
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
		ListenPort:        config.VaultListenPort,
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
	params := testInitParams(t, 1, secret, ipv6)
	dummy := params.Snapshot.Credentials[0].Dummy

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var res vault.SnapshotResult
	if err := vp.conn.Call(ctx, vault.MethodInit, params, &res); err != nil {
		t.Fatalf("init: %v; output:\n%s", err, vp.output.String())
	}
	if res.Version != 1 {
		t.Fatalf("init result = %+v", res)
	}
	select {
	case ready := <-vp.peer.readyCh:
		if ready.Version != 1 || ready.ListenPort != config.VaultListenPort || ready.IPv6Available != ipv6 {
			t.Fatalf("ready params = %+v", ready)
		}
	case <-ctx.Done():
		t.Fatalf("vault did not report ready; output:\n%s", vp.output.String())
	}

	limits, err := os.ReadFile(fmt.Sprintf("/proc/%d/limits", vp.cmd.Process.Pid))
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
	app     *vaultApp
	peer    *daemonPeer
	conn    *jsonrpc2.Conn
	ln      *net.UnixListener
	dir     string
	cancel  context.CancelFunc
	cleanup func()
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
	app := newVaultApp(context.Background(), logger)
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
		app: app, peer: peer, conn: conn, ln: ln, dir: dir, cancel: cancel,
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

func TestVaultInitRejectsInvalidUpstreamProxy(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	params := testInitParams(t, 1, "secret", false)
	params.UpstreamProxy = "http://user:proxy-secret-password@host:bad"
	var res vault.SnapshotResult
	err := iv.conn.Call(ctx, vault.MethodInit, params, &res)
	if err == nil {
		t.Fatal("init accepted an invalid upstream_proxy")
	}
	var rpcErr *jsonrpc2.Error
	if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("init error = %v, want invalid params", err)
	}
	if strings.Contains(err.Error(), "proxy-secret-password") {
		t.Fatalf("init error leaked proxy password: %v", err)
	}
	if !strings.Contains(err.Error(), "upstream_proxy") {
		t.Fatalf("init error = %v, want upstream_proxy message", err)
	}
	if iv.app.snapshot.Load() != nil {
		t.Fatal("invalid init stored a snapshot")
	}
}

func TestVaultAppSnapshotUpdateAndControlOps(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	params := testInitParams(t, 1, "old-secret", false)
	var res vault.SnapshotResult
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &res); err != nil {
		t.Fatalf("init: %v", err)
	}
	if res.Version != 1 {
		t.Fatalf("init result = %+v", res)
	}
	select {
	case ready := <-iv.peer.readyCh:
		if ready.Version != 1 || ready.ListenPort != config.VaultListenPort || ready.IPv6Available {
			t.Fatalf("ready params = %+v", ready)
		}
	case <-ctx.Done():
		t.Fatal("vault did not report ready")
	}
	oldSnap := iv.app.snapshot.Load()
	if oldSnap == nil || oldSnap.Version() != 1 {
		t.Fatalf("initial snapshot = %v", oldSnap)
	}

	// A second init is rejected.
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &res); err == nil {
		t.Fatal("second init succeeded")
	}

	// Invalid update keeps the old snapshot and does not leak secrets in the
	// error response.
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

	// An unknown field is rejected strictly.
	err = iv.conn.Call(ctx, vault.MethodSnapshotUpdate, map[string]any{
		"snapshot": vault.SnapshotData{Version: 2, Credentials: params.Snapshot.Credentials},
		"extra":    true,
	}, &res)
	if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("unknown field error = %v", err)
	}

	// A valid update atomically replaces the snapshot; old references keep
	// their immutable version.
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

	// Audit reports from the vault reporter reach the daemon peer.
	if iv.app.reporter == nil {
		t.Fatal("reporter not initialized")
	}
	iv.app.reporter.Observe("observed.example.com")
	select {
	case hosts := <-iv.peer.auditCh:
		if len(hosts) != 1 || hosts[0] != "observed.example.com" {
			t.Fatalf("audit.report hosts = %v", hosts)
		}
	case <-ctx.Done():
		t.Fatal("audit.report not received")
	}
	var ack vault.AckResult
	if err := iv.conn.Call(ctx, vault.MethodHostsClear, vault.HostsClearParams{AuditGeneration: 1}, &ack); err != nil || !ack.OK {
		t.Fatalf("hosts.clear = %+v, %v", ack, err)
	}
	// hosts.clear resets the vault's LRU, so the same host observed again
	// within 60 seconds is reported immediately.
	iv.app.reporter.Observe("observed.example.com")
	select {
	case hosts := <-iv.peer.auditCh:
		if len(hosts) != 1 || hosts[0] != "observed.example.com" {
			t.Fatalf("audit.report after hosts.clear = %v", hosts)
		}
	case <-ctx.Done():
		t.Fatal("audit.report after hosts.clear not received")
	}

	// Idle connection control validates hosts and accepts empty lists.
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
		vault.CloseIdleConnectionsParams{Hosts: []string{"bad host"}}, &ack); err == nil {
		t.Fatal("connections.close accepted an invalid host")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeInvalidParams {
		t.Fatalf("invalid connections.close error = %v", err)
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
		vault.CloseIdleConnectionsParams{Hosts: []string{"example.com"}}, &ack); err != nil || !ack.OK {
		t.Fatalf("connections.close hosts = %+v, %v", ack, err)
	}
	if err := iv.conn.Call(ctx, vault.MethodCloseIdleConnections,
		vault.CloseIdleConnectionsParams{Hosts: []string{}}, &ack); err != nil || !ack.OK {
		t.Fatalf("connections.close all = %+v, %v", ack, err)
	}

	// Unknown methods are rejected.
	if err := iv.conn.Call(ctx, "nope", struct{}{}, &ack); err == nil {
		t.Fatal("unknown method succeeded")
	} else if !errors.As(err, &rpcErr) || rpcErr.Code != vault.CodeMethodNotFound {
		t.Fatalf("unknown method error = %v", err)
	}
}

func TestVaultSnapshotUpdateRejectsStaleAndConflictingVersions(t *testing.T) {
	iv := startInProcessVault(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	params := testInitParams(t, 1, "sec-1", false)
	var res vault.SnapshotResult
	if err := iv.conn.Call(ctx, vault.MethodInit, params, &res); err != nil {
		t.Fatalf("init: %v", err)
	}
	select {
	case <-iv.peer.readyCh:
	case <-ctx.Done():
		t.Fatal("vault did not report ready")
	}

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

	// Same version with identical content is idempotent.
	if err := iv.conn.Call(ctx, vault.MethodSnapshotUpdate, vault.SnapshotUpdateParams{Snapshot: snap3}, &res); err != nil {
		t.Fatalf("repeat v3: %v", err)
	}
	if res.Version != 3 {
		t.Fatalf("repeat v3 version = %d, want 3", res.Version)
	}

	// Same version with different content is rejected.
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

	// Older version is rejected and snapshot stays at v3.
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
