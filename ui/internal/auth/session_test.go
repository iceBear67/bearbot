package auth

import (
	"fmt"
	"sync"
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

func TestSessionStoreEdgeCasesAndPruning(t *testing.T) {
	for _, ttl := range []time.Duration{0, -time.Minute} {
		store := NewSessionStore(ttl)
		now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
		store.now = func() time.Time { return now }
		_, sess := store.Create("pk-default", "Browser")
		if got := sess.ExpiresAt.Sub(sess.CreatedAt); got != 12*time.Hour {
			t.Fatalf("ttl=%v default session lifetime = %v, want 12h", ttl, got)
		}
	}

	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	store := NewSessionStore(30 * time.Minute)
	store.now = func() time.Time { return now }

	if store.Validate("") != nil {
		t.Fatal("Validate(\"\") should return nil")
	}
	if store.Validate("unknown-token") != nil {
		t.Fatal("Validate(unknown) should return nil")
	}
	if got := store.Delete(""); got != "" {
		t.Fatalf("Delete(\"\") = %q, want empty", got)
	}

	tokPasskey, sessPasskey := store.Create("pk-1", "MacBook")
	tokOneTime, _ := store.Create("", "TokenDevice")

	// RevokeByKeyID("") must be a no-op and leave token-login sessions intact.
	if revoked := store.RevokeByKeyID(""); len(revoked) != 0 {
		t.Fatalf("RevokeByKeyID(\"\") = %v, want nil/empty", revoked)
	}
	if store.Validate(tokOneTime) == nil {
		t.Fatal("token-login session revoked by empty keyID")
	}

	// Delete removes the targeted session and returns its hash.
	deletedHash := store.Delete(tokPasskey)
	if deletedHash != sessPasskey.Hash {
		t.Fatalf("Delete hash = %q, want %q", deletedHash, sessPasskey.Hash)
	}
	if store.Validate(tokPasskey) != nil {
		t.Fatal("deleted session still valid")
	}
	if store.Validate(tokOneTime) == nil {
		t.Fatal("unrelated session removed by Delete")
	}

	// Advancing past TTL and calling Create triggers pruneLocked and drops expired sessions.
	now = now.Add(time.Hour)
	tokFresh, sessFresh := store.Create("pk-2", "Linux")
	store.mu.Lock()
	remaining := len(store.sessions)
	_, hasFresh := store.sessions[sessFresh.Hash]
	store.mu.Unlock()
	if remaining != 1 || !hasFresh || store.Validate(tokFresh) == nil {
		t.Fatalf("pruneLocked on Create: remaining=%d hasFresh=%v", remaining, hasFresh)
	}
}

func TestSessionStoreConcurrentAccess(t *testing.T) {
	store := NewSessionStore(time.Hour)
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			keyID := fmt.Sprintf("pk-%d", id%3)
			for i := 0; i < 40; i++ {
				tok, _ := store.Create(keyID, "Device")
				_ = store.Validate(tok)
				switch i % 4 {
				case 0:
					store.Delete(tok)
				case 1:
					store.RevokeByKeyID(keyID)
				case 2:
					store.RevokeMissing(map[string]struct{}{"pk-0": {}, "pk-1": {}})
				}
			}
		}(g)
	}
	wg.Wait()
}
