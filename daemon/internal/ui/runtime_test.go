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
