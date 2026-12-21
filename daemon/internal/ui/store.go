package ui

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

type PasskeyRecord struct {
	KeyID      string `json:"keyId"`
	Name       string `json:"name"`
	CreatedAt  int64  `json:"createdAt"`
	LastUsedAt int64  `json:"lastUsedAt"`
}

type AuthStore struct {
	mu       sync.Mutex
	db       *sql.DB
	path     string
	rootless bool
	closed   bool
}

func OpenAuthStore(path string, rootless bool) (*AuthStore, error) {
	if path == "" {
		return nil, errors.New("UI 认证数据库路径为空")
	}
	if err := ensurePrivateFile(path, rootless); err != nil {
		return nil, err
	}
	params := url.Values{}
	params.Add("_pragma", "journal_mode(WAL)")
	params.Add("_pragma", "synchronous(FULL)")
	params.Add("_pragma", "busy_timeout(5000)")
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开 UI 认证数据库 %s 失败：%w", path, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("连接 UI 认证数据库 %s 失败：%w", path, err)
	}
	if err := initAuthSchema(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("初始化 UI 认证数据库表结构失败：%w", err)
	}
	_ = hardenCompanions(path, rootless)
	return &AuthStore{db: db, path: path, rootless: rootless}, nil
}

func ensurePrivateFile(path string, rootless bool) error {
	info, err := os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s 不是普通文件", path)
		}
		if err := os.Chmod(path, 0o600); err != nil {
			return fmt.Errorf("修改 %s 权限失败：%w", path, err)
		}
		if !rootless && os.Geteuid() == 0 {
			if err := os.Chown(path, 0, 0); err != nil {
				return fmt.Errorf("修改 %s 属主失败：%w", path, err)
			}
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if !rootless && os.Geteuid() == 0 {
		if err := f.Chown(0, 0); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

func hardenCompanions(path string, rootless bool) error {
	for _, p := range []string{path, path + "-wal", path + "-shm"} {
		info, err := os.Lstat(p)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		_ = os.Chmod(p, 0o600)
		if !rootless && os.Geteuid() == 0 {
			_ = os.Chown(p, 0, 0)
		}
	}
	return nil
}

func initAuthSchema(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS ui_meta (
			key TEXT PRIMARY KEY,
			value BLOB NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS passkeys (
			key_id TEXT PRIMARY KEY,
			credential_id BLOB NOT NULL UNIQUE,
			name TEXT NOT NULL,
			credential_json TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			last_used_at INTEGER NOT NULL
		)`,
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range stmts {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	var existing []byte
	err = tx.QueryRow(`SELECT value FROM ui_meta WHERE key = 'user_handle'`).Scan(&existing)
	if errors.Is(err, sql.ErrNoRows) {
		handle := make([]byte, 32)
		if _, err := rand.Read(handle); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO ui_meta (key, value) VALUES ('user_handle', ?)`, handle); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *AuthStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	err := s.db.Close()
	_ = hardenCompanions(s.path, s.rootless)
	return err
}

func (s *AuthStore) UserHandle() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("UI 认证数据库已关闭")
	}
	var handle []byte
	if err := s.db.QueryRow(`SELECT value FROM ui_meta WHERE key = 'user_handle'`).Scan(&handle); err != nil {
		return nil, err
	}
	return handle, nil
}

func (s *AuthStore) ListPasskeys() ([]PasskeyRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("UI 认证数据库已关闭")
	}
	rows, err := s.db.Query(`SELECT key_id, name, created_at, last_used_at FROM passkeys ORDER BY created_at DESC, key_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PasskeyRecord{}
	for rows.Next() {
		var r PasskeyRecord
		if err := rows.Scan(&r.KeyID, &r.Name, &r.CreatedAt, &r.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *AuthStore) CountPasskeys() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errors.New("UI 认证数据库已关闭")
	}
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM passkeys`).Scan(&n)
	return n, err
}

func (s *AuthStore) LoadCredentials() ([]webauthn.Credential, map[string]PasskeyRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, errors.New("UI 认证数据库已关闭")
	}
	rows, err := s.db.Query(`SELECT key_id, name, credential_json, created_at, last_used_at FROM passkeys ORDER BY created_at ASC`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var creds []webauthn.Credential
	byCredID := make(map[string]PasskeyRecord)
	for rows.Next() {
		var rec PasskeyRecord
		var raw string
		if err := rows.Scan(&rec.KeyID, &rec.Name, &raw, &rec.CreatedAt, &rec.LastUsedAt); err != nil {
			return nil, nil, err
		}
		var c webauthn.Credential
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			return nil, nil, fmt.Errorf("解析 Passkey %s 失败：%w", rec.KeyID, err)
		}
		creds = append(creds, c)
		byCredID[base64.RawURLEncoding.EncodeToString(c.ID)] = rec
	}
	return creds, byCredID, rows.Err()
}

func newKeyID() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return "pk-" + hex.EncodeToString(b[:])
}

func (s *AuthStore) AddPasskey(name string, cred webauthn.Credential, now time.Time) (*PasskeyRecord, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		name = "未命名设备"
	}
	raw, err := json.Marshal(cred)
	if err != nil {
		return nil, err
	}
	ts := now.UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("UI 认证数据库已关闭")
	}
	for range 8 {
		keyID := newKeyID()
		_, err := s.db.Exec(
			`INSERT INTO passkeys (key_id, credential_id, name, credential_json, created_at, last_used_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			keyID, cred.ID, name, string(raw), ts, ts,
		)
		if err != nil {
			if strings.Contains(err.Error(), "passkeys.key_id") {
				continue
			}
			return nil, fmt.Errorf("保存 Passkey 失败：%w", err)
		}
		_ = hardenCompanions(s.path, s.rootless)
		return &PasskeyRecord{
			KeyID:      keyID,
			Name:       name,
			CreatedAt:  ts,
			LastUsedAt: ts,
		}, nil
	}
	return nil, errors.New("生成唯一 Passkey 标识失败")
}

func (s *AuthStore) UpdateCredential(keyID string, cred webauthn.Credential, now time.Time) error {
	raw, err := json.Marshal(cred)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("UI 认证数据库已关闭")
	}
	res, err := s.db.Exec(
		`UPDATE passkeys SET credential_json = ?, last_used_at = ? WHERE key_id = ?`,
		string(raw), now.UnixMilli(), keyID,
	)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("Passkey %s 不存在", keyID)
	}
	return nil
}

func (s *AuthStore) RevokePasskey(keyID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "", errors.New("UI 认证数据库已关闭")
	}
	var name string
	err := s.db.QueryRow(`SELECT name FROM passkeys WHERE key_id = ?`, keyID).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("Passkey %s 不存在", keyID)
	}
	if err != nil {
		return "", err
	}
	if _, err := s.db.Exec(`DELETE FROM passkeys WHERE key_id = ?`, keyID); err != nil {
		return "", err
	}
	return name, nil
}
