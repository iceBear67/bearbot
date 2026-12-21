package vault

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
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
