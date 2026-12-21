package cli

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// TestCommandsIncludeManagementSubcommands checks the registered subcommand
// tree and the logs target description stay intact (DESIGN 5.11, VAULT_DESIGN 5.3).
func TestCommandsIncludeManagementSubcommands(t *testing.T) {
	var stdout, stderr bytes.Buffer
	root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
	root.SetOut(&stdout)
	root.SetErr(&stderr)
	root.AddCommand(Commands(func() (*Client, error) {
		return nil, errors.New("unexpected client call")
	})...)

	names := map[string]bool{}
	for _, c := range root.Commands() {
		names[c.Name()] = true
	}
	for _, want := range []string{"status", "logs", "admin", "restart", "incident", "repair", "resume", "rollback", "snapshot", "vault"} {
		if !names[want] {
			t.Fatalf("Commands is missing %q", want)
		}
	}
	logs, _, err := root.Find([]string{"logs"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs.Use, "vault") || !strings.Contains(logs.Long, "vault") {
		t.Fatalf("logs command must mention vault: Use=%q Long=%q", logs.Use, logs.Long)
	}
	root.SetArgs([]string{"vault", "--help"})
	if err := root.Execute(); err != nil {
		t.Fatalf("vault --help: %v\n%s\n%s", err, stdout.String(), stderr.String())
	}
	for _, sub := range []string{"add", "update", "rotate", "get", "list", "remove", "status", "hosts"} {
		if !strings.Contains(stdout.String(), sub) {
			t.Fatalf("vault --help is missing %q:\n%s", sub, stdout.String())
		}
	}
}
