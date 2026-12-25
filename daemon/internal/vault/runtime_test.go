package vault

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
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

func TestRuntimeListenControlAndPeerCredentials(t *testing.T) {
	paths := newShortRuntimePaths(t)
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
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

	// Wrong-PID rejection and child-exit detection using a real sleep process.
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		t.Fatalf("find sleep: %v", err)
	}
	p, err := proc.Start(proc.Spec{Path: sleepBin, Args: []string{"30"}, Dir: filepath.Dir(paths.VaultCtlSock)})
	if err != nil {
		t.Fatalf("start sleep: %v", err)
	}
	t.Cleanup(func() {
		if !p.Exited() {
			_ = p.Terminate(2 * time.Second)
		}
	})
	errCh := make(chan error, 1)
	go func() {
		nc, err := rt.acceptChildConn(p)
		if nc != nil {
			_ = nc.Close()
		}
		errCh <- err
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
	if err := p.Terminate(2 * time.Second); err != nil {
		t.Fatalf("terminate sleep: %v", err)
	}
	select {
	case err := <-errCh:
		if err == nil || !strings.Contains(err.Error(), "退出") {
			t.Fatalf("acceptChildConn after child exit = %v, want exit error", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for acceptChildConn to report child exit")
	}

	if _, err := peerCredentials(nil); err == nil {
		t.Fatal("peerCredentials(nil) succeeded")
	}
}
