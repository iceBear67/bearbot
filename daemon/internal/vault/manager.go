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

// ManagerOptions configures the management service. Sync is invoked with the
// complete new snapshot after each committed change; its failure or timeout
// does not roll back the commit. OnRemove notifies the control layer to close
// idle upstream connections for the removed credential. Audit provides the host
// audit operations. Callbacks run while Manager serializes mutations and
// ClearHosts and are serialized across timeouts; they must not call Manager
// methods. Close waits for any active callback to return before closing the
// store and audit log.
type ManagerOptions struct {
	Now          func() time.Time
	SyncTimeout  time.Duration
	Sync         func(ctx context.Context, snapshot *Snapshot) error
	OnRemove     func(name string, version int64)
	OnClearHosts func(ctx context.Context) error
	Audit        *AuditLog
}

// ChangeResult reports a committed credential change and whether the vault
// process confirmed the new snapshot before the timeout.
type ChangeResult struct {
	Version int64 `json:"version"`
	Synced  bool  `json:"synced"`
	SyncErr error `json:"-"`
}

// SyncErrorText returns the synchronization error message, or an empty string
// when the vault confirmed the change.
func (r ChangeResult) SyncErrorText() string {
	if r.SyncErr == nil {
		return ""
	}
	return r.SyncErr.Error()
}

// Status is returned by vault status queries.
type Status struct {
	Version       int64       `json:"version"`
	VaultVersion  int64       `json:"vaultVersion"`
	Synced        bool        `json:"synced"`
	LastSyncError string      `json:"lastSyncError,omitempty"`
	Audit         AuditStatus `json:"audit"`
}

// ErrAuditNotConfigured is returned by Manager host audit methods when no
// AuditLog was supplied in ManagerOptions.
var ErrAuditNotConfigured = errors.New("主机审计未配置")

// Manager is the shared management service for the CLI and admin API
// (VAULT_DESIGN 5.2, 5.3). Reads use the current immutable snapshot and never
// query SQLite; mutations serialize, commit the database, replace the snapshot
// pointer and then notify the vault process.
type Manager struct {
	store       *Store
	opts        ManagerOptions
	syncTimeout time.Duration

	mu           sync.Mutex
	callbackGate chan struct{}
	snap         atomic.Pointer[Snapshot]
	vaultVersion atomic.Int64

	stateMu     sync.Mutex
	lastSyncErr error
}

// NewManager loads the current snapshot from store and returns a Manager.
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
	m := &Manager{
		store:        store,
		opts:         opts,
		syncTimeout:  opts.SyncTimeout,
		callbackGate: make(chan struct{}, 1),
	}
	m.snap.Store(snap)
	return m, nil
}

// Snapshot returns the current immutable compiled snapshot.
func (m *Manager) Snapshot() *Snapshot { return m.snap.Load() }

// Version returns the current committed snapshot version.
func (m *Manager) Version() int64 { return m.snap.Load().Version() }

// Get returns one credential. The real secret is included only when reveal is
// true.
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

// List returns all credentials sorted by name without real secrets.
func (m *Manager) List() []Credential {
	creds := m.snap.Load().Credentials()
	for i := range creds {
		creds[i].Secret = ""
	}
	return creds
}

// Add creates a credential, generates a placeholder token and commits it.
func (m *Manager) Add(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.Add(name, secret, hosts, pathPrefixes, placements, applyToHTTP, now)
	}, "")
}

// Update replaces the final host, path prefix, placement lists and apply_to_http
// flag of an existing credential.
func (m *Manager) Update(name string, hosts, pathPrefixes, placements []string, applyToHTTP bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.Update(name, hosts, pathPrefixes, placements, applyToHTTP, now)
	}, "")
}

// UpdateFields atomically merges non-nil fields into the current credential
// inside Manager's serialized critical section and a single SQLite transaction.
func (m *Manager) UpdateFields(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP *bool) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.UpdateFields(name, hosts, pathPrefixes, placements, applyToHTTP, now)
	}, "")
}

// Rotate replaces the real secret while keeping the placeholder token.
func (m *Manager) Rotate(name, secret string) (ChangeResult, error) {
	return m.mutate(func(now time.Time) (int64, error) {
		return m.store.Rotate(name, secret, now)
	}, "")
}

// Remove deletes a credential and its host suffixes.
func (m *Manager) Remove(name string) (ChangeResult, error) {
	return m.mutate(func(time.Time) (int64, error) {
		return m.store.Remove(name)
	}, name)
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
	syncErr := m.pushSnapshot(snap)
	if syncErr != nil {
		result.SyncErr = syncErr
		m.setLastSyncError(syncErr)
		return result, nil
	}
	if m.opts.Sync != nil {
		m.stateMu.Lock()
		if version > m.vaultVersion.Load() {
			m.vaultVersion.Store(version)
		}
		if version == m.Version() {
			m.lastSyncErr = nil
			result.Synced = true
		}
		m.stateMu.Unlock()
	}
	return result, nil
}

func (m *Manager) pushSnapshot(snap *Snapshot) error {
	if m.opts.Sync == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), m.syncTimeout)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		m.callbackGate <- struct{}{}
		defer func() { <-m.callbackGate }()
		done <- m.opts.Sync(ctx, snap)
	}()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("同步凭据快照到 vault 失败：%w", err)
		}
		return nil
	case <-ctx.Done():
		return fmt.Errorf("同步凭据快照到 vault 超时（%s）：%w", m.syncTimeout, ctx.Err())
	}
}

func (m *Manager) setLastSyncError(err error) {
	m.stateMu.Lock()
	m.lastSyncErr = err
	m.stateMu.Unlock()
}

func (m *Manager) clearLastSyncError() {
	m.stateMu.Lock()
	m.lastSyncErr = nil
	m.stateMu.Unlock()
}

// NoteVaultSynced records the snapshot version the vault process confirmed.
// The control layer calls it after a later push succeeds or when a restarted
// vault confirms the current snapshot.
func (m *Manager) NoteVaultSynced(version int64) error {
	if version < 0 {
		return errors.New("vault 版本不能为负")
	}
	current := m.Version()
	if version > current {
		return fmt.Errorf("vault 版本 %d 超过 daemon 当前版本 %d", version, current)
	}
	m.stateMu.Lock()
	if version > m.vaultVersion.Load() {
		m.vaultVersion.Store(version)
	}
	if version == m.Version() {
		m.lastSyncErr = nil
	}
	m.stateMu.Unlock()
	return nil
}

// Status returns the daemon version, the vault confirmed version and the last
// sync error.
func (m *Manager) Status() Status {
	current := m.Version()
	vaultVersion := m.vaultVersion.Load()
	m.stateMu.Lock()
	lastErr := m.lastSyncErr
	m.stateMu.Unlock()
	st := Status{
		Version:      current,
		VaultVersion: vaultVersion,
		Synced:       vaultVersion == current,
	}
	if lastErr != nil {
		st.LastSyncError = lastErr.Error()
	}
	if m.opts.Audit != nil {
		st.Audit = m.opts.Audit.Status()
	}
	return st
}

// Hosts returns the sorted audited host names.
func (m *Manager) Hosts() ([]string, error) {
	if m.opts.Audit == nil {
		return nil, ErrAuditNotConfigured
	}
	return m.opts.Audit.Hosts()
}

// ClearHosts notifies the vault process to clear its in-process report state
// and then clears the audit database.
func (m *Manager) ClearHosts() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.opts.Audit == nil {
		return ErrAuditNotConfigured
	}
	if m.opts.OnClearHosts != nil {
		ctx, cancel := context.WithTimeout(context.Background(), m.syncTimeout)
		defer cancel()
		done := make(chan error, 1)
		go func() {
			m.callbackGate <- struct{}{}
			defer func() { <-m.callbackGate }()
			done <- m.opts.OnClearHosts(ctx)
		}()
		select {
		case err := <-done:
			if err != nil {
				return fmt.Errorf("通知 vault 清空主机上报状态失败：%w", err)
			}
		case <-ctx.Done():
			return fmt.Errorf("通知 vault 清空主机上报状态超时（%s）：%w", m.syncTimeout, ctx.Err())
		}
	}
	return m.opts.Audit.ClearHosts()
}

// Close waits for any active callback to finish, then closes the credential
// store and the audit log when configured.
func (m *Manager) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.callbackGate <- struct{}{}
	<-m.callbackGate
	var errs []error
	if err := m.store.Close(); err != nil {
		errs = append(errs, err)
	}
	if m.opts.Audit != nil {
		if err := m.opts.Audit.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
