package vault

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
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
	rt.ctx, rt.cancel = context.WithCancel(context.Background())
	defer rt.cancel()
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
	rt.ctx, rt.cancel = context.WithCancel(context.Background())
	defer rt.cancel()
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
	defer m.Close()

	rt.mu.Lock()
	rt.manager = m
	rt.mu.Unlock()
	rt.endpoint = newControlEndpoint(nil, discardSlog(), rt.handleReady)

	var mu sync.Mutex
	failUpdate := false
	blockUpdate := false
	blockRelease := make(chan struct{})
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
				<-blockRelease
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
			return AckResult{OK: true}, nil
		default:
			return nil, &jsonrpc2.Error{Code: CodeMethodNotFound, Message: "not found"}
		}
	})
	vaultConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(vaultSock), vaultHandler)
	defer vaultConn.Close()
	daemonConn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(daemonSock), jsonrpc2.AsyncHandler(rt.endpoint))
	defer daemonConn.Close()

	rt.mu.Lock()
	rt.active = &controlConn{conn: daemonConn, readyCh: make(chan struct{})}
	rt.ready = true
	rt.mu.Unlock()

	// 1. Add credential with host a.example.test (version 1, confirmed).
	res, err := m.Add("cred1", "sec-1", []string{"a.example.test"}, nil, nil, false)
	if err != nil || !res.Synced {
		t.Fatalf("Add cred1 = %+v, %v", res, err)
	}

	// 2. Update to host b.example.test with sync failure -> confirmedSnap remains v1.
	mu.Lock()
	failUpdate = true
	mu.Unlock()
	res, err = m.Update("cred1", []string{"b.example.test"}, nil, nil, false)
	if err != nil {
		t.Fatalf("Update cred1: %v", err)
	}
	if res.Synced || res.SyncErr == nil {
		t.Fatalf("expected Update sync failure, got %+v", res)
	}

	// 3. Remove immediately: confirmedSnap (v1) != version-1 (2), so must send empty hosts (closeAll).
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

	// 4. Test timeout case: Add cred2 (confirmed), Update to c.example.test with timeout, then Remove.
	res, err = m.Add("cred2", "sec-2", []string{"a.example.test"}, nil, nil, false)
	if err != nil || !res.Synced {
		t.Fatalf("Add cred2 = %+v, %v", res, err)
	}
	mu.Lock()
	blockUpdate = true
	failUpdate = true
	mu.Unlock()
	res, err = m.Update("cred2", []string{"c.example.test"}, nil, nil, false)
	if err != nil || res.SyncErr == nil {
		t.Fatalf("expected Update timeout, got %+v, %v", res, err)
	}
	close(blockRelease)
	mu.Lock()
	blockUpdate = false
	mu.Unlock()
	if _, err := m.Remove("cred2"); err != nil {
		t.Fatalf("Remove cred2: %v", err)
	}
	mu.Lock()
	if len(closedHosts) != 1 || len(closedHosts[0]) != 0 {
		t.Fatalf("closedHosts after sync timeout = %v, want [[]]", closedHosts)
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
	rt.ctx, rt.cancel = context.WithCancel(context.Background())
	defer rt.cancel()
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
	rt.endpoint = newControlEndpoint(audit, discardSlog(), rt.handleReady)
	if err := audit.Report([]string{"offline.example.com"}); err != nil {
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
