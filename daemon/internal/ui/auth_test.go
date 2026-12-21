package ui

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"

	"bearbot/daemon/internal/config"
)

type testAuthenticator struct {
	key    *ecdsa.PrivateKey
	credID []byte
	signCt uint32
}

func newTestAuthenticator(t *testing.T) *testAuthenticator {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	credID := make([]byte, 32)
	if _, err := rand.Read(credID); err != nil {
		t.Fatal(err)
	}
	return &testAuthenticator{key: key, credID: credID}
}

func (a *testAuthenticator) cosePublicKey(t *testing.T) []byte {
	t.Helper()
	x := make([]byte, 32)
	y := make([]byte, 32)
	a.key.PublicKey.X.FillBytes(x)
	a.key.PublicKey.Y.FillBytes(y)
	m := map[int]any{
		1:  2,  // kty: EC2
		3:  -7, // alg: ES256
		-1: 1,  // crv: P-256
		-2: x,
		-3: y,
	}
	raw, err := cbor.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func (a *testAuthenticator) makeRegistrationResponse(t *testing.T, rpID, origin, challengeB64 string) []byte {
	t.Helper()
	clientData, err := json.Marshal(map[string]any{
		"type":      "webauthn.create",
		"challenge": challengeB64,
		"origin":    origin,
	})
	if err != nil {
		t.Fatal(err)
	}
	rpHash := sha256.Sum256([]byte(rpID))
	var authData []byte
	authData = append(authData, rpHash[:]...)
	authData = append(authData, 0x45) // UP | UV | AT
	var ct [4]byte
	binary.BigEndian.PutUint32(ct[:], a.signCt)
	authData = append(authData, ct[:]...)
	var aaguid [16]byte
	authData = append(authData, aaguid[:]...)
	var idLen [2]byte
	binary.BigEndian.PutUint16(idLen[:], uint16(len(a.credID)))
	authData = append(authData, idLen[:]...)
	authData = append(authData, a.credID...)
	authData = append(authData, a.cosePublicKey(t)...)

	attObj, err := cbor.Marshal(map[string]any{
		"fmt":      "none",
		"attStmt":  map[string]any{},
		"authData": authData,
	})
	if err != nil {
		t.Fatal(err)
	}
	credIDB64 := base64.RawURLEncoding.EncodeToString(a.credID)
	payload, err := json.Marshal(map[string]any{
		"id":    credIDB64,
		"rawId": credIDB64,
		"type":  "public-key",
		"response": map[string]any{
			"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
			"attestationObject": base64.RawURLEncoding.EncodeToString(attObj),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

func (a *testAuthenticator) makeAssertionResponse(t *testing.T, rpID, origin, challengeB64 string) []byte {
	t.Helper()
	a.signCt++
	clientData, err := json.Marshal(map[string]any{
		"type":      "webauthn.get",
		"challenge": challengeB64,
		"origin":    origin,
	})
	if err != nil {
		t.Fatal(err)
	}
	rpHash := sha256.Sum256([]byte(rpID))
	var authData []byte
	authData = append(authData, rpHash[:]...)
	authData = append(authData, 0x05) // UP | UV
	var ct [4]byte
	binary.BigEndian.PutUint32(ct[:], a.signCt)
	authData = append(authData, ct[:]...)

	clientHash := sha256.Sum256(clientData)
	signed := append(append([]byte{}, authData...), clientHash[:]...)
	digest := sha256.Sum256(signed)
	sig, err := ecdsa.SignASN1(rand.Reader, a.key, digest[:])
	if err != nil {
		t.Fatal(err)
	}

	credIDB64 := base64.RawURLEncoding.EncodeToString(a.credID)
	payload, err := json.Marshal(map[string]any{
		"id":    credIDB64,
		"rawId": credIDB64,
		"type":  "public-key",
		"response": map[string]any{
			"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
			"authenticatorData": base64.RawURLEncoding.EncodeToString(authData),
			"signature":         base64.RawURLEncoding.EncodeToString(sig),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

func extractChallenge(t *testing.T, opts any) string {
	t.Helper()
	raw, err := json.Marshal(opts)
	if err != nil {
		t.Fatal(err)
	}
	var obj struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		t.Fatal(err)
	}
	if obj.Challenge == "" {
		t.Fatalf("empty challenge in %s", raw)
	}
	return obj.Challenge
}

func TestPasskeyFullFlowAndRevocation(t *testing.T) {
	store, err := OpenAuthStore(filepath.Join(t.TempDir(), "ui-auth.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	hub := NewHub()
	sub := hub.Subscribe()
	defer hub.Unsubscribe(sub)

	cfg := config.UI{
		Enabled:       true,
		Listen:        "127.0.0.1:18080",
		BaseURL:       "http://localhost:18080",
		Passkey:       true,
		RPName:        "bearbot",
		SessionTTL:    12 * time.Hour,
		LoginTokenTTL: 5 * time.Minute,
	}
	mgr, err := NewAuthManager(cfg, store, hub, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Token login must be forbidden when passkey=true.
	if _, err := mgr.CreateChallenge(PurposeTokenLogin, "browser", "secret-1"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("token login in passkey mode = %v, want ErrForbidden", err)
	}

	// 1. Create register challenge.
	ch, err := mgr.CreateChallenge(PurposePasskeyRegister, "MacBook Pro", "browser-secret-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(ch.Token, "bbui-") || len(ch.Token) != 31 {
		t.Fatalf("unexpected token %q", ch.Token)
	}

	// Begin before approval must fail.
	if _, err := mgr.BeginPasskeyRegister(ch.ID, "browser-secret-1", "cer-secret-1"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("begin before approve = %v, want ErrForbidden", err)
	}

	// 2. Start long poll and approve via CLI.
	waitDone := make(chan *ChallengeInfo, 1)
	go func() {
		info, werr := mgr.WaitChallenge(context.Background(), ch.ID, "browser-secret-1")
		if werr != nil {
			t.Errorf("WaitChallenge: %v", werr)
			return
		}
		waitDone <- info
	}()
	approval, err := mgr.ApproveToken(strings.ToUpper(ch.Token))
	if err != nil {
		t.Fatal(err)
	}
	if approval.DeviceName != "MacBook Pro" || approval.Purpose != PurposePasskeyRegister {
		t.Fatalf("approval = %+v", approval)
	}
	select {
	case info := <-waitDone:
		if info.Status != "approved" {
			t.Fatalf("wait status = %+v", info)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("WaitChallenge did not wake on approval")
	}

	// Wrong browser secret must be rejected.
	if _, err := mgr.BeginPasskeyRegister(ch.ID, "wrong-secret", "cer-secret-1"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong browser secret = %v, want ErrForbidden", err)
	}

	// 3. Begin and finish real ECDSA P-256 Passkey registration.
	regBegin, err := mgr.BeginPasskeyRegister(ch.ID, "browser-secret-1", "cer-secret-1")
	if err != nil {
		t.Fatal(err)
	}
	auth := newTestAuthenticator(t)
	regResp := auth.makeRegistrationResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, regBegin.Options))
	rec, err := mgr.FinishPasskeyRegister(regBegin.CeremonyID, "cer-secret-1", regResp)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rec.KeyID, "pk-") || rec.Name != "MacBook Pro" {
		t.Fatalf("registered record = %+v", rec)
	}

	// 4. Subsequent Passkey login without any token.
	loginBegin, err := mgr.BeginPasskeyLogin("login-cer-secret")
	if err != nil {
		t.Fatal(err)
	}
	loginResp := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, loginBegin.Options))
	loggedIn, err := mgr.FinishPasskeyLogin(loginBegin.CeremonyID, "login-cer-secret", loginResp)
	if err != nil {
		t.Fatal(err)
	}
	if loggedIn.KeyID != rec.KeyID {
		t.Fatalf("login keyId = %q, want %q", loggedIn.KeyID, rec.KeyID)
	}

	// 5. Revoke Passkey -> DB removed and auth_revoked broadcast on hub.
	name, err := mgr.RevokePasskey(rec.KeyID)
	if err != nil {
		t.Fatal(err)
	}
	if name != "MacBook Pro" {
		t.Fatalf("revoked name = %q", name)
	}
	select {
	case ev := <-sub.Events():
		if ev.Topic != "auth" || !strings.Contains(string(ev.Data), rec.KeyID) || !strings.Contains(string(ev.Data), "auth_revoked") {
			t.Fatalf("unexpected revoke event: %+v %s", ev, ev.Data)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing auth_revoked event")
	}
	list, err := mgr.ListPasskeys()
	if err != nil || len(list) != 0 {
		t.Fatalf("passkeys after revoke = %+v, %v", list, err)
	}
}

func TestTokenOnlyMode(t *testing.T) {
	store, err := OpenAuthStore(filepath.Join(t.TempDir(), "ui-auth.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	cfg := config.UI{
		Enabled:       true,
		Listen:        "127.0.0.1:18080",
		BaseURL:       "http://127.0.0.1:18080",
		Passkey:       false,
		RPName:        "bearbot",
		SessionTTL:    12 * time.Hour,
		LoginTokenTTL: 5 * time.Minute,
	}
	mgr, err := NewAuthManager(cfg, store, NewHub(), nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := mgr.CreateChallenge(PurposePasskeyRegister, "dev", "sec"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("passkey register in token mode = %v, want ErrForbidden", err)
	}
	if _, err := mgr.BeginPasskeyLogin("sec"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("passkey login in token mode = %v, want ErrForbidden", err)
	}

	ch, err := mgr.CreateChallenge(PurposeTokenLogin, "", "browser-sec")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ConsumeTokenLogin(ch.ID, "browser-sec"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("consume before approve = %v, want ErrForbidden", err)
	}
	if _, err := mgr.ApproveToken(ch.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ConsumeTokenLogin(ch.ID, "browser-sec"); err != nil {
		t.Fatal(err)
	}
	// Second consume must fail.
	if _, err := mgr.ConsumeTokenLogin(ch.ID, "browser-sec"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("second consume = %v, want ErrInvalid", err)
	}
}
