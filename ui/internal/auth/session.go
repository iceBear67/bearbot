package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"sync"
	"time"
)

const (
	CookieSession   = "bbui_session"
	CookieChallenge = "bbui_challenge"
	CookieCeremony  = "bbui_ceremony"
)

type Session struct {
	Hash       string
	KeyID      string
	DeviceName string
	CreatedAt  time.Time
	ExpiresAt  time.Time
}

type SessionStore struct {
	ttl time.Duration
	now func() time.Time

	mu       sync.Mutex
	sessions map[string]*Session
}

func NewSessionStore(ttl time.Duration) *SessionStore {
	if ttl <= 0 {
		ttl = 12 * time.Hour
	}
	return &SessionStore{
		ttl:      ttl,
		now:      time.Now,
		sessions: make(map[string]*Session),
	}
}

func NewRandomSecret() string {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *SessionStore) Create(keyID, deviceName string) (string, *Session) {
	token := NewRandomSecret()
	hash := hashToken(token)
	now := s.now()
	sess := &Session{
		Hash:       hash,
		KeyID:      keyID,
		DeviceName: deviceName,
		CreatedAt:  now,
		ExpiresAt:  now.Add(s.ttl),
	}
	s.mu.Lock()
	s.pruneLocked(now)
	s.sessions[hash] = sess
	s.mu.Unlock()
	cp := *sess
	return token, &cp
}

func (s *SessionStore) Validate(token string) *Session {
	if token == "" {
		return nil
	}
	hash := hashToken(token)
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[hash]
	if !ok {
		return nil
	}
	if now.After(sess.ExpiresAt) {
		delete(s.sessions, hash)
		return nil
	}
	cp := *sess
	return &cp
}

func (s *SessionStore) Delete(token string) string {
	if token == "" {
		return ""
	}
	hash := hashToken(token)
	s.mu.Lock()
	delete(s.sessions, hash)
	s.mu.Unlock()
	return hash
}

func (s *SessionStore) RevokeByKeyID(keyID string) []string {
	if keyID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var revoked []string
	for hash, sess := range s.sessions {
		if sess.KeyID == keyID {
			delete(s.sessions, hash)
			revoked = append(revoked, hash)
		}
	}
	return revoked
}

func (s *SessionStore) RevokeMissing(validKeyIDs map[string]struct{}) []string {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	var revoked []string
	for hash, sess := range s.sessions {
		if now.After(sess.ExpiresAt) {
			delete(s.sessions, hash)
			revoked = append(revoked, hash)
			continue
		}
		if sess.KeyID == "" {
			continue
		}
		if _, ok := validKeyIDs[sess.KeyID]; !ok {
			delete(s.sessions, hash)
			revoked = append(revoked, hash)
		}
	}
	return revoked
}

func (s *SessionStore) pruneLocked(now time.Time) {
	for hash, sess := range s.sessions {
		if now.After(sess.ExpiresAt) {
			delete(s.sessions, hash)
		}
	}
}
