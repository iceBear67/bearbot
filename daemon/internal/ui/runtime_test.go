package ui

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/testenv"
)

func TestRuntimeConstructorAndLifecycleErrors(t *testing.T) {
	e := testenv.New(t)
	u := e.Users(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)

	// Missing required options.
	if _, err := NewRuntime(RuntimeOptions{Users: u, Config: cfg, Logger: log}); err == nil {
		t.Fatal("expected error for empty Paths")
	}
	if _, err := NewRuntime(RuntimeOptions{Paths: e.Paths, Config: cfg, Logger: log}); err == nil {
		t.Fatal("expected error for nil Users")
	}
	if _, err := NewRuntime(RuntimeOptions{Paths: e.Paths, Users: u, Logger: log}); err == nil {
		t.Fatal("expected error for nil Config")
	}

	// Disabled runtime Start is a no-op and Stop is idempotent.
	cfg.UI.Enabled = false
	rt, err := NewRuntime(RuntimeOptions{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	if rt.Enabled() {
		t.Fatal("Enabled() = true, want false")
	}
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("disabled Start: %v", err)
	}
	if rt.CurrentPID() != 0 || rt.Info().Running {
		t.Fatalf("disabled runtime info = %+v", rt.Info())
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("first Stop: %v", err)
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("second Stop: %v", err)
	}

	// Enabled runtime with missing UIBin.
	cfg.UI.Enabled = true
	rtMissing, err := NewRuntime(RuntimeOptions{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	defer rtMissing.Stop()
	if err := rtMissing.Start(context.Background()); err == nil || !strings.Contains(err.Error(), "找不到 bearbot-ui") {
		t.Fatalf("missing UIBin Start = %v", err)
	}

	// Non-executable UIBin (mode 0644) must fail.
	if err := os.MkdirAll(filepath.Dir(e.Paths.UIBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.Paths.UIBin, []byte("#!/bin/sh\nsleep 30\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rtMissing.Start(context.Background()); err == nil || !strings.Contains(err.Error(), "不是可执行的") {
		t.Fatalf("non-executable UIBin Start = %v", err)
	}

	// Executable script starts cleanly; double Start fails; Stop is idempotent.
	if err := os.MkdirAll(filepath.Dir(e.Paths.UILog), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(e.Paths.UIBin, 0o755); err != nil {
		t.Fatal(err)
	}
	rtRun, err := NewRuntime(RuntimeOptions{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	if err := rtRun.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if rtRun.CurrentPID() <= 0 || !rtRun.Info().Running {
		t.Fatalf("running info = %+v", rtRun.Info())
	}
	if err := rtRun.Start(context.Background()); err == nil || !strings.Contains(err.Error(), "已启动或已停止") {
		t.Fatalf("double Start = %v", err)
	}
	if err := rtRun.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := rtRun.Stop(); err != nil {
		t.Fatalf("idempotent second Stop: %v", err)
	}
	if rtRun.CurrentPID() != 0 {
		t.Fatalf("PID after Stop = %d, want 0", rtRun.CurrentPID())
	}
}

func TestMigrateTelemetryDB(t *testing.T) {
	t.Run("migrates legacy db and wal/shm companions with 0600 mode", func(t *testing.T) {
		e := testenv.New(t)
		u := e.Users(t)
		if err := os.MkdirAll(e.Paths.DaemonDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(e.Paths.UIDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		legacy := filepath.Join(e.Paths.DaemonDir, "telemetry.db")
		for _, tc := range []struct {
			sfx  string
			data string
		}{
			{"", "db-bytes"},
			{"-wal", "wal-bytes"},
			{"-shm", "shm-bytes"},
		} {
			if err := os.WriteFile(legacy+tc.sfx, []byte(tc.data), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		migrated, err := MigrateTelemetryDB(e.Paths, u)
		if err != nil || !migrated {
			t.Fatalf("MigrateTelemetryDB = (%v, %v), want (true, nil)", migrated, err)
		}
		for _, tc := range []struct {
			sfx  string
			data string
		}{
			{"", "db-bytes"},
			{"-wal", "wal-bytes"},
			{"-shm", "shm-bytes"},
		} {
			if _, err := os.Lstat(legacy + tc.sfx); !os.IsNotExist(err) {
				t.Fatalf("legacy %s still exists: %v", legacy+tc.sfx, err)
			}
			dst := e.Paths.TelemetryDB + tc.sfx
			info, err := os.Lstat(dst)
			if err != nil {
				t.Fatalf("dst %s missing: %v", dst, err)
			}
			if info.Mode().Perm() != 0o600 {
				t.Fatalf("dst %s mode = %o, want 0600", dst, info.Mode().Perm())
			}
			got, err := os.ReadFile(dst)
			if err != nil || string(got) != tc.data {
				t.Fatalf("dst %s content = %q (%v), want %q", dst, got, err, tc.data)
			}
		}

		// Calling again is a no-op since destination already exists.
		migrated, err = MigrateTelemetryDB(e.Paths, u)
		if err != nil || migrated {
			t.Fatalf("second MigrateTelemetryDB = (%v, %v), want (false, nil)", migrated, err)
		}
	})

	t.Run("no-op when legacy absent or destination exists", func(t *testing.T) {
		e := testenv.New(t)
		u := e.Users(t)
		if err := os.MkdirAll(e.Paths.DaemonDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(e.Paths.UIDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		migrated, err := MigrateTelemetryDB(e.Paths, u)
		if err != nil || migrated {
			t.Fatalf("absent legacy = (%v, %v), want (false, nil)", migrated, err)
		}

		legacy := filepath.Join(e.Paths.DaemonDir, "telemetry.db")
		if err := os.WriteFile(legacy, []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(e.Paths.TelemetryDB, []byte("new"), 0o600); err != nil {
			t.Fatal(err)
		}
		migrated, err = MigrateTelemetryDB(e.Paths, u)
		if err != nil || migrated {
			t.Fatalf("existing dst = (%v, %v), want (false, nil)", migrated, err)
		}
		if got, _ := os.ReadFile(e.Paths.TelemetryDB); string(got) != "new" {
			t.Fatalf("dst overwritten: %q", got)
		}
	})

	t.Run("rejects symlink legacy db or companion", func(t *testing.T) {
		e := testenv.New(t)
		u := e.Users(t)
		if err := os.MkdirAll(e.Paths.DaemonDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(e.Paths.UIDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(t.TempDir(), "victim")
		if err := os.WriteFile(target, []byte("keep"), 0o644); err != nil {
			t.Fatal(err)
		}
		legacy := filepath.Join(e.Paths.DaemonDir, "telemetry.db")
		if err := os.WriteFile(legacy, []byte("db"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, legacy+"-wal"); err != nil {
			t.Fatal(err)
		}
		if _, err := MigrateTelemetryDB(e.Paths, u); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
			t.Fatalf("symlink -wal err = %v, want 不是普通文件", err)
		}
		// Primary legacy file must remain untouched when validation fails before rename.
		if _, err := os.Lstat(legacy); err != nil {
			t.Fatalf("primary legacy db was moved despite invalid companion: %v", err)
		}
	})
}
