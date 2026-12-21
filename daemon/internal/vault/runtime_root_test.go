package vault

import (
	"os"
	"testing"

	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/layout"
)

// TestRuntimeRootPrerequisites checks the root-only requirements of
// [vault] enabled = true (VAULT_DESIGN 8.1) in a container that grants
// CAP_NET_ADMIN and has the bearbot-vault user. It is skipped elsewhere.
func TestRuntimeRootPrerequisites(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("需要 root 身份运行（跳过真实 uid 切换与 nftables 路径）")
	}
	ok, err := hasEffectiveCapability(unix.CAP_NET_ADMIN)
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		t.Skip("需要 CAP_NET_ADMIN（跳过真实 nftables 与 update-ca-certificates 路径）")
	}
	users, err := layout.LookupUsers(false)
	if err != nil {
		t.Fatalf("LookupUsers(false): %v", err)
	}
	if err := users.ValidateVault(); err != nil {
		t.Fatalf("ValidateVault: %v", err)
	}
	cred := users.Credential(users.Vault)
	if cred == nil || cred.Groups == nil || len(cred.Groups) != 0 {
		t.Fatalf("vault credential = %+v", cred)
	}
}
