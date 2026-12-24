package vault

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"github.com/sourcegraph/jsonrpc2"
)

func parseTestConfig(t *testing.T, tomlText string) *config.Config {
	t.Helper()
	cfg, err := config.Parse([]byte(tomlText))
	if err != nil {
		t.Fatalf("parse config: %v", err)
	}
	return cfg
}

func TestRuntimeDisabledCleanupRootless(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")

	if err := os.MkdirAll(filepath.Dir(paths.VaultRootCert), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.VaultRootCert, []byte("residual root"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(paths.VaultCABundle), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.VaultCABundle, []byte("residual bundle"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := CleanupDisabled(paths, users); err != nil {
		t.Fatalf("CleanupDisabled rootless: %v", err)
	}
	for _, p := range []string{paths.VaultRootCert, paths.VaultCABundle} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("rootless cleanup must skip %s: %v", p, err)
		}
	}

	rt, err := NewRuntime(RuntimeOptions{
		Paths:  paths,
		Users:  users,
		Config: cfg,
		Logger: discardSlog(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if rt.Enabled() {
		t.Fatal("Runtime.Enabled true for disabled config")
	}
	if rt.Log() == nil {
		t.Fatal("Runtime.Log is nil")
	}
	if rt.Manager() != nil {
		t.Fatal("Manager is non-nil before Start")
	}
	info := rt.Info()
	if info.Enabled || info.Running || info.Ready || info.Connected || info.PID != nil || info.Starts != 0 {
		t.Fatalf("unexpected disabled Info: %+v", info)
	}
	if err := rt.CleanupDisabled(); err != nil {
		t.Fatalf("Runtime.CleanupDisabled: %v", err)
	}
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("disabled Start rootless: %v", err)
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("second Stop: %v", err)
	}
	for _, p := range []string{paths.VaultRootCert, paths.VaultCABundle} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("disabled Start/Stop must skip %s in rootless mode: %v", p, err)
		}
	}
}

func TestRuntimeEnabledRejectedRootless(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n")
	rt, err := NewRuntime(RuntimeOptions{
		Paths:  paths,
		Users:  users,
		Config: cfg,
		Logger: discardSlog(),
	})
	if err != nil {
		t.Fatal(err)
	}
	err = rt.Start(context.Background())
	if err == nil || !strings.Contains(err.Error(), "--rootless") {
		t.Fatalf("enabled Start in rootless mode = %v, want rootless error", err)
	}
	if _, statErr := os.Stat(paths.VaultDB); !os.IsNotExist(statErr) {
		t.Fatalf("vault database was created despite validation failure: %v", statErr)
	}
	if rt.Manager() != nil {
		t.Fatal("Manager non-nil after failed Start")
	}
	if info := rt.Info(); info.Running || info.Ready || info.Connected || info.PID != nil {
		t.Fatalf("Info after failed Start = %+v", info)
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("Stop after failed Start: %v", err)
	}
}

func TestNewRuntimeValidatesOptions(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")
	if _, err := NewRuntime(RuntimeOptions{Paths: paths, Config: cfg}); err == nil {
		t.Fatal("NewRuntime accepted nil users")
	}
	if _, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users}); err == nil {
		t.Fatal("NewRuntime accepted nil config")
	}
	if _, err := NewRuntime(RuntimeOptions{Users: users, Config: cfg}); err == nil {
		t.Fatal("NewRuntime accepted empty paths")
	}
}

func TestPrepareVaultLogModeUnderUmask(t *testing.T) {
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")
	rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog()})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.prepareVaultLog(); err != nil {
		t.Fatalf("prepareVaultLog: %v", err)
	}
	info, err := os.Stat(paths.VaultLog)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("vault.log mode = %04o, want 0600", info.Mode().Perm())
	}
	dirInfo, err := os.Stat(filepath.Dir(paths.VaultLog))
	if err != nil {
		t.Fatal(err)
	}
	if dirInfo.Mode().Perm() != 0o755 {
		t.Fatalf("logs dir mode = %04o, want 0755", dirInfo.Mode().Perm())
	}
}

func TestRuntimeConfirmedSnapshotOnRemoveAfterSyncFailure(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")
	rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog()})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	m, err := NewManager(store, ManagerOptions{
		SyncTimeout:  80 * time.Millisecond,
		Sync:         rt.syncSnapshot,
		OnRemove:     rt.handleRemove,
		OnClearHosts: rt.clearHosts,
	})
	if err != nil {
		t.Fatal(err)
	}

	rt.mu.Lock()
	rt.manager = m
	rt.mu.Unlock()
	rt.endpoint = newControlEndpoint(nil, discardSlog())

	var mu sync.Mutex
	failUpdate := false
	blockUpdate := false
	blockEntered := make(chan struct{}, 1)
	blockRelease := make(chan struct{})
	blockFinished := make(chan struct{}, 1)
	var closedHosts [][]string

	daemonSock, vaultSock := net.Pipe()
	defer daemonSock.Close()
	defer vaultSock.Close()

	vaultHandler := jsonrpc2.HandlerWithError(func(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
		switch req.Method {
		case MethodSnapshotUpdate:
			var params SnapshotUpdateParams
			if err := DecodeParams(req.Params, &params); err != nil {
				return nil, err
			}
			mu.Lock()
			fail := failUpdate
			block := blockUpdate
			mu.Unlock()
			if block {
				select {
				case blockEntered <- struct{}{}:
				default:
				}
				<-blockRelease
				defer func() {
					select {
					case blockFinished <- struct{}{}:
					default:
					}
				}()
			}
			if fail {
				return nil, errors.New("simulated sync failure")
			}
			return SnapshotResult{Version: params.Snapshot.Version}, nil
		case MethodCloseIdleConnections:
			var params CloseIdleConnectionsParams
			if err := DecodeParams(req.Params, &params); err != nil {
				return nil, err
			}
			mu.Lock()
			closedHosts = append(closedHosts, append([]string(nil), params.Hosts...))
			mu.Unlock()
			return struct{}{}, nil
		default:
			return nil, &jsonrpc2.Error{Code: CodeMethodNotFound, Message: "not found"}
		}
	})
	vaultConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(vaultSock), vaultHandler)
	defer vaultConn.Close()
	daemonConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(daemonSock), jsonrpc2.AsyncHandler(rt.endpoint))
	defer daemonConn.Close()

	rt.mu.Lock()
	rt.active = daemonConn
	rt.ready = true
	rt.mu.Unlock()

	res, err := m.AddWithOptions("cred1", "sec-1", []string{"a.example.test"}, nil, nil, false, false)
	if err != nil || !res.Synced {
		t.Fatalf("Add cred1 = %+v, %v", res, err)
	}

	mu.Lock()
	failUpdate = true
	mu.Unlock()
	res, err = m.UpdateFieldsWithOptions("cred1", ptr([]string{"b.example.test"}), nil, nil, nil, nil)
	if err != nil {
		t.Fatalf("Update cred1: %v", err)
	}
	if res.Synced || res.SyncErr == nil {
		t.Fatalf("expected Update sync failure, got %+v", res)
	}

	if _, err := m.Remove("cred1"); err != nil {
		t.Fatalf("Remove cred1: %v", err)
	}
	mu.Lock()
	if len(closedHosts) != 1 || len(closedHosts[0]) != 0 {
		t.Fatalf("closedHosts after sync failure = %v, want [[]]", closedHosts)
	}
	closedHosts = nil
	failUpdate = false
	mu.Unlock()

	res, err = m.AddWithOptions("cred2", "sec-2", []string{"a.example.test"}, nil, nil, false, false)
	if err != nil || !res.Synced {
		t.Fatalf("Add cred2 = %+v, %v", res, err)
	}
	// Slow-but-succeeding snapshot.update after SyncTimeout (failUpdate must be false!).
	mu.Lock()
	blockUpdate = true
	failUpdate = false
	mu.Unlock()
	res, err = m.UpdateFieldsWithOptions("cred2", ptr([]string{"c.example.test"}), nil, nil, nil, nil)
	if err != nil || res.SyncErr == nil || !errors.Is(res.SyncErr, context.DeadlineExceeded) {
		t.Fatalf("expected Update timeout, got %+v, %v", res, err)
	}
	select {
	case <-blockEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("blocked snapshot.update never entered handler")
	}
	close(blockRelease)
	select {
	case <-blockFinished:
	case <-time.After(2 * time.Second):
		t.Fatal("blocked snapshot.update did not finish after release")
	}
	mu.Lock()
	blockUpdate = false
	mu.Unlock()
	if _, err := m.Remove("cred2"); err != nil {
		t.Fatalf("Remove cred2: %v", err)
	}
	mu.Lock()
	if len(closedHosts) != 1 || len(closedHosts[0]) != 0 {
		t.Fatalf("closedHosts after slow-succeeding timeout = %v, want [[]]", closedHosts)
	}
	mu.Unlock()
}

func TestRuntimeClearHostsOffline(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")
	rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog()})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	audit, err := OpenAuditLog(testDBPath(t, "vault-audit.db"), AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	m, err := NewManager(store, ManagerOptions{
		OnClearHosts: rt.clearHosts,
		Audit:        audit,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	rt.endpoint = newControlEndpoint(audit, discardSlog())
	if err := audit.Report(testAuditEvents([]string{"offline.example.com"})); err != nil {
		t.Fatal(err)
	}
	if err := m.ClearHosts(); err != nil {
		t.Fatalf("ClearHosts while vault offline: %v", err)
	}
	hosts, err := m.Hosts()
	if err != nil || len(hosts) != 0 {
		t.Fatalf("Hosts after offline ClearHosts = %v, %v", hosts, err)
	}
	if got := rt.endpoint.currentAuditGeneration(); got != 1 {
		t.Fatalf("audit generation after offline clear = %d, want 1", got)
	}
}

func TestRuntimeChildHelperProcess(t *testing.T) {
	mode := os.Getenv("BEARBOT_TEST_VAULT_CHILD")
	if mode == "" {
		return
	}
	sock := os.Getenv("BEARBOT_TEST_CTL_SOCK")
	switch mode {
	case "exit-immediately":
		os.Exit(0)
	case "dial-and-hold":
		nc, err := net.Dial("unix", sock)
		if err != nil {
			os.Exit(2)
		}
		_, _ = io.Copy(io.Discard, nc)
		_ = nc.Close()
		os.Exit(0)
	case "init-responder":
		nc, err := net.Dial("unix", sock)
		if err != nil {
			os.Exit(2)
		}
		initMode := os.Getenv("BEARBOT_TEST_INIT_MODE")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		handler := jsonrpc2.HandlerWithError(func(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
			if req.Method != MethodInit {
				return nil, &jsonrpc2.Error{Code: CodeMethodNotFound, Message: "not found"}
			}
			var params InitParams
			if err := DecodeParams(req.Params, &params); err != nil {
				return nil, &jsonrpc2.Error{Code: CodeInvalidParams, Message: err.Error()}
			}
			switch initMode {
			case "ok":
				return InitResult{Version: params.Snapshot.Version, ListenPort: params.ListenPort, IPv6Available: params.IPv6Available}, nil
			case "wrong-version":
				return InitResult{Version: params.Snapshot.Version + 1, ListenPort: params.ListenPort, IPv6Available: params.IPv6Available}, nil
			case "wrong-port":
				return InitResult{Version: params.Snapshot.Version, ListenPort: params.ListenPort + 1, IPv6Available: params.IPv6Available}, nil
			case "wrong-ipv6":
				return InitResult{Version: params.Snapshot.Version, ListenPort: params.ListenPort, IPv6Available: !params.IPv6Available}, nil
			case "rpc-error":
				return nil, &jsonrpc2.Error{Code: CodeInvalidParams, Message: "init rejected"}
			default:
				return nil, &jsonrpc2.Error{Code: CodeInternal, Message: "unknown mode"}
			}
		})
		conn := jsonrpc2.NewConn(ctx, jsonrpc2.NewPlainObjectStream(nc), handler)
		<-conn.DisconnectNotify()
		_ = conn.Close()
		os.Exit(0)
	default:
		os.Exit(3)
	}
}

func newShortRuntimePaths(t *testing.T) layout.Paths {
	t.Helper()
	dir, err := os.MkdirTemp("", "bvr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	paths, err := layout.NewPaths(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(paths.VaultCtlSock), 0o755); err != nil {
		t.Fatal(err)
	}
	return paths
}

func startChildHelper(t *testing.T, mode, sock, initMode string) *proc.Process {
	t.Helper()
	env := append(os.Environ(),
		"BEARBOT_TEST_VAULT_CHILD="+mode,
		"BEARBOT_TEST_CTL_SOCK="+sock,
		"BEARBOT_TEST_INIT_MODE="+initMode,
	)
	p, err := proc.Start(proc.Spec{
		Path: os.Args[0],
		Args: []string{"-test.run=^TestRuntimeChildHelperProcess$"},
		Env:  env,
		Dir:  filepath.Dir(sock),
	})
	if err != nil {
		t.Fatalf("start child helper (%s): %v", mode, err)
	}
	t.Cleanup(func() {
		if !p.Exited() {
			_ = p.Terminate(2 * time.Second)
		}
	})
	return p
}

func TestRuntimeListenControlAndPeerCredentials(t *testing.T) {
	paths := newShortRuntimePaths(t)
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	users.Vault = users.Root
	users.VaultGroup = users.Root.GID
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n")

	// Pre-create stale socket file to verify listenControl removes it.
	if err := os.WriteFile(paths.VaultCtlSock, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog()})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.listenControl(); err != nil {
		t.Fatalf("listenControl: %v", err)
	}
	info, err := os.Stat(paths.VaultCtlSock)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o660 {
		t.Fatalf("ctl sock mode = %04o, want 0660", info.Mode().Perm())
	}

	// PID mismatch: our own process dials while waiting for child p, so acceptChildConn must reject & close our conn.
	p := startChildHelper(t, "dial-and-hold", paths.VaultCtlSock, "")
	type acceptRes struct {
		conn *net.UnixConn
		err  error
	}
	acceptedCh := make(chan acceptRes, 1)
	go func() {
		nc, err := rt.acceptChildConn(p)
		acceptedCh <- acceptRes{conn: nc, err: err}
	}()
	wrongPIDConn, err := net.Dial("unix", paths.VaultCtlSock)
	if err != nil {
		t.Fatalf("dial with wrong PID: %v", err)
	}
	defer wrongPIDConn.Close()
	_ = wrongPIDConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var buf [1]byte
	if n, err := wrongPIDConn.Read(buf[:]); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("wrong-PID connection should be closed immediately: n=%d err=%v", n, err)
	}
	// Real child p (same UID, matching PID) is accepted.
	select {
	case res := <-acceptedCh:
		if res.err != nil {
			t.Fatalf("acceptChildConn for matching child: %v", res.err)
		}
		cred, err := peerCredentials(res.conn)
		if err != nil || int(cred.Pid) != p.PID() || cred.Uid != users.Vault.UID {
			_ = res.conn.Close()
			t.Fatalf("accepted peerCredentials = %+v err=%v, want pid=%d uid=%d", cred, err, p.PID(), users.Vault.UID)
		}
		_ = res.conn.Close()
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for matching child connection")
	}

	// UID mismatch: child connects with right PID, but users.Vault.UID does not match child's UID -> rejected.
	pathsUID := newShortRuntimePaths(t)
	badUIDUsers, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	badUIDUsers.Vault = layout.User{UID: uint32(os.Getuid()) + 1, GID: uint32(os.Getgid())}
	badUIDUsers.VaultGroup = uint32(os.Getgid())
	rtUID, err := NewRuntime(RuntimeOptions{Paths: pathsUID, Users: badUIDUsers, Config: cfg, Logger: discardSlog()})
	if err != nil {
		t.Fatal(err)
	}
	defer rtUID.Stop()
	if err := rtUID.listenControl(); err != nil {
		t.Fatalf("listenControl (UID mismatch): %v", err)
	}
	pUID := startChildHelper(t, "dial-and-hold", pathsUID.VaultCtlSock, "")
	uidErrCh := make(chan error, 1)
	go func() {
		nc, err := rtUID.acceptChildConn(pUID)
		if nc != nil {
			_ = nc.Close()
		}
		uidErrCh <- err
	}()
	// Child's dial-and-hold exits once the rejected socket is closed by acceptChildConn, causing acceptChildConn to report child exit.
	select {
	case err := <-uidErrCh:
		if err == nil || !strings.Contains(err.Error(), "退出") {
			t.Fatalf("acceptChildConn with UID mismatch = %v, want child exit after rejection", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("UID mismatch child connection was not rejected")
	}

	// Child exiting before connecting returns exit error.
	pExit := startChildHelper(t, "exit-immediately", paths.VaultCtlSock, "")
	if nc, err := rt.acceptChildConn(pExit); err == nil {
		_ = nc.Close()
		t.Fatal("acceptChildConn succeeded for exited child")
	}

	// peerCredentials(nil) returns error.
	if _, err := peerCredentials(nil); err == nil {
		t.Fatal("peerCredentials(nil) succeeded")
	}
}

func TestRuntimeWaitAndInitChildAndMismatch(t *testing.T) {
	cases := []struct {
		name      string
		initMode  string
		wantErr   string
		wantReady bool
	}{
		{"ok", "ok", "", true},
		{"wrong version", "wrong-version", "初始化确认版本", false},
		{"wrong listen port", "wrong-port", "监听端口", false},
		{"wrong ipv6", "wrong-ipv6", "IPv6", false},
		{"rpc error", "rpc-error", "init rejected", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths := newShortRuntimePaths(t)
			users, err := layout.LookupUsers(true)
			if err != nil {
				t.Fatal(err)
			}
			users.Vault = users.Root
			users.VaultGroup = users.Root.GID
			cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n")
			store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
			if err != nil {
				t.Fatal(err)
			}
			m, err := NewManager(store, ManagerOptions{})
			if err != nil {
				_ = store.Close()
				t.Fatal(err)
			}
			if _, err := m.AddWithOptions("c1", "sec-1", []string{"api.example.com"}, nil, nil, false, false); err != nil {
				_ = m.Close()
				t.Fatal(err)
			}
			rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog(), Manager: m})
			if err != nil {
				_ = m.Close()
				t.Fatal(err)
			}
			defer rt.Stop()
			rt.caCertPEM, rt.caKeyPEM = []byte("cert-pem"), []byte("key-pem")
			rt.endpoint = newControlEndpoint(nil, discardSlog())
			if err := rt.listenControl(); err != nil {
				t.Fatalf("listenControl: %v", err)
			}

			p := startChildHelper(t, "init-responder", paths.VaultCtlSock, tc.initMode)
			version, err := rt.waitAndInitChild(p)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("waitAndInitChild(%s) = version %d, err %v; want error containing %q", tc.initMode, version, err, tc.wantErr)
				}
				if info := rt.Info(); info.Ready || info.Connected {
					t.Fatalf("failed init left runtime ready/connected: %+v", info)
				}
				return
			}
			if err != nil || version != 1 {
				t.Fatalf("waitAndInitChild(ok) = version %d, err %v", version, err)
			}
			if info := rt.Info(); !info.Ready || !info.Connected {
				t.Fatalf("successful init Info = %+v", info)
			}
		})
	}
}

func TestRuntimeSetAuditObserverAndClearHostsOnline(t *testing.T) {
	paths := newShortRuntimePaths(t)
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg := parseTestConfig(t, "[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n")
	audit, err := OpenAuditLog(testDBPath(t, "vault-audit.db"), AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		_ = audit.Close()
		t.Fatal(err)
	}
	rt, err := NewRuntime(RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: discardSlog()})
	if err != nil {
		_ = store.Close()
		_ = audit.Close()
		t.Fatal(err)
	}
	defer rt.Stop()
	m, err := NewManager(store, ManagerOptions{OnClearHosts: rt.clearHosts, Audit: audit})
	if err != nil {
		_ = store.Close()
		_ = audit.Close()
		t.Fatal(err)
	}
	rt.mu.Lock()
	rt.manager = m
	rt.mu.Unlock()

	var observed atomic.Int32
	rt.SetAuditObserver(func() { observed.Add(1) })
	rt.endpoint = newControlEndpoint(audit, discardSlog())
	rt.endpoint.onAuditChange = rt.notifyAuditChange

	var mu sync.Mutex
	failClear := false
	var clearGens []uint64

	daemonSock, vaultSock := net.Pipe()
	defer daemonSock.Close()
	defer vaultSock.Close()

	vaultConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(vaultSock),
		jsonrpc2.HandlerWithError(func(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
			if req.Method != MethodHostsClear {
				return nil, &jsonrpc2.Error{Code: CodeMethodNotFound, Message: "not found"}
			}
			var params HostsClearParams
			if err := DecodeParams(req.Params, &params); err != nil {
				return nil, &jsonrpc2.Error{Code: CodeInvalidParams, Message: err.Error()}
			}
			mu.Lock()
			fail := failClear
			clearGens = append(clearGens, params.AuditGeneration)
			mu.Unlock()
			if fail {
				return nil, &jsonrpc2.Error{Code: CodeInternal, Message: "hosts clear failed"}
			}
			return struct{}{}, nil
		}))
	defer vaultConn.Close()
	daemonConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(daemonSock),
		jsonrpc2.AsyncHandler(rt.endpoint))
	defer daemonConn.Close()

	rt.mu.Lock()
	rt.active = daemonConn
	rt.ready = true
	rt.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := SendAuditReportWithGeneration(ctx, vaultConn, []AuditEvent{{Credential: "api", Host: "obs.example.com"}}, 0); err != nil {
		t.Fatalf("audit.report: %v", err)
	}
	if observed.Load() != 1 {
		t.Fatalf("audit observer count = %d, want 1", observed.Load())
	}

	// Failure path: hosts.clear RPC returns error -> DB untouched and audit generation rolled back to 0.
	mu.Lock()
	failClear = true
	mu.Unlock()
	if err := m.ClearHosts(); err == nil || !strings.Contains(err.Error(), "hosts clear failed") {
		t.Fatalf("online ClearHosts failure = %v", err)
	}
	if hosts, err := m.Hosts(); err != nil || len(hosts) != 1 || hosts[0] != "obs.example.com" {
		t.Fatalf("hosts after failed ClearHosts = %v, %v", hosts, err)
	}
	if got := rt.endpoint.currentAuditGeneration(); got != 0 {
		t.Fatalf("audit generation after failed ClearHosts = %d, want 0", got)
	}
	if err := SendAuditReportWithGeneration(ctx, vaultConn, []AuditEvent{{Credential: "api", Host: "gen0-still-ok.example.com"}}, 0); err != nil {
		t.Fatalf("gen0 report after aborted clear: %v", err)
	}

	// Success path: hosts.clear RPC succeeds with generation 1, DB cleared, stale gen0 discarded, gen1 accepted.
	mu.Lock()
	failClear = false
	mu.Unlock()
	if err := m.ClearHosts(); err != nil {
		t.Fatalf("online ClearHosts success: %v", err)
	}
	if got := rt.endpoint.currentAuditGeneration(); got != 1 {
		t.Fatalf("audit generation after successful ClearHosts = %d, want 1", got)
	}
	if hosts, err := m.Hosts(); err != nil || len(hosts) != 0 {
		t.Fatalf("hosts after successful ClearHosts = %v, %v", hosts, err)
	}
	mu.Lock()
	if len(clearGens) != 2 || clearGens[0] != 1 || clearGens[1] != 1 {
		mu.Unlock()
		t.Fatalf("clearGens = %v, want [1 1]", clearGens)
	}
	mu.Unlock()
	if err := SendAuditReportWithGeneration(ctx, vaultConn, []AuditEvent{{Credential: "api", Host: "stale.example.com"}}, 0); err != nil {
		t.Fatalf("stale gen0 report: %v", err)
	}
	if err := SendAuditReportWithGeneration(ctx, vaultConn, []AuditEvent{{Credential: "api", Host: "fresh.example.com"}}, 1); err != nil {
		t.Fatalf("fresh gen1 report: %v", err)
	}
	if hosts, err := m.Hosts(); err != nil || strings.Join(hosts, ",") != "fresh.example.com" {
		t.Fatalf("hosts after gen1 report = %v, %v", hosts, err)
	}
}
