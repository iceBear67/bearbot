package e2e

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/testenv"
)

// enableVaultConfig appends [vault] enabled = true to the test configuration
// (VAULT_DESIGN 8.1).
func enableVaultConfig(t *testing.T, e *testenv.Env) {
	t.Helper()
	data, err := os.ReadFile(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, []byte("\n[vault]\nenabled = true\n")...)
	if err := os.WriteFile(e.ConfigPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestVaultEnabledRejectedRootless checks that [vault] enabled = true is
// rejected in --rootless mode before the gateway and agent start
// (VAULT_DESIGN 8.1, 11).
func TestVaultEnabledRejectedRootless(t *testing.T) {
	e := testenv.New(t)
	enableVaultConfig(t, e)
	cmd := exec.Command(testenv.DaemonBinary(t), "--root", e.Root, "--rootless", "run")
	cmd.Dir = e.Root
	cmd.Stdin = strings.NewReader("")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var waitErr error
	select {
	case waitErr = <-done:
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("bearbotd --rootless with [vault] enabled did not exit")
	}
	var exitErr *exec.ExitError
	if !errors.As(waitErr, &exitErr) || exitErr.ExitCode() == 0 {
		t.Fatalf("bearbotd exit = %v, want non-zero", waitErr)
	}
	combined := stdout.String() + stderr.String()
	if !strings.Contains(combined, "凭据库") || !strings.Contains(combined, "--rootless") {
		t.Fatalf("error must mention vault and --rootless:\nstdout:\n%s\nstderr:\n%s", stdout.String(), stderr.String())
	}
	logData, err := os.ReadFile(e.Paths.DaemonLog)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logData), "凭据库") || !strings.Contains(string(logData), "--rootless") {
		t.Fatalf("daemon.log does not mention the vault rootless error:\n%s", logData)
	}
	for _, path := range []string{e.Paths.GatewayLog, e.Paths.AgentSock, e.Paths.AdminSock, e.Paths.StateFile} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s exists after rejected startup: %v", path, err)
		}
	}
}

// TestLoginVaultCertsMissing checks that `bearbotd login` fails with a prompt
// to start the daemon when [vault] enabled = true and the CA files are missing
// (VAULT_DESIGN 4).
func TestLoginVaultCertsMissing(t *testing.T) {
	e := testenv.New(t)
	enableVaultConfig(t, e)
	cmd := exec.Command(testenv.DaemonBinary(t), "--root", e.Root, "--rootless", "login")
	cmd.Dir = e.Root
	cmd.Stdin = strings.NewReader("")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() == 0 {
		t.Fatalf("bearbotd login = %v, want non-zero\nstdout:\n%s\nstderr:\n%s", err, stdout.String(), stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("stdout = %q", stdout.String())
	}
	if !strings.Contains(stderr.String(), "凭据库已启用") || !strings.Contains(stderr.String(), "请先启动 bearbotd daemon") {
		t.Fatalf("stderr = %q, want vault error with daemon hint", stderr.String())
	}
	entries, err := os.ReadDir(e.Paths.ProfileDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("profile directory changed, pi may have started: %v", entries)
	}
}
