package auth

import (
	"testing"
	"time"
)

func TestSessionLifecycleAndKeyRevocation(t *testing.T) {
	now := time.Now()
	store := NewSessionStore(time.Hour)
	store.now = func() time.Time { return now }

	tok1, sess1 := store.Create("pk-11111111", "MacBook")
	tok2, sess2 := store.Create("pk-22222222", "iPhone")
	if store.Validate(tok1) == nil || store.Validate(tok2) == nil {
		t.Fatal("created sessions not valid")
	}

	revoked := store.RevokeByKeyID("pk-11111111")
	if len(revoked) != 1 || revoked[0] != sess1.Hash {
		t.Fatalf("revoked = %v, want [%s]", revoked, sess1.Hash)
	}
	if store.Validate(tok1) != nil {
		t.Fatal("revoked session still valid")
	}
	if store.Validate(tok2) == nil || store.Validate(tok2).Hash != sess2.Hash {
		t.Fatal("unrelated session affected by revocation")
	}

	now = now.Add(2 * time.Hour)
	if store.Validate(tok2) != nil {
		t.Fatal("expired session still valid")
	}
}

func TestRevokeMissing(t *testing.T) {
	now := time.Now()
	store := NewSessionStore(time.Hour)
	store.now = func() time.Time { return now }
	tok1, _ := store.Create("pk-1", "A")
	tok2, _ := store.Create("pk-2", "B")
	tok3, _ := store.Create("", "Token")
	revoked := store.RevokeMissing(map[string]struct{}{"pk-2": {}})
	if len(revoked) != 1 || store.Validate(tok1) != nil || store.Validate(tok2) == nil || store.Validate(tok3) == nil {
		t.Fatalf("revoked=%v tok1=%v tok2=%v tok3=%v", revoked, store.Validate(tok1), store.Validate(tok2), store.Validate(tok3))
	}
	now = now.Add(2 * time.Hour)
	revoked = store.RevokeMissing(map[string]struct{}{"pk-2": {}})
	if len(revoked) != 2 || store.Validate(tok2) != nil || store.Validate(tok3) != nil {
		t.Fatalf("expired revoked=%v", revoked)
	}
}
