package vault

import (
	"os"
	"testing"

	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/vault/netfilter"
)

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
	if users.Vault.UID == 0 || users.Vault.UID == users.Bearbot.UID {
		t.Fatalf("vault UID %d must be non-root and distinct from bearbot UID %d", users.Vault.UID, users.Bearbot.UID)
	}
	cred := users.Credential(users.Vault)
	if cred == nil || cred.Groups == nil || len(cred.Groups) != 0 {
		t.Fatalf("vault credential = %+v", cred)
	}
	if _, err := netfilter.IPv6Available(); err != nil {
		t.Fatalf("IPv6Available: %v", err)
	}
	if err := netfilter.Remove(); err != nil {
		t.Fatalf("netfilter.Remove: %v", err)
	}
	if exists, err := netfilter.Exists(); err != nil || exists {
		t.Fatalf("netfilter.Exists after Remove = %v, %v", exists, err)
	}
}
