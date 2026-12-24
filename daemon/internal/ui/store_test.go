package ui

import (
	"bytes"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
)

func TestAuthStorePersistenceDuplicateCorruptAndClose(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "ui-auth.db")
	st, err := OpenAuthStore(dbPath, true)
	if err != nil {
		t.Fatal(err)
	}

	h1, err := st.UserHandle()
	if err != nil || len(h1) != 32 {
		t.Fatalf("UserHandle = len %d, err=%v", len(h1), err)
	}

	now := time.Unix(1700000000, 0)
	cred := webauthn.Credential{
		ID:        []byte("cred-id-1"),
		PublicKey: []byte("pub-key-1"),
		Authenticator: webauthn.Authenticator{
			SignCount: 1,
		},
	}
	rec, err := st.AddPasskey("   ", cred, now)
	if err != nil {
		t.Fatalf("AddPasskey: %v", err)
	}
	if rec.Name != "未命名设备" || !strings.HasPrefix(rec.KeyID, "pk-") {
		t.Fatalf("rec = %+v", rec)
	}

	// Duplicate credential_id must return an error.
	if _, err := st.AddPasskey("Dup", cred, now); err == nil {
		t.Fatal("duplicate credential_id succeeded, want UNIQUE error")
	}

	// Update and revoke unknown keyID must fail.
	if err := st.UpdateCredential("pk-nonexistent", cred, now); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("UpdateCredential unknown = %v", err)
	}
	if _, err := st.RevokePasskey("pk-nonexistent"); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("RevokePasskey unknown = %v", err)
	}

	// Update known credential succeeds and bumps last_used_at.
	cred.Authenticator.SignCount = 2
	later := now.Add(time.Minute)
	if err := st.UpdateCredential(rec.KeyID, cred, later); err != nil {
		t.Fatalf("UpdateCredential: %v", err)
	}

	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	// Double Close is safe.
	if err := st.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	// All post-Close operations must fail cleanly.
	if _, err := st.UserHandle(); err == nil {
		t.Fatal("UserHandle after Close succeeded")
	}
	if _, err := st.ListPasskeys(); err == nil {
		t.Fatal("ListPasskeys after Close succeeded")
	}
	if _, err := st.CountPasskeys(); err == nil {
		t.Fatal("CountPasskeys after Close succeeded")
	}
	if _, _, err := st.LoadCredentials(); err == nil {
		t.Fatal("LoadCredentials after Close succeeded")
	}
	if _, err := st.AddPasskey("After", cred, later); err == nil {
		t.Fatal("AddPasskey after Close succeeded")
	}
	if err := st.UpdateCredential(rec.KeyID, cred, later); err == nil {
		t.Fatal("UpdateCredential after Close succeeded")
	}
	if _, err := st.RevokePasskey(rec.KeyID); err == nil {
		t.Fatal("RevokePasskey after Close succeeded")
	}

	// Reopen: user_handle and passkey persist.
	st2, err := OpenAuthStore(dbPath, true)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()

	h2, err := st2.UserHandle()
	if err != nil || !bytes.Equal(h1, h2) {
		t.Fatalf("user_handle changed across reopen: %x != %x (%v)", h1, h2, err)
	}
	list, err := st2.ListPasskeys()
	if err != nil || len(list) != 1 || list[0].KeyID != rec.KeyID || list[0].LastUsedAt != later.UnixMilli() {
		t.Fatalf("ListPasskeys after reopen = %+v, %v", list, err)
	}

	// Corrupt credential_json in DB -> LoadCredentials must return parse error.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`UPDATE passkeys SET credential_json = '{bad json' WHERE key_id = ?`, rec.KeyID); err != nil {
		rawDB.Close()
		t.Fatal(err)
	}
	rawDB.Close()

	if _, _, err := st2.LoadCredentials(); err == nil || !strings.Contains(err.Error(), "解析 Passkey") {
		t.Fatalf("LoadCredentials with corrupt JSON = %v", err)
	}
}
