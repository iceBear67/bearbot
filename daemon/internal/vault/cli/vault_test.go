package cli_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/spf13/cobra"

	"bearbot/daemon/internal/api"
	admincli "bearbot/daemon/internal/cli"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/vault"
)

func startAdminCLIServer(t *testing.T, srv *api.Server) string {
	t.Helper()
	if srv.Log == nil {
		srv.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if srv.Ctx == nil {
		srv.Ctx = context.Background()
	}
	sock := filepath.Join(t.TempDir(), "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := api.NewHTTPServer(srv.AdminHandler(), srv.Log)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = httpSrv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = httpSrv.Close()
		_ = ln.Close()
		<-done
	})
	return sock
}

func executeCLI(t *testing.T, sock, stdin string, args ...string) (string, string, error) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
	root.SetOut(&stdout)
	root.SetErr(&stderr)
	root.AddCommand(admincli.Commands(func() (*admincli.Client, error) {
		return &admincli.Client{Socket: sock, Out: &stdout}, nil
	})...)
	root.SetIn(strings.NewReader(stdin))
	root.SetArgs(args)
	err := root.Execute()
	return stdout.String(), stderr.String(), err
}

func TestVaultHelp(t *testing.T) {
	stdout, stderr, err := executeCLI(t, "", "", "vault", "--help")
	if err != nil {
		t.Fatalf("vault --help: %v\n%s\n%s", err, stdout, stderr)
	}
	for _, want := range []string{"add", "update", "rotate", "get", "list", "remove", "status", "hosts"} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("vault --help is missing %q:\n%s", want, stdout)
		}
	}
}

func TestVaultCommandsDisabled(t *testing.T) {
	vaultLog := filepath.Join(t.TempDir(), "vault.log")
	sock := startAdminCLIServer(t, &api.Server{Paths: layout.Paths{VaultLog: vaultLog}})
	cases := []struct {
		name   string
		args   []string
		stdin  string
		prompt string
	}{
		{"add", []string{"vault", "add", "github", "--host", "github.com", "--path", "/api", "--placement", "body"}, "s3cret-add\n", ""},
		{"add empty secret", []string{"vault", "add", "empty"}, "", ""},
		{"rotate", []string{"vault", "rotate", "github"}, "s3cret-rotate\r\n", ""},
		{"update", []string{"vault", "update", "github", "--host", "example.com"}, "", ""},
		{"update clears", []string{"vault", "update", "github", "--clear-hosts", "--clear-paths", "--clear-placements", "--apply-to-http=false"}, "", ""},
		{"get", []string{"vault", "get", "github"}, "", ""},
		{"get reveal", []string{"vault", "get", "github", "--reveal"}, "", ""},
		{"list", []string{"vault", "list"}, "", ""},
		{"remove", []string{"vault", "remove", "github"}, "", ""},
		{"status", []string{"vault", "status"}, "", ""},
		{"hosts", []string{"vault", "hosts"}, "", ""},
		{"hosts clear", []string{"vault", "hosts", "clear"}, "", ""},
		{"logs vault", []string{"logs", "vault"}, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			stdout, stderr, err := executeCLI(t, sock, c.stdin, c.args...)
			if err == nil || err.Error() != "凭据库未启用" {
				t.Fatalf("err = %v", err)
			}
			if stdout != "" {
				t.Fatalf("stdout = %q", stdout)
			}
			for _, secret := range []string{"s3cret-add", "s3cret-rotate"} {
				if strings.Contains(stdout+stderr+err.Error(), secret) {
					t.Fatalf("secret %q leaked: stdout %q stderr %q err %v", secret, stdout, stderr, err)
				}
			}
			if c.prompt == "" {
				if stderr != "" {
					t.Fatalf("stderr = %q", stderr)
				}
			} else if !strings.Contains(stderr, c.prompt) {
				t.Fatalf("stderr = %q, want prompt %q", stderr, c.prompt)
			}
		})
	}
}

func TestVaultCommandUsageErrors(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing.sock")
	sock := startAdminCLIServer(t, &api.Server{})
	if _, _, err := executeCLI(t, sock, "", "logs", "bogus"); err == nil || !strings.Contains(err.Error(), "daemon、gateway、agent、vault、ui 或 recovery:<故障id>") {
		t.Fatalf("logs bogus err = %v", err)
	}
	cases := []struct {
		name string
		args []string
	}{
		{"unknown subcommand", []string{"vault", "bogus"}},
		{"add missing name", []string{"vault", "add"}},
		{"update missing name", []string{"vault", "update"}},
		{"rotate missing name", []string{"vault", "rotate"}},
		{"get missing name", []string{"vault", "get"}},
		{"list extra arg", []string{"vault", "list", "extra"}},
		{"remove missing name", []string{"vault", "remove"}},
		{"hosts extra arg", []string{"vault", "hosts", "extra"}},
		{"hosts clear extra arg", []string{"vault", "hosts", "clear", "extra"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			stdout, stderr, err := executeCLI(t, missing, "", c.args...)
			if err == nil {
				t.Fatal("expected an error")
			}
			if strings.Contains(err.Error(), "无法连接") {
				t.Fatalf("command contacted the daemon: %v", err)
			}
			if stdout != "" || stderr != "" {
				t.Fatalf("stdout %q stderr %q", stdout, stderr)
			}
		})
	}
}

func startEnabledVaultCLIServer(t *testing.T) (string, *vault.Manager, *vault.AuditLog) {
	t.Helper()
	paths, err := layout.NewPaths(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Parse([]byte("[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n"))
	if err != nil {
		t.Fatal(err)
	}
	store, err := vault.OpenStore(filepath.Join(t.TempDir(), "vault.db"), vault.StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	audit, err := vault.OpenAuditLog(filepath.Join(t.TempDir(), "vault-audit.db"), vault.AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	mgr, err := vault.NewManager(store, vault.ManagerOptions{
		Now:          func() time.Time { return time.Unix(1700000000, 0) },
		Sync:         func(context.Context, *vault.Snapshot) error { return nil },
		Audit:        audit,
		OnClearHosts: func(context.Context) error { return nil },
	})
	if err != nil {
		_ = audit.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	rt, err := vault.NewRuntime(vault.RuntimeOptions{
		Paths:   paths,
		Users:   users,
		Config:  cfg,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
		Manager: mgr,
	})
	if err != nil {
		_ = mgr.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	sock := startAdminCLIServer(t, &api.Server{Vault: rt, Paths: paths})
	return sock, mgr, audit
}

func TestVaultCommandsEnabledLifecycleAndReadSecret(t *testing.T) {
	sock, mgr, audit := startEnabledVaultCLIServer(t)

	// readSecret from stdin: LF, CRLF, no-newline, empty.
	for _, tc := range []struct {
		name, stdin, want string
	}{
		{"lf", "secret-lf\n", "secret-lf"},
		{"crlf", "secret-crlf\r\n", "secret-crlf"},
		{"nonl", "secret-nonl", "secret-nonl"},
		{"empty", "", ""},
	} {
		stdout, stderr, err := executeCLI(t, sock, tc.stdin,
			"vault", "add", tc.name, "--host", "example.com", "--path", "/api", "--placement", "body", "--apply-to-http", "--clean-response")
		if err != nil {
			t.Fatalf("add %s: err=%v stdout=%q stderr=%q", tc.name, err, stdout, stderr)
		}
		if !strings.Contains(stderr, "从标准输入读取") || !strings.Contains(stdout, "已添加凭据") {
			t.Fatalf("add %s output: stdout=%q stderr=%q", tc.name, stdout, stderr)
		}
		if tc.want != "" && strings.Contains(stdout+stderr, tc.want) {
			t.Fatalf("add %s leaked secret into output: stdout=%q stderr=%q", tc.name, stdout, stderr)
		}
		cred, err := mgr.Get(tc.name, true)
		if err != nil || cred.Secret != tc.want || !cred.CleanResponse || !cred.ApplyToHTTP {
			t.Fatalf("stored %s = %+v, err=%v", tc.name, cred, err)
		}
	}

	// update including --clean-response=false and --clear-hosts.
	stdout, _, err := executeCLI(t, sock, "", "vault", "update", "lf", "--clean-response=false", "--clear-hosts", "--apply-to-http=false")
	if err != nil || !strings.Contains(stdout, `已更新凭据 "lf"`) {
		t.Fatalf("update lf: err=%v stdout=%q", err, stdout)
	}
	cred, err := mgr.Get("lf", true)
	if err != nil || cred.CleanResponse || cred.ApplyToHTTP || len(cred.Hosts) != 0 {
		t.Fatalf("lf after update = %+v, %v", cred, err)
	}
	stdout, _, err = executeCLI(t, sock, "", "vault", "update", "lf", "--clean-response=true", "--host", "new.example.com")
	if err != nil {
		t.Fatalf("update lf clean-response=true: %v", err)
	}
	cred, _ = mgr.Get("lf", true)
	if !cred.CleanResponse || !slices.Equal(cred.Hosts, []string{"new.example.com"}) {
		t.Fatalf("lf after second update = %+v", cred)
	}

	// rotate via stdin.
	oldDummy := cred.Dummy
	stdout, stderr, err := executeCLI(t, sock, "rotated-secret-999\r\n", "vault", "rotate", "lf")
	if err != nil || !strings.Contains(stdout, `已轮换凭据 "lf"`) || strings.Contains(stdout+stderr, "rotated-secret-999") {
		t.Fatalf("rotate lf: err=%v stdout=%q stderr=%q", err, stdout, stderr)
	}

	// get without --reveal vs with --reveal.
	stdout, _, err = executeCLI(t, sock, "", "vault", "get", "lf")
	if err != nil || !strings.Contains(stdout, oldDummy) || strings.Contains(stdout, "rotated-secret-999") {
		t.Fatalf("get lf (redacted): err=%v stdout=%q", err, stdout)
	}
	stdout, _, err = executeCLI(t, sock, "", "vault", "get", "lf", "--reveal")
	if err != nil || !strings.Contains(stdout, "真实凭据：rotated-secret-999") {
		t.Fatalf("get lf --reveal: err=%v stdout=%q", err, stdout)
	}

	// list never leaks secrets.
	stdout, _, err = executeCLI(t, sock, "", "vault", "list")
	if err != nil || !strings.Contains(stdout, "凭据（4 个）：") {
		t.Fatalf("list: err=%v stdout=%q", err, stdout)
	}
	for _, secret := range []string{"rotated-secret-999", "secret-crlf", "secret-nonl"} {
		if strings.Contains(stdout, secret) {
			t.Fatalf("list leaked secret %q:\n%s", secret, stdout)
		}
	}

	// status.
	stdout, _, err = executeCLI(t, sock, "", "vault", "status")
	if err != nil || !strings.Contains(stdout, "凭据库：已启用") || !strings.Contains(stdout, "主机审计：接受上报") {
		t.Fatalf("status: err=%v stdout=%q", err, stdout)
	}

	// hosts and hosts clear.
	if err := audit.Report([]vault.AuditEvent{{Credential: "lf", Host: "api.example.com"}}); err != nil {
		t.Fatal(err)
	}
	stdout, _, err = executeCLI(t, sock, "", "vault", "hosts")
	if err != nil || !strings.Contains(stdout, "api.example.com") {
		t.Fatalf("hosts: err=%v stdout=%q", err, stdout)
	}
	stdout, _, err = executeCLI(t, sock, "", "vault", "hosts", "clear")
	if err != nil || !strings.Contains(stdout, "已清空主机审计记录") {
		t.Fatalf("hosts clear: err=%v stdout=%q", err, stdout)
	}
	stdout, _, err = executeCLI(t, sock, "", "vault", "hosts")
	if err != nil || !strings.Contains(stdout, "还没有主机记录") {
		t.Fatalf("hosts after clear: err=%v stdout=%q", err, stdout)
	}

	// remove.
	stdout, _, err = executeCLI(t, sock, "", "vault", "remove", "lf")
	if err != nil || !strings.Contains(stdout, `已删除凭据 "lf"`) {
		t.Fatalf("remove lf: err=%v stdout=%q", err, stdout)
	}
	if _, _, err := executeCLI(t, sock, "", "vault", "get", "lf"); err == nil {
		t.Fatal("get removed credential succeeded")
	}
}

func TestVaultCLIReadSecretPTYNonEcho(t *testing.T) {
	sock, mgr, _ := startEnabledVaultCLIServer(t)
	ptmx, tty, err := pty.Open()
	if err != nil {
		t.Fatalf("pty.Open: %v", err)
	}
	defer ptmx.Close()
	defer tty.Close()

	var (
		mu         sync.Mutex
		ptyOut     bytes.Buffer
		promptSeen = make(chan struct{}, 1)
		readDone   = make(chan struct{})
	)
	go func() {
		defer close(readDone)
		buf := make([]byte, 1024)
		for {
			n, err := ptmx.Read(buf)
			if n > 0 {
				mu.Lock()
				ptyOut.Write(buf[:n])
				if strings.Contains(ptyOut.String(), "输入不回显") {
					select {
					case promptSeen <- struct{}{}:
					default:
					}
				}
				mu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	var stdout bytes.Buffer
	root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
	root.SetOut(&stdout)
	root.SetErr(tty)
	root.SetIn(tty)
	root.AddCommand(admincli.Commands(func() (*admincli.Client, error) {
		return &admincli.Client{Socket: sock, Out: &stdout}, nil
	})...)
	root.SetArgs([]string{"vault", "add", "ptycred"})

	execErrCh := make(chan error, 1)
	go func() {
		execErrCh <- root.Execute()
	}()

	select {
	case <-promptSeen:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for PTY password prompt")
	}
	ptySecret := "pty-top-secret-value-42"
	if _, err := io.WriteString(ptmx, ptySecret+"\n"); err != nil {
		t.Fatalf("write secret to PTY: %v", err)
	}
	select {
	case err := <-execErrCh:
		if err != nil {
			t.Fatalf("vault add via PTY: %v (stdout=%q)", err, stdout.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("vault add via PTY timed out")
	}
	_ = tty.Close()
	<-readDone

	mu.Lock()
	echoed := ptyOut.String()
	mu.Unlock()
	if strings.Contains(echoed, ptySecret) || strings.Contains(stdout.String(), ptySecret) {
		t.Fatalf("PTY echoed or leaked secret: pty=%q stdout=%q", echoed, stdout.String())
	}
	cred, err := mgr.Get("ptycred", true)
	if err != nil || cred.Secret != ptySecret {
		t.Fatalf("stored PTY secret = %+v, err=%v", cred, err)
	}
}
