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

	// 2. Start long poll and approve via CLI (synchronized without racing ApproveToken ahead of WaitChallenge).
	enteredWait := make(chan struct{}, 1)
	origNow := mgr.now
	mgr.now = func() time.Time {
		select {
		case enteredWait <- struct{}{}:
		default:
		}
		return origNow()
	}
	waitDone := make(chan *ChallengeInfo, 1)
	go func() {
		info, werr := mgr.WaitChallenge(context.Background(), ch.ID, "browser-secret-1")
		if werr != nil {
			t.Errorf("WaitChallenge: %v", werr)
			return
		}
		waitDone <- info
	}()
	select {
	case <-enteredWait:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitChallenge did not start")
	}
	// Acquire & release mgr.mu so WaitChallenge is guaranteed to have passed challengeStatusLocked with pending != nil.
	mgr.mu.Lock()
	mgr.mu.Unlock()
	mgr.now = origNow
	select {
	case info := <-waitDone:
		t.Fatalf("WaitChallenge returned before approval: %+v", info)
	default:
	}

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

func newTestPasskeyManager(t *testing.T, clock *time.Time) (*AuthManager, *AuthStore) {
	t.Helper()
	store, err := OpenAuthStore(filepath.Join(t.TempDir(), "ui-auth.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cfg := config.UI{
		Enabled:       true,
		Listen:        "127.0.0.1:18080",
		BaseURL:       "http://localhost:18080",
		Passkey:       true,
		RPName:        "bearbot",
		SessionTTL:    12 * time.Hour,
		LoginTokenTTL: 5 * time.Minute,
	}
	mgr, err := NewAuthManager(cfg, store, NewHub(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if clock != nil {
		mgr.now = func() time.Time { return *clock }
	}
	return mgr, store
}

func registerPasskeyForTest(t *testing.T, mgr *AuthManager, auth *testAuthenticator, name string) *PasskeyRecord {
	t.Helper()
	ch, err := mgr.CreateChallenge(PurposePasskeyRegister, name, "bsec-"+name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(ch.Token); err != nil {
		t.Fatal(err)
	}
	begin, err := mgr.BeginPasskeyRegister(ch.ID, "bsec-"+name, "csec-"+name)
	if err != nil {
		t.Fatal(err)
	}
	raw := auth.makeRegistrationResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, begin.Options))
	rec, err := mgr.FinishPasskeyRegister(begin.CeremonyID, "csec-"+name, raw)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func TestWebAuthnSecurityNegativesAndCloneDetection(t *testing.T) {
	now := time.Unix(1700000000, 0)
	mgr, _ := newTestPasskeyManager(t, &now)
	auth := newTestAuthenticator(t)
	_ = registerPasskeyForTest(t, mgr, auth, "Primary")

	// Valid first login increments signCt to 1.
	begin, err := mgr.BeginPasskeyLogin("c1")
	if err != nil {
		t.Fatal(err)
	}
	resp := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, begin.Options))
	if _, err := mgr.FinishPasskeyLogin(begin.CeremonyID, "c1", resp); err != nil {
		t.Fatalf("first valid login: %v", err)
	}

	// Ceremony single-use replay must fail with ErrExpired.
	if _, err := mgr.FinishPasskeyLogin(begin.CeremonyID, "c1", resp); !errors.Is(err, ErrExpired) {
		t.Fatalf("replay ceremony = %v, want ErrExpired", err)
	}

	// Wrong ceremonySecret must fail with ErrForbidden (and keep ceremony? wait: wrong secret fails).
	bWrongSec, err := mgr.BeginPasskeyLogin("good-sec")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.FinishPasskeyLogin(bWrongSec.CeremonyID, "bad-sec", resp); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong ceremonySecret = %v, want ErrForbidden", err)
	}

	// Wrong ECDSA signature (signed with a different key).
	bSig, err := mgr.BeginPasskeyLogin("c-sig")
	if err != nil {
		t.Fatal(err)
	}
	otherAuth := newTestAuthenticator(t)
	otherAuth.credID = auth.credID
	otherAuth.signCt = auth.signCt
	badSigResp := otherAuth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, bSig.Options))
	if _, err := mgr.FinishPasskeyLogin(bSig.CeremonyID, "c-sig", badSigResp); !errors.Is(err, ErrForbidden) {
		t.Fatalf("invalid ECDSA signature = %v, want ErrForbidden", err)
	}

	// Wrong origin.
	bOrigin, err := mgr.BeginPasskeyLogin("c-origin")
	if err != nil {
		t.Fatal(err)
	}
	badOrigin := auth.makeAssertionResponse(t, "localhost", "https://evil.example", extractChallenge(t, bOrigin.Options))
	if _, err := mgr.FinishPasskeyLogin(bOrigin.CeremonyID, "c-origin", badOrigin); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong origin = %v, want ErrForbidden", err)
	}

	// Wrong rpId.
	bRP, err := mgr.BeginPasskeyLogin("c-rp")
	if err != nil {
		t.Fatal(err)
	}
	badRP := auth.makeAssertionResponse(t, "evil.example", "http://localhost:18080", extractChallenge(t, bRP.Options))
	if _, err := mgr.FinishPasskeyLogin(bRP.CeremonyID, "c-rp", badRP); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong rpId = %v, want ErrForbidden", err)
	}

	// Wrong challenge.
	bCh, err := mgr.BeginPasskeyLogin("c-ch")
	if err != nil {
		t.Fatal(err)
	}
	badCh := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", base64.RawURLEncoding.EncodeToString([]byte("wrong-challenge-bytes")))
	if _, err := mgr.FinishPasskeyLogin(bCh.CeremonyID, "c-ch", badCh); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong challenge = %v, want ErrForbidden", err)
	}

	// Tampered clientDataJSON after signing.
	bTamper, err := mgr.BeginPasskeyLogin("c-tamper")
	if err != nil {
		t.Fatal(err)
	}
	validForTamper := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, bTamper.Options))
	var parsedPayload map[string]any
	if err := json.Unmarshal(validForTamper, &parsedPayload); err != nil {
		t.Fatal(err)
	}
	respMap := parsedPayload["response"].(map[string]any)
	tamperedCD, _ := json.Marshal(map[string]any{
		"type":      "webauthn.get",
		"challenge": extractChallenge(t, bTamper.Options),
		"origin":    "http://localhost:18080",
		"extra":     "tampered",
	})
	respMap["clientDataJSON"] = base64.RawURLEncoding.EncodeToString(tamperedCD)
	tamperedBytes, _ := json.Marshal(parsedPayload)
	if _, err := mgr.FinishPasskeyLogin(bTamper.CeremonyID, "c-tamper", tamperedBytes); !errors.Is(err, ErrForbidden) {
		t.Fatalf("tampered clientDataJSON = %v, want ErrForbidden", err)
	}

	// Sign-count rollback / clone detection: advance stored counter to 10 via valid login, then send signCount=5.
	auth.signCt = 9
	bAdvance, err := mgr.BeginPasskeyLogin("c-adv")
	if err != nil {
		t.Fatal(err)
	}
	advResp := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, bAdvance.Options))
	if _, err := mgr.FinishPasskeyLogin(bAdvance.CeremonyID, "c-adv", advResp); err != nil {
		t.Fatalf("advance signCt login: %v", err)
	}
	auth.signCt = 4 // makeAssertionResponse increments to 5 <= stored 10 -> clone warning!
	bClone, err := mgr.BeginPasskeyLogin("c-clone")
	if err != nil {
		t.Fatal(err)
	}
	cloneResp := auth.makeAssertionResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, bClone.Options))
	if _, err := mgr.FinishPasskeyLogin(bClone.CeremonyID, "c-clone", cloneResp); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sign-count rollback = %v, want ErrForbidden", err)
	}

	// Cross-kind ceremony confusion (login ceremony used in FinishPasskeyRegister, register ceremony used in FinishPasskeyLogin).
	bLoginOnly, err := mgr.BeginPasskeyLogin("c-cross1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.FinishPasskeyRegister(bLoginOnly.CeremonyID, "c-cross1", resp); !errors.Is(err, ErrExpired) {
		t.Fatalf("login ceremony in register finish = %v, want ErrExpired", err)
	}

	chReg, err := mgr.CreateChallenge(PurposePasskeyRegister, "Cross", "bsec-cross")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(chReg.Token); err != nil {
		t.Fatal(err)
	}
	bRegOnly, err := mgr.BeginPasskeyRegister(chReg.ID, "bsec-cross", "c-cross2")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.FinishPasskeyLogin(bRegOnly.CeremonyID, "c-cross2", resp); !errors.Is(err, ErrExpired) {
		t.Fatalf("register ceremony in login finish = %v, want ErrExpired", err)
	}

	// Expired ceremony via injectable clock.
	bExp, err := mgr.BeginPasskeyLogin("c-exp")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(ceremonyTTL + time.Second)
	if _, err := mgr.FinishPasskeyLogin(bExp.CeremonyID, "c-exp", resp); !errors.Is(err, ErrExpired) {
		t.Fatalf("expired ceremony = %v, want ErrExpired", err)
	}
}

func TestDuplicatePasskeyDoesNotBurnApprovedChallenge(t *testing.T) {
	now := time.Unix(1700000000, 0)
	mgr, _ := newTestPasskeyManager(t, &now)
	auth1 := newTestAuthenticator(t)
	_ = registerPasskeyForTest(t, mgr, auth1, "Dev1")

	// Create and approve a new challenge, attempt to register the SAME credential_id -> DB error.
	ch, err := mgr.CreateChallenge(PurposePasskeyRegister, "Dev2", "bsec-2")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(ch.Token); err != nil {
		t.Fatal(err)
	}
	b1, err := mgr.BeginPasskeyRegister(ch.ID, "bsec-2", "csec-dup")
	if err != nil {
		t.Fatal(err)
	}
	dupResp := auth1.makeRegistrationResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, b1.Options))
	if _, err := mgr.FinishPasskeyRegister(b1.CeremonyID, "csec-dup", dupResp); err == nil {
		t.Fatal("duplicate credential registration succeeded, want DB error")
	}

	// Challenge must still be usable with a fresh authenticator (not burned!).
	b2, err := mgr.BeginPasskeyRegister(ch.ID, "bsec-2", "csec-fresh")
	if err != nil {
		t.Fatalf("challenge was burned after duplicate DB error: %v", err)
	}
	auth2 := newTestAuthenticator(t)
	freshResp := auth2.makeRegistrationResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, b2.Options))
	rec, err := mgr.FinishPasskeyRegister(b2.CeremonyID, "csec-fresh", freshResp)
	if err != nil {
		t.Fatalf("retry registration with fresh credential failed: %v", err)
	}
	if rec.Name != "Dev2" {
		t.Fatalf("rec = %+v", rec)
	}
}

func TestChallengeExpirationApproveWaitAndDoSCaps(t *testing.T) {
	now := time.Unix(1700000000, 0)
	mgr, _ := newTestPasskeyManager(t, &now)

	// ApproveToken bad format & unknown token.
	if _, err := mgr.ApproveToken("bad-token"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad format approve = %v, want ErrInvalid", err)
	}
	if _, err := mgr.ApproveToken("bbui-" + strings.Repeat("a", 26)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown token approve = %v, want ErrNotFound", err)
	}

	// Challenge TTL expiration via controlled clock.
	ch, err := mgr.CreateChallenge(PurposePasskeyRegister, "ClockDev", "bsec-clk")
	if err != nil {
		t.Fatal(err)
	}

	// WaitChallenge with wrong browserSecret -> ErrForbidden; unknown ID -> expired.
	if _, err := mgr.WaitChallenge(context.Background(), ch.ID, "wrong-sec"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("WaitChallenge wrong secret = %v, want ErrForbidden", err)
	}
	if info, err := mgr.WaitChallenge(context.Background(), "no-such-id", "sec"); err != nil || info.Status != "expired" {
		t.Fatalf("WaitChallenge unknown = %+v, %v", info, err)
	}

	// WaitChallenge respects ctx cancellation.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := mgr.WaitChallenge(ctx, ch.ID, "bsec-clk"); !errors.Is(err, context.Canceled) {
		t.Fatalf("WaitChallenge canceled = %v, want context.Canceled", err)
	}

	// WaitChallenge uses m.now() for remaining duration: set clock 20ms before expiry so WaitChallenge returns promptly.
	now = now.Add(5*time.Minute - 20*time.Millisecond)
	start := time.Now()
	info, err := mgr.WaitChallenge(context.Background(), ch.ID, "bsec-clk")
	if err != nil {
		t.Fatalf("WaitChallenge near expiry: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("WaitChallenge ignored injectable clock: took %v", elapsed)
	}
	if info.Status != "pending" {
		t.Fatalf("WaitChallenge status before clock passes expiry = %+v", info)
	}

	// Advance clock past expiry -> ApproveToken returns ErrNotFound/ErrExpired and WaitChallenge returns expired.
	now = now.Add(time.Minute)
	if _, err := mgr.ApproveToken(ch.Token); !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrExpired) {
		t.Fatalf("ApproveToken expired = %v", err)
	}
	if info, err := mgr.WaitChallenge(context.Background(), ch.ID, "bsec-clk"); err != nil || info.Status != "expired" {
		t.Fatalf("WaitChallenge expired = %+v, %v", info, err)
	}

	// Double approve & approve after consumed.
	ch2, err := mgr.CreateChallenge(PurposePasskeyRegister, "DupApprove", "bsec-dup")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(ch2.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(ch2.Token); !errors.Is(err, ErrInvalid) {
		t.Fatalf("double approve = %v, want ErrInvalid", err)
	}
	b, err := mgr.BeginPasskeyRegister(ch2.ID, "bsec-dup", "csec-dup2")
	if err != nil {
		t.Fatal(err)
	}
	auth := newTestAuthenticator(t)
	if _, err := mgr.FinishPasskeyRegister(b.CeremonyID, "csec-dup2", auth.makeRegistrationResponse(t, "localhost", "http://localhost:18080", extractChallenge(t, b.Options))); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApproveToken(ch2.Token); !errors.Is(err, ErrInvalid) {
		t.Fatalf("approve consumed = %v, want ErrInvalid", err)
	}

	// DoS cap: maxPendingChallenges = 64.
	capClock := time.Unix(1700100000, 0)
	mgrCap, _ := newTestPasskeyManager(t, &capClock)
	for i := range maxPendingChallenges {
		if _, err := mgrCap.CreateChallenge(PurposePasskeyRegister, "dev", "sec"); err != nil {
			t.Fatalf("challenge %d: %v", i, err)
		}
	}
	if _, err := mgrCap.CreateChallenge(PurposePasskeyRegister, "overflow", "sec"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("65th challenge = %v, want ErrInvalid", err)
	}

	// DoS cap: maxCeremonies = 64.
	cerClock := time.Unix(1700200000, 0)
	mgrCer, _ := newTestPasskeyManager(t, &cerClock)
	_ = registerPasskeyForTest(t, mgrCer, newTestAuthenticator(t), "CapDev")
	for i := range maxCeremonies {
		if _, err := mgrCer.BeginPasskeyLogin("sec"); err != nil {
			t.Fatalf("ceremony %d: %v", i, err)
		}
	}
	if _, err := mgrCer.BeginPasskeyLogin("sec"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("65th ceremony = %v, want ErrInvalid", err)
	}
}
