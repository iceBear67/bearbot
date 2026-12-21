package e2e

import (
	"bytes"
	"errors"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"bearbot/daemon/internal/testenv"
)

func runVaultCLIWithStdin(t *testing.T, root, stdin string, args ...string) (string, string, int) {
	t.Helper()
	cmd := exec.Command(testenv.DaemonBinary(t), append([]string{"--root", root, "--rootless"}, args...)...)
	cmd.Stdin = strings.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if err == nil {
		return stdout.String(), stderr.String(), 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return stdout.String(), stderr.String(), exitErr.ExitCode()
	}
	t.Fatalf("bearbotd %v: %v", args, err)
	return "", "", 0
}

// TestVaultCLIDisabled runs the vault management commands and `logs vault`
// against a rootless daemon with [vault] disabled (VAULT_DESIGN 5.3, 8.2).
func TestVaultCLIDisabled(t *testing.T) {
	b := newBed(t, nil)
	b.start()
	b.waitState("running", 90*time.Second)

	out, stderr, code := b.cli("status")
	if code != 0 || !strings.Contains(out, "凭据库：未启用") {
		t.Fatalf("status: %d\n%s\n%s", code, out, stderr)
	}

	for _, args := range [][]string{
		{"vault", "list"},
		{"vault", "status"},
		{"vault", "hosts"},
		{"vault", "hosts", "clear"},
		{"vault", "get", "github"},
		{"vault", "get", "github", "--reveal"},
		{"vault", "remove", "github"},
		{"vault", "update", "github", "--clear-hosts"},
		{"logs", "vault"},
	} {
		out, stderr, code := b.cli(args...)
		if code != 1 || out != "" || !strings.Contains(stderr, "凭据库未启用") {
			t.Fatalf("bearbotd %v: %d\n%s\n%s", args, code, out, stderr)
		}
	}

	secretCases := []struct {
		args   []string
		stdin  string
		secret string
		name   string
	}{
		{[]string{"vault", "add", "github", "--host", "github.com", "--path", "/api", "--placement", "body", "--apply-to-http"}, "s3cret-add\n", "s3cret-add", "github"},
		{[]string{"vault", "add", "empty"}, "", "", "empty"},
		{[]string{"vault", "rotate", "github"}, "s3cret-rotate\r\n", "s3cret-rotate", "github"},
	}
	for _, c := range secretCases {
		out, stderr, code := runVaultCLIWithStdin(t, b.env.Root, c.stdin, c.args...)
		if code != 1 || out != "" || !strings.Contains(stderr, "凭据库未启用") {
			t.Fatalf("bearbotd %v: %d\n%s\n%s", c.args, code, out, stderr)
		}
		if c.secret != "" && strings.Contains(out+stderr, c.secret) {
			t.Fatalf("bearbotd %v: secret leaked into output:\n%s\n%s", c.args, out, stderr)
		}
	}

	out, stderr, code = b.cli("logs", "bogus")
	if code != 1 || out != "" || !strings.Contains(stderr, "daemon、gateway、agent、vault 或 recovery:<故障id>") {
		t.Fatalf("logs bogus: %d\n%s\n%s", code, out, stderr)
	}

	out, stderr, code = b.cli("vault", "update", "github", "--host", "a.example.com", "--clear-hosts")
	if code != 1 || out != "" || !strings.Contains(stderr, "不能同时指定 --host 和 --clear-hosts") {
		t.Fatalf("vault update conflict: %d\n%s\n%s", code, out, stderr)
	}
	out, stderr, code = b.cli("vault", "update", "github")
	if code != 1 || out != "" || !strings.Contains(stderr, "没有指定要修改的项") {
		t.Fatalf("vault update no changes: %d\n%s\n%s", code, out, stderr)
	}
	out, stderr, code = b.cli("vault", "bogus")
	if code != 1 || out != "" || !strings.Contains(stderr, "unknown command") {
		t.Fatalf("vault bogus: %d\n%s\n%s", code, out, stderr)
	}

	// The enabled preflight returns before prompting for a secret.
	cmd := exec.Command(testenv.DaemonBinary(t), "--root", b.env.Root, "--rootless", "vault", "rotate", "github")
	tty, err := pty.Start(cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer tty.Close()
	r := &ptyReader{}
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := tty.Read(buf)
			if n > 0 {
				r.mu.Lock()
				r.buf.Write(buf[:n])
				r.mu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	var waitErr error
	select {
	case waitErr = <-waitDone:
	case <-time.After(20 * time.Second):
		t.Fatal("bearbotd vault rotate did not finish without reading a secret")
	}
	r.wait(t, 5*time.Second, "凭据库未启用")
	var exitErr *exec.ExitError
	if !errors.As(waitErr, &exitErr) || exitErr.ExitCode() != 1 {
		t.Fatalf("bearbotd vault rotate on a terminal: %v\n%s", waitErr, r.text())
	}
	if strings.Contains(r.text(), "请输入凭据") || strings.Contains(r.text(), "pty-secret") {
		t.Fatalf("disabled vault rotate prompted for or echoed a secret:\n%s", r.text())
	}
}
