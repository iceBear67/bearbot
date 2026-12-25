package main

import (
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func buildBearbotUIBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "bearbot-ui")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go build bearbot-ui failed: %v\n%s", err, out)
	}
	return bin
}

func TestMainFlagValidationAndBindError(t *testing.T) {
	bin := buildBearbotUIBinary(t)

	uidStr := strconv.Itoa(os.Getuid())
	for _, tc := range []struct {
		name     string
		args     []string
		wantCode int
		wantText string
	}{
		{
			name:     "missing ctl-sock",
			args:     nil,
			wantCode: 2,
			wantText: "缺少 --ctl-sock 参数",
		},
		{
			name:     "missing ingest-sock",
			args:     []string{"--ctl-sock", "/tmp/x.sock"},
			wantCode: 2,
			wantText: "缺少 --ingest-sock 参数",
		},
		{
			name:     "missing telemetry-db",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock"},
			wantCode: 2,
			wantText: "缺少 --telemetry-db 参数",
		},
		{
			name:     "missing agent-uid",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db"},
			wantCode: 2,
			wantText: "缺少或无效的 --agent-uid 参数",
		},
		{
			name:     "zero session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "0s"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "negative session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "-5m"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "invalid session-ttl",
			args:     []string{"--ctl-sock", "/tmp/x.sock", "--ingest-sock", "/tmp/in.sock", "--telemetry-db", "/tmp/t.db", "--agent-uid", uidStr, "--session-ttl", "notaduration"},
			wantCode: 2,
			wantText: "无效的 --session-ttl",
		},
		{
			name:     "unknown flag",
			args:     []string{"--unknown-flag"},
			wantCode: 2,
			wantText: "flag provided but not defined",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(bin, tc.args...)
			out, err := cmd.CombinedOutput()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || exitErr.ExitCode() != tc.wantCode {
				t.Fatalf("exit = (%v, code=%v), want code %d; output=%s", err, exitErr, tc.wantCode, out)
			}
			if !strings.Contains(string(out), tc.wantText) {
				t.Fatalf("stderr = %q, want substring %q", string(out), tc.wantText)
			}
		})
	}

	// Listen bind error on already-occupied TCP port returns exit code 1.
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()

	tmp := t.TempDir()
	cmd := exec.Command(bin,
		"--ctl-sock", filepath.Join(tmp, "ctl.sock"),
		"--ingest-sock", filepath.Join(tmp, "ingest.sock"),
		"--telemetry-db", filepath.Join(tmp, "telemetry.db"),
		"--agent-uid", uidStr,
		"--listen", occupied.Addr().String(),
	)
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
		t.Fatalf("bind error exit = %v, want exit code 1; output=%s", err, out)
	}
	if !strings.Contains(string(out), "监听") {
		t.Fatalf("bind error stderr = %q, want listen error", string(out))
	}
}
