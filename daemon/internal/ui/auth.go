package ui

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"

	"bearbot/daemon/internal/config"
)

const (
	PurposePasskeyRegister = "passkey_register"
	PurposeTokenLogin      = "token_login"

	maxPendingChallenges = 64
	ceremonyTTL          = 2 * time.Minute
	maxCeremonies        = 64
)

var (
	ErrForbidden = errors.New("操作被当前认证模式禁止")
	ErrNotFound  = errors.New("未找到对应记录")
	ErrInvalid   = errors.New("请求参数无效")
	ErrExpired   = errors.New("挑战已过期")
)

type AuthError struct {
	Kind error
	Msg  string
}

func (e *AuthError) Error() string { return e.Msg }
func (e *AuthError) Unwrap() error { return e.Kind }

func authErr(kind error, format string, args ...any) error {
	return &AuthError{Kind: kind, Msg: fmt.Sprintf(format, args...)}
}

type ChallengeInfo struct {
	ID         string `json:"id"`
	Token      string `json:"token,omitempty"`
	Purpose    string `json:"purpose"`
	DeviceName string `json:"deviceName,omitempty"`
	Status     string `json:"status"` // pending | approved | expired | consumed
	ExpiresAt  int64  `json:"expiresAt"`
}

type ApprovalInfo struct {
	ID         string `json:"id"`
	Purpose    string `json:"purpose"`
	DeviceName string `json:"deviceName"`
}

type AuthConfig struct {
	PasskeyEnabled   bool   `json:"passkeyEnabled"`
	HasPasskeys      bool   `json:"hasPasskeys"`
	PasskeyCount     int    `json:"passkeyCount"`
	RPID             string `json:"rpId"`
	RPName           string `json:"rpName"`
	BaseURL          string `json:"baseUrl"`
	SessionTTLSec    int64  `json:"sessionTtlSec"`
	LoginTokenTTLSec int64  `json:"loginTokenTtlSec"`
}

type challenge struct {
	id         string
	purpose    string
	deviceName string
	tokenHash  [32]byte
	secretHash [32]byte
	createdAt  time.Time
	expiresAt  time.Time
	approved   bool
	approvedAt time.Time
	consumed   bool
	notify     chan struct{}
}

type ceremony struct {
	id          string
	kind        string // register | login
	challengeID string
	deviceName  string
	secretHash  [32]byte
	session     webauthn.SessionData
	expiresAt   time.Time
}

type waUser struct {
	id          []byte
	displayName string
	creds       []webauthn.Credential
}

func (u waUser) WebAuthnID() []byte                         { return u.id }
func (u waUser) WebAuthnName() string                       { return "bearbot-admin" }
func (u waUser) WebAuthnDisplayName() string                { return u.displayName }
func (u waUser) WebAuthnCredentials() []webauthn.Credential { return u.creds }

type AuthManager struct {
	cfg   config.UI
	store *AuthStore
	hub   *Hub
	log   *slog.Logger
	wa    *webauthn.WebAuthn
	now   func() time.Time

	mu         sync.Mutex
	challenges map[string]*challenge
	ceremonies map[string]*ceremony
}

func NewAuthManager(cfg config.UI, store *AuthStore, hub *Hub, log *slog.Logger) (*AuthManager, error) {
	if store == nil {
		return nil, errors.New("UI 认证存储为空")
	}
	if log == nil {
		log = slog.Default()
	}
	var wa *webauthn.WebAuthn
	if cfg.Passkey {
		var err error
		wa, err = webauthn.New(&webauthn.Config{
			RPID:          cfg.EffectiveRPID(),
			RPDisplayName: cfg.RPName,
			RPOrigins:     []string{cfg.BaseURL},
			AuthenticatorSelection: protocol.AuthenticatorSelection{
				ResidentKey:      protocol.ResidentKeyRequirementPreferred,
				UserVerification: protocol.VerificationPreferred,
			},
			AttestationPreference: protocol.PreferNoAttestation,
		})
		if err != nil {
			return nil, fmt.Errorf("初始化 WebAuthn 失败：%w", err)
		}
	}
	return &AuthManager{
		cfg:        cfg,
		store:      store,
		hub:        hub,
		log:        log,
		wa:         wa,
		now:        time.Now,
		challenges: make(map[string]*challenge),
		ceremonies: make(map[string]*ceremony),
	}, nil
}

func (m *AuthManager) Config() (AuthConfig, error) {
	count, err := m.store.CountPasskeys()
	if err != nil {
		return AuthConfig{}, err
	}
	return AuthConfig{
		PasskeyEnabled:   m.cfg.Passkey,
		HasPasskeys:      count > 0,
		PasskeyCount:     count,
		RPID:             m.cfg.EffectiveRPID(),
		RPName:           m.cfg.RPName,
		BaseURL:          m.cfg.BaseURL,
		SessionTTLSec:    int64(m.cfg.SessionTTL.Seconds()),
		LoginTokenTTLSec: int64(m.cfg.LoginTokenTTL.Seconds()),
	}, nil
}

func generateToken() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		panic(err)
	}
	enc := strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(raw[:]))
	return "bbui-" + enc
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func sha256Sum(s string) [32]byte {
	return sha256.Sum256([]byte(s))
}

func constantTimeHashEqual(a, b [32]byte) bool {
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

func (m *AuthManager) pruneLocked(now time.Time) {
	for id, c := range m.challenges {
		if now.After(c.expiresAt) || (c.consumed && now.Sub(c.createdAt) > time.Minute) {
			delete(m.challenges, id)
		}
	}
	for id, cer := range m.ceremonies {
		if now.After(cer.expiresAt) {
			delete(m.ceremonies, id)
		}
	}
}

func (m *AuthManager) CreateChallenge(purpose, deviceName, browserSecret string) (*ChallengeInfo, error) {
	if strings.TrimSpace(browserSecret) == "" {
		return nil, authErr(ErrInvalid, "缺少浏览器挑战绑定密钥")
	}
	switch purpose {
	case PurposePasskeyRegister:
		if !m.cfg.Passkey {
			return nil, authErr(ErrForbidden, "当前未启用 Passkey 认证，不能注册 Passkey")
		}
		deviceName = strings.TrimSpace(deviceName)
		if deviceName == "" {
			deviceName = "未命名设备"
		}
		if len([]rune(deviceName)) > 64 {
			return nil, authErr(ErrInvalid, "设备名称不能超过 64 个字符")
		}
	case PurposeTokenLogin:
		if m.cfg.Passkey {
			return nil, authErr(ErrForbidden, "已启用 Passkey 模式，不允许使用纯令牌登录")
		}
		deviceName = strings.TrimSpace(deviceName)
		if deviceName == "" {
			deviceName = "浏览器登录"
		}
	default:
		return nil, authErr(ErrInvalid, "不支持的挑战用途 %q", purpose)
	}

	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(now)

	pending := 0
	for _, c := range m.challenges {
		if !c.consumed && now.Before(c.expiresAt) {
			pending++
		}
	}
	if pending >= maxPendingChallenges {
		return nil, authErr(ErrInvalid, "待处理认证挑战数量已达上限（%d），请稍后再试", maxPendingChallenges)
	}

	token := generateToken()
	id := randomHex(16)
	expires := now.Add(m.cfg.LoginTokenTTL)
	c := &challenge{
		id:         id,
		purpose:    purpose,
		deviceName: deviceName,
		tokenHash:  sha256Sum(strings.ToLower(token)),
		secretHash: sha256Sum(browserSecret),
		createdAt:  now,
		expiresAt:  expires,
		notify:     make(chan struct{}),
	}
	m.challenges[id] = c
	m.log.Info("ui auth challenge created", "id", id, "purpose", purpose, "device", deviceName)
	return &ChallengeInfo{
		ID:         id,
		Token:      token,
		Purpose:    purpose,
		DeviceName: deviceName,
		Status:     "pending",
		ExpiresAt:  expires.UnixMilli(),
	}, nil
}

func (m *AuthManager) ApproveToken(rawToken string) (*ApprovalInfo, error) {
	token := strings.ToLower(strings.TrimSpace(rawToken))
	if !strings.HasPrefix(token, "bbui-") || len(token) != 5+26 {
		return nil, authErr(ErrInvalid, "令牌格式无效，应为 bbui-<26 位字符>")
	}
	hash := sha256Sum(token)
	now := m.now()

	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(now)

	var matched *challenge
	for _, c := range m.challenges {
		if constantTimeHashEqual(c.tokenHash, hash) {
			matched = c
			break
		}
	}
	if matched == nil {
		return nil, authErr(ErrNotFound, "令牌不存在或已过期")
	}
	if now.After(matched.expiresAt) {
		delete(m.challenges, matched.id)
		return nil, authErr(ErrExpired, "令牌已过期")
	}
	if matched.consumed {
		return nil, authErr(ErrInvalid, "该令牌已被使用")
	}
	if matched.approved {
		return nil, authErr(ErrInvalid, "该令牌已被批准")
	}
	matched.approved = true
	matched.approvedAt = now
	close(matched.notify)
	m.log.Info("ui auth token approved via cli", "challengeId", matched.id, "purpose", matched.purpose, "device", matched.deviceName)
	return &ApprovalInfo{
		ID:         matched.id,
		Purpose:    matched.purpose,
		DeviceName: matched.deviceName,
	}, nil
}

func (m *AuthManager) WaitChallenge(ctx context.Context, id, browserSecret string) (*ChallengeInfo, error) {
	if id == "" || browserSecret == "" {
		return nil, authErr(ErrInvalid, "缺少挑战标识或浏览器绑定密钥")
	}
	secretHash := sha256Sum(browserSecret)
	m.mu.Lock()
	c, ok := m.challenges[id]
	if !ok {
		m.mu.Unlock()
		return &ChallengeInfo{ID: id, Status: "expired"}, nil
	}
	if !constantTimeHashEqual(c.secretHash, secretHash) {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "浏览器挑战绑定校验失败")
	}
	now := m.now()
	if c.consumed {
		info := m.challengeInfoLocked(c, "consumed")
		m.mu.Unlock()
		return info, nil
	}
	if now.After(c.expiresAt) {
		delete(m.challenges, id)
		m.mu.Unlock()
		return &ChallengeInfo{ID: id, Purpose: c.purpose, DeviceName: c.deviceName, Status: "expired", ExpiresAt: c.expiresAt.UnixMilli()}, nil
	}
	if c.approved {
		info := m.challengeInfoLocked(c, "approved")
		m.mu.Unlock()
		return info, nil
	}
	notify := c.notify
	remaining := time.Until(c.expiresAt)
	if remaining > 25*time.Second {
		remaining = 25 * time.Second
	}
	m.mu.Unlock()

	timer := time.NewTimer(max(remaining, 10*time.Millisecond))
	defer timer.Stop()

	select {
	case <-notify:
	case <-timer.C:
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok = m.challenges[id]
	if !ok {
		return &ChallengeInfo{ID: id, Status: "expired"}, nil
	}
	now = m.now()
	switch {
	case c.consumed:
		return m.challengeInfoLocked(c, "consumed"), nil
	case now.After(c.expiresAt):
		delete(m.challenges, id)
		return m.challengeInfoLocked(c, "expired"), nil
	case c.approved:
		return m.challengeInfoLocked(c, "approved"), nil
	default:
		return m.challengeInfoLocked(c, "pending"), nil
	}
}

func (m *AuthManager) challengeInfoLocked(c *challenge, status string) *ChallengeInfo {
	return &ChallengeInfo{
		ID:         c.id,
		Purpose:    c.purpose,
		DeviceName: c.deviceName,
		Status:     status,
		ExpiresAt:  c.expiresAt.UnixMilli(),
	}
}

func (m *AuthManager) ConsumeTokenLogin(id, browserSecret string) (*ApprovalInfo, error) {
	if m.cfg.Passkey {
		return nil, authErr(ErrForbidden, "已启用 Passkey 模式，不允许使用纯令牌登录")
	}
	if id == "" || browserSecret == "" {
		return nil, authErr(ErrInvalid, "缺少挑战标识或浏览器绑定密钥")
	}
	secretHash := sha256Sum(browserSecret)
	now := m.now()

	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.challenges[id]
	if !ok || now.After(c.expiresAt) {
		delete(m.challenges, id)
		return nil, authErr(ErrExpired, "登录挑战不存在或已过期")
	}
	if !constantTimeHashEqual(c.secretHash, secretHash) {
		return nil, authErr(ErrForbidden, "浏览器挑战绑定校验失败")
	}
	if c.purpose != PurposeTokenLogin {
		return nil, authErr(ErrForbidden, "该挑战不能用于纯令牌登录")
	}
	if !c.approved {
		return nil, authErr(ErrForbidden, "登录挑战尚未获得 CLI 批准")
	}
	if c.consumed {
		return nil, authErr(ErrInvalid, "登录挑战已被使用")
	}
	c.consumed = true
	m.log.Info("ui token login completed", "challengeId", c.id)
	return &ApprovalInfo{ID: c.id, Purpose: c.purpose, DeviceName: c.deviceName}, nil
}

func (m *AuthManager) loadWAUser() (waUser, map[string]PasskeyRecord, error) {
	handle, err := m.store.UserHandle()
	if err != nil {
		return waUser{}, nil, err
	}
	creds, byCredID, err := m.store.LoadCredentials()
	if err != nil {
		return waUser{}, nil, err
	}
	return waUser{id: handle, displayName: m.cfg.RPName, creds: creds}, byCredID, nil
}

type CeremonyBeginResult struct {
	CeremonyID string `json:"ceremonyId"`
	Options    any    `json:"options"`
}

func (m *AuthManager) BeginPasskeyRegister(challengeID, browserSecret, ceremonySecret string) (*CeremonyBeginResult, error) {
	if !m.cfg.Passkey || m.wa == nil {
		return nil, authErr(ErrForbidden, "当前未启用 Passkey 认证")
	}
	if challengeID == "" || browserSecret == "" || ceremonySecret == "" {
		return nil, authErr(ErrInvalid, "缺少注册所需参数")
	}
	secretHash := sha256Sum(browserSecret)
	now := m.now()

	m.mu.Lock()
	m.pruneLocked(now)
	if len(m.ceremonies) >= maxCeremonies {
		m.mu.Unlock()
		return nil, authErr(ErrInvalid, "待处理的 Passkey 认证会话数量已达上限（%d），请稍后再试", maxCeremonies)
	}
	c, ok := m.challenges[challengeID]
	if !ok || now.After(c.expiresAt) {
		delete(m.challenges, challengeID)
		m.mu.Unlock()
		return nil, authErr(ErrExpired, "注册挑战不存在或已过期")
	}
	if !constantTimeHashEqual(c.secretHash, secretHash) {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "浏览器挑战绑定校验失败")
	}
	if c.purpose != PurposePasskeyRegister {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "挑战用途不匹配")
	}
	if !c.approved {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "注册挑战尚未通过 CLI 批准")
	}
	if c.consumed {
		m.mu.Unlock()
		return nil, authErr(ErrInvalid, "注册挑战已被使用")
	}
	deviceName := c.deviceName
	m.mu.Unlock()

	user, _, err := m.loadWAUser()
	if err != nil {
		return nil, err
	}
	exclusions := make([]protocol.CredentialDescriptor, 0, len(user.creds))
	for i := range user.creds {
		exclusions = append(exclusions, user.creds[i].Descriptor())
	}
	creation, session, err := m.wa.BeginRegistration(user, webauthn.WithExclusions(exclusions))
	if err != nil {
		return nil, fmt.Errorf("生成 Passkey 注册挑战失败：%w", err)
	}

	cerID := randomHex(16)
	m.mu.Lock()
	m.pruneLocked(m.now())
	if len(m.ceremonies) >= maxCeremonies {
		m.mu.Unlock()
		return nil, authErr(ErrInvalid, "待处理的 Passkey 认证会话数量已达上限（%d），请稍后再试", maxCeremonies)
	}
	m.ceremonies[cerID] = &ceremony{
		id:          cerID,
		kind:        "register",
		challengeID: challengeID,
		deviceName:  deviceName,
		secretHash:  sha256Sum(ceremonySecret),
		session:     *session,
		expiresAt:   m.now().Add(ceremonyTTL),
	}
	m.mu.Unlock()
	return &CeremonyBeginResult{CeremonyID: cerID, Options: creation.Response}, nil
}

func (m *AuthManager) FinishPasskeyRegister(ceremonyID, ceremonySecret string, rawResponse []byte) (*PasskeyRecord, error) {
	if !m.cfg.Passkey || m.wa == nil {
		return nil, authErr(ErrForbidden, "当前未启用 Passkey 认证")
	}
	if ceremonyID == "" || ceremonySecret == "" {
		return nil, authErr(ErrInvalid, "缺少注册验证参数")
	}
	now := m.now()
	m.mu.Lock()
	cer, ok := m.ceremonies[ceremonyID]
	if !ok || now.After(cer.expiresAt) || cer.kind != "register" {
		delete(m.ceremonies, ceremonyID)
		m.mu.Unlock()
		return nil, authErr(ErrExpired, "Passkey 注册会话不存在或已过期")
	}
	if !constantTimeHashEqual(cer.secretHash, sha256Sum(ceremonySecret)) {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "Passkey 注册会话校验失败")
	}
	delete(m.ceremonies, ceremonyID)
	m.mu.Unlock()

	parsed, err := protocol.ParseCredentialCreationResponseBytes(rawResponse)
	if err != nil {
		return nil, authErr(ErrInvalid, "Passkey 注册响应格式无效：%v", err)
	}
	user, _, err := m.loadWAUser()
	if err != nil {
		return nil, err
	}
	cred, err := m.wa.CreateCredential(user, cer.session, parsed)
	if err != nil {
		return nil, authErr(ErrForbidden, "Passkey 注册验证失败：%v", err)
	}

	m.mu.Lock()
	c, ok := m.challenges[cer.challengeID]
	if !ok || now.After(c.expiresAt) || !c.approved || c.consumed {
		m.mu.Unlock()
		return nil, authErr(ErrExpired, "注册挑战已过期或已被使用")
	}
	c.consumed = true
	m.mu.Unlock()

	rec, err := m.store.AddPasskey(cer.deviceName, *cred, now)
	if err != nil {
		return nil, err
	}
	m.log.Info("ui passkey registered", "keyId", rec.KeyID, "device", rec.Name)
	return rec, nil
}

func (m *AuthManager) BeginPasskeyLogin(ceremonySecret string) (*CeremonyBeginResult, error) {
	if !m.cfg.Passkey || m.wa == nil {
		return nil, authErr(ErrForbidden, "当前未启用 Passkey 认证")
	}
	if ceremonySecret == "" {
		return nil, authErr(ErrInvalid, "缺少登录会话密钥")
	}
	m.mu.Lock()
	m.pruneLocked(m.now())
	if len(m.ceremonies) >= maxCeremonies {
		m.mu.Unlock()
		return nil, authErr(ErrInvalid, "待处理的 Passkey 认证会话数量已达上限（%d），请稍后再试", maxCeremonies)
	}
	m.mu.Unlock()
	user, _, err := m.loadWAUser()
	if err != nil {
		return nil, err
	}
	if len(user.creds) == 0 {
		return nil, authErr(ErrNotFound, "还没有已注册的 Passkey，请先注册新设备")
	}
	assertion, session, err := m.wa.BeginLogin(user)
	if err != nil {
		return nil, fmt.Errorf("生成 Passkey 登录挑战失败：%w", err)
	}
	cerID := randomHex(16)
	now := m.now()
	m.mu.Lock()
	m.pruneLocked(now)
	if len(m.ceremonies) >= maxCeremonies {
		m.mu.Unlock()
		return nil, authErr(ErrInvalid, "待处理的 Passkey 认证会话数量已达上限（%d），请稍后再试", maxCeremonies)
	}
	m.ceremonies[cerID] = &ceremony{
		id:         cerID,
		kind:       "login",
		secretHash: sha256Sum(ceremonySecret),
		session:    *session,
		expiresAt:  now.Add(ceremonyTTL),
	}
	m.mu.Unlock()
	return &CeremonyBeginResult{CeremonyID: cerID, Options: assertion.Response}, nil
}

func (m *AuthManager) FinishPasskeyLogin(ceremonyID, ceremonySecret string, rawResponse []byte) (*PasskeyRecord, error) {
	if !m.cfg.Passkey || m.wa == nil {
		return nil, authErr(ErrForbidden, "当前未启用 Passkey 认证")
	}
	if ceremonyID == "" || ceremonySecret == "" {
		return nil, authErr(ErrInvalid, "缺少登录验证参数")
	}
	now := m.now()
	m.mu.Lock()
	cer, ok := m.ceremonies[ceremonyID]
	if !ok || now.After(cer.expiresAt) || cer.kind != "login" {
		delete(m.ceremonies, ceremonyID)
		m.mu.Unlock()
		return nil, authErr(ErrExpired, "Passkey 登录会话不存在或已过期")
	}
	if !constantTimeHashEqual(cer.secretHash, sha256Sum(ceremonySecret)) {
		m.mu.Unlock()
		return nil, authErr(ErrForbidden, "Passkey 登录会话校验失败")
	}
	delete(m.ceremonies, ceremonyID)
	m.mu.Unlock()

	parsed, err := protocol.ParseCredentialRequestResponseBytes(rawResponse)
	if err != nil {
		return nil, authErr(ErrInvalid, "Passkey 登录响应格式无效：%v", err)
	}
	user, byCredID, err := m.loadWAUser()
	if err != nil {
		return nil, err
	}
	cred, err := m.wa.ValidateLogin(user, cer.session, parsed)
	if err != nil {
		return nil, authErr(ErrForbidden, "Passkey 签名校验失败：%v", err)
	}
	rec, ok := byCredID[base64.RawURLEncoding.EncodeToString(cred.ID)]
	if !ok {
		return nil, authErr(ErrNotFound, "对应的 Passkey 记录不存在")
	}
	if err := m.store.UpdateCredential(rec.KeyID, *cred, now); err != nil {
		return nil, err
	}
	rec.LastUsedAt = now.UnixMilli()
	m.log.Info("ui passkey login succeeded", "keyId", rec.KeyID, "device", rec.Name)
	return &rec, nil
}

func (m *AuthManager) ListPasskeys() ([]PasskeyRecord, error) {
	return m.store.ListPasskeys()
}

func (m *AuthManager) RevokePasskey(keyID string) (string, error) {
	keyID = strings.TrimSpace(keyID)
	if keyID == "" {
		return "", authErr(ErrInvalid, "缺少 Passkey 标识")
	}
	name, err := m.store.RevokePasskey(keyID)
	if err != nil {
		return "", authErr(ErrNotFound, "%v", err)
	}
	m.log.Info("ui passkey revoked", "keyId", keyID, "device", name)
	if m.hub != nil {
		m.hub.Publish("auth", map[string]any{
			"kind":  "auth_revoked",
			"keyId": keyID,
		})
	}
	return name, nil
}
