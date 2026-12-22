package vault

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

const defaultSyncTimeout = 5 * time.Second

type ManagerOptions struct {
	Now          func() time.Time
	SyncTimeout  time.Duration
	Sync         func(ctx context.Context, snapshot *Snapshot) error
	OnRemove     func(name string, version int64)
	OnClearHosts func(ctx context.Context) error
	Audit        *AuditLog
}

type ChangeResult struct {
	Version int64 `json:"version"`
	Synced  bool  `json:"synced"`
	SyncErr error `json:"-"`
}

func (r ChangeResult) SyncErrorText() string {
	if r.SyncErr == nil {
		return ""
	}
	return r.SyncErr.Error()
}

type Status struct {
	Version       int64       `json:"version"`
	VaultVersion  int64       `json:"vaultVersion"`
	Synced        bool        `json:"synced"`
	LastSyncError string      `json:"lastSyncError,omitempty"`
	Audit         AuditStatus `json:"audit"`
}

var ErrAuditNotConfigured = errors.New("主机审计未配置")

type Manager struct {
	store        *Store
	opts         ManagerOptions
	syncTimeout  time.Duration
	mu, stateMu  sync.Mutex
	callbackGate chan struct{}
	snap         atomic.Pointer[Snapshot]
	vaultVersion atomic.Int64
	lastSyncErr  error
}

func NewManager(store *Store, opts ManagerOptions) (*Manager, error) {
	if store == nil {
		return nil, errors.New("凭据存储为空")
	}
	if opts.SyncTimeout <= 0 {
		opts.SyncTimeout = defaultSyncTimeout
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	snap, err := store.LoadSnapshot()
	if err != nil {
		return nil, fmt.Errorf("加载凭据快照失败：%w", err)
	}
	m := &Manager{store: store, opts: opts, syncTimeout: opts.SyncTimeout, callbackGate: make(chan struct{}, 1)}
	m.snap.Store(snap)
	return m, nil
}

func (m *Manager) Snapshot() *Snapshot { return m.snap.Load() }
func (m *Manager) Version() int64      { return m.snap.Load().Version() }

func (m *Manager) Get(name string, reveal bool) (Credential, error) {
	cred, ok := m.snap.Load().Lookup(name)
	if !ok {
		return Credential{}, fmt.Errorf("凭据 %q 不存在", name)
	}
	if !reveal {
		cred.Secret = ""
	}
	return cred, nil
}

func (m *Manager) List() []Credential {
	creds := m.snap.Load().Credentials()
	for i := range creds {
		creds[i].Secret = ""
	}
	return creds
}

func (m *Manager) Add(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP bool) (ChangeResult, error) {
	return m.AddWithOptions(name, secret, hosts, pathPrefixes, placements, applyToHTTP, false)
}

func (m *Manager) AddWithOptions(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP, cleanResponse bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.AddWithOptions(name, secret, hosts, pathPrefixes, placements, applyToHTTP, cleanResponse, now)
	}, "")
}

func (m *Manager) Update(name string, hosts, pathPrefixes, placements []string, applyToHTTP bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.Update(name, hosts, pathPrefixes, placements, applyToHTTP, now)
	}, "")
}

func (m *Manager) UpdateFields(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP *bool) (ChangeResult, error) {
	return m.UpdateFieldsWithOptions(name, hosts, pathPrefixes, placements, applyToHTTP, nil)
}

func (m *Manager) UpdateFieldsWithOptions(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP, cleanResponse *bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.UpdateFieldsWithOptions(name, hosts, pathPrefixes, placements, applyToHTTP, cleanResponse, now)
	}, "")
}

func (m *Manager) Rotate(name, secret string) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) { return m.store.Rotate(name, secret, now) }, "")
}

func (m *Manager) Remove(name string) (ChangeResult, error) {
	return m.mutate(func(time.Time) (int64, error) { return m.store.Remove(name) }, name)
}

func (m *Manager) runGatedCallback(action string, fn func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(context.Background(), m.syncTimeout)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		m.callbackGate <- struct{}{}
		defer func() { <-m.callbackGate }()
		done <- fn(ctx)
	}()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("%s失败：%w", action, err)
		}
		return nil
	case <-ctx.Done():
		return fmt.Errorf("%s超时（%s）：%w", action, m.syncTimeout, ctx.Err())
	}
}

func (m *Manager) recordVaultVersion(version int64) bool {
	m.stateMu.Lock()
	defer m.stateMu.Unlock()
	if version > m.vaultVersion.Load() {
		m.vaultVersion.Store(version)
	}
	if version == m.Version() {
		m.lastSyncErr = nil
		return true
	}
	return false
}

func (m *Manager) mutate(change func(now time.Time) (int64, error), removedName string) (ChangeResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	version, err := change(m.opts.Now())
	if err != nil {
		return ChangeResult{}, err
	}
	snap, err := m.store.LoadSnapshot()
	if err != nil {
		return ChangeResult{}, fmt.Errorf("重新加载凭据快照失败：%w", err)
	}
	if snap.Version() != version {
		return ChangeResult{}, fmt.Errorf("凭据快照版本 %d 与提交版本 %d 不一致", snap.Version(), version)
	}
	m.snap.Store(snap)
	if removedName != "" && m.opts.OnRemove != nil {
		m.callbackGate <- struct{}{}
		func() {
			defer func() { <-m.callbackGate }()
			m.opts.OnRemove(removedName, version)
		}()
	}
	result := ChangeResult{Version: version}
	if m.opts.Sync == nil {
		return result, nil
	}
	if syncErr := m.runGatedCallback("同步凭据快照到 vault ", func(ctx context.Context) error {
		return m.opts.Sync(ctx, snap)
	}); syncErr != nil {
		result.SyncErr = syncErr
		m.stateMu.Lock()
		m.lastSyncErr = syncErr
		m.stateMu.Unlock()
		return result, nil
	}
	result.Synced = m.recordVaultVersion(version)
	return result, nil
}

func (m *Manager) NoteVaultSynced(version int64) error {
	if version < 0 {
		return errors.New("vault 版本不能为负")
	}
	if current := m.Version(); version > current {
		return fmt.Errorf("vault 版本 %d 超过 daemon 当前版本 %d", version, current)
	}
	m.recordVaultVersion(version)
	return nil
}

func (m *Manager) Status() Status {
	current, vaultVersion := m.Version(), m.vaultVersion.Load()
	m.stateMu.Lock()
	lastErr := m.lastSyncErr
	m.stateMu.Unlock()
	st := Status{Version: current, VaultVersion: vaultVersion, Synced: vaultVersion == current}
	if lastErr != nil {
		st.LastSyncError = lastErr.Error()
	}
	if m.opts.Audit != nil {
		st.Audit = m.opts.Audit.Status()
	}
	return st
}

func (m *Manager) Hosts() ([]string, error) {
	if m.opts.Audit == nil {
		return nil, ErrAuditNotConfigured
	}
	return m.opts.Audit.Hosts()
}

func (m *Manager) HostEntries() ([]HostEntry, error) {
	if m.opts.Audit == nil {
		return nil, ErrAuditNotConfigured
	}
	return m.opts.Audit.HostEntries()
}

func (m *Manager) ClearHosts() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.opts.Audit == nil {
		return ErrAuditNotConfigured
	}
	if m.opts.OnClearHosts != nil {
		if err := m.runGatedCallback("通知 vault 清空主机上报状态", m.opts.OnClearHosts); err != nil {
			return err
		}
	}
	return m.opts.Audit.ClearHosts()
}

func (m *Manager) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.callbackGate <- struct{}{}
	<-m.callbackGate
	var auditErr error
	if m.opts.Audit != nil {
		auditErr = m.opts.Audit.Close()
	}
	return errors.Join(m.store.Close(), auditErr)
}
