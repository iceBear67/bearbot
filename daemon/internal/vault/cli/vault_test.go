package cli_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"bearbot/daemon/internal/api"
	admincli "bearbot/daemon/internal/cli"
	"bearbot/daemon/internal/layout"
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

// TestVaultHelp checks that the vault command tree is registered through
// internal/cli.Commands and prints every subcommand (VAULT_DESIGN 5.3, 12).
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

// TestVaultCommandsDisabled checks every vault command against a real admin
// server whose vault runtime is disabled (VAULT_DESIGN 5.3).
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
	if _, _, err := executeCLI(t, sock, "", "logs", "bogus"); err == nil || !strings.Contains(err.Error(), "daemon、gateway、agent、vault 或 recovery:<故障id>") {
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
