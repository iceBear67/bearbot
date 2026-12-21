package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

const (
	auditKeepRows       = 50000
	auditForceRows      = 100000
	auditRetention      = 24 * time.Hour
	createAuditHostsSQL = `CREATE TABLE audit_hosts (
  host TEXT PRIMARY KEY,
  last_seen_at INTEGER NOT NULL
) STRICT`
	createAuditIndexSQL = `CREATE INDEX audit_hosts_last_seen_at ON audit_hosts(last_seen_at)`
)

var auditPragmas = []string{
	"journal_mode(WAL)",
	"synchronous(NORMAL)",
	fmt.Sprintf("busy_timeout(%d)", sqliteBusyTimeout),
}

// AuditOptions controls file ownership validation for the host audit database.
// By default files must be owned by root:root; SkipOwnerCheck keeps the 0600
// permission check while skipping the owner check.
type AuditOptions struct {
	SkipOwnerCheck bool
}

// AuditStore persists the hostnames observed by the vault process
// (VAULT_DESIGN 6.6). Writes, cleanup and maintenance are serialized by callers
// or by AuditLog.
type AuditStore struct {
	mu             sync.Mutex
	db             *sql.DB
	path           string
	skipOwnerCheck bool
	closed         bool
}

// OpenAuditStore opens or initializes the audit database in WAL mode, verifies
// file permissions and table structure, and enforces 0600 file modes.
func OpenAuditStore(path string, opts AuditOptions) (*AuditStore, error) {
	if path == "" {
		return nil, errors.New("主机审计数据库路径为空")
	}
	created, err := prepareSQLiteFiles(path, opts.SkipOwnerCheck)
	if err != nil {
		return nil, err
	}
	db, err := openSQLiteDB(path, auditPragmas, opts.SkipOwnerCheck)
	if err != nil {
		return nil, err
	}
	s := &AuditStore{db: db, path: path, skipOwnerCheck: opts.SkipOwnerCheck}
	fail := func(err error) (*AuditStore, error) {
		db.Close()
		return nil, err
	}
	var mode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil {
		return fail(fmt.Errorf("读取 journal_mode 失败：%w", err))
	}
	if !strings.EqualFold(mode, "wal") {
		return fail(fmt.Errorf("主机审计数据库未启用 WAL 模式，当前为 %q", mode))
	}
	if err := checkPragmaInt(db, "synchronous", 1); err != nil {
		return fail(err)
	}
	if err := checkPragmaInt(db, "busy_timeout", sqliteBusyTimeout); err != nil {
		return fail(err)
	}
	if created {
		if err := s.initializeSchema(); err != nil {
			return fail(err)
		}
	}
	if err := hardenSQLiteFiles(path, opts.SkipOwnerCheck); err != nil {
		return fail(err)
	}
	if err := s.validateSchema(); err != nil {
		return fail(err)
	}
	if err := hardenSQLiteFiles(path, opts.SkipOwnerCheck); err != nil {
		return fail(err)
	}
	return s, nil
}

func (s *AuditStore) initializeSchema() error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始审计数据库初始化事务失败：%w", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(createAuditHostsSQL); err != nil {
		return fmt.Errorf("创建 audit_hosts 表失败：%w", err)
	}
	if _, err := tx.Exec(createAuditIndexSQL); err != nil {
		return fmt.Errorf("创建 audit_hosts 索引失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交审计数据库初始化事务失败：%w", err)
	}
	return nil
}

func (s *AuditStore) validateSchema() error {
	tables, err := sqliteMainTables(s.db)
	if err != nil {
		return fmt.Errorf("读取审计数据库表结构失败：%w", err)
	}
	if len(tables) != 1 {
		return errors.New("主机审计数据库包含非预期的表")
	}
	strict, ok := tables["audit_hosts"]
	if !ok {
		return errors.New("主机审计数据库缺少表 audit_hosts")
	}
	if !strict {
		return errors.New("表 audit_hosts 不是 STRICT 表")
	}
	if err := sqliteCheckNoViewsOrTriggers(s.db); err != nil {
		return fmt.Errorf("主机审计数据库结构不合法：%w", err)
	}
	indexes, err := sqliteExplicitIndexes(s.db)
	if err != nil {
		return fmt.Errorf("读取审计数据库索引失败：%w", err)
	}
	if len(indexes) != 1 || indexes[0] != "audit_hosts_last_seen_at" {
		return errors.New("主机审计数据库的索引与预期不符")
	}
	cols, err := sqliteTableInfo(s.db, "audit_hosts")
	if err != nil {
		return fmt.Errorf("读取 audit_hosts 列失败：%w", err)
	}
	if err := checkColumns(cols, []expectedColumn{
		{name: "host", typ: "TEXT", notNull: true, pk: 1},
		{name: "last_seen_at", typ: "INTEGER", notNull: true},
	}); err != nil {
		return fmt.Errorf("表 audit_hosts 的结构不合法：%w", err)
	}
	idxList, err := sqliteIndexList(s.db, "audit_hosts")
	if err != nil {
		return fmt.Errorf("读取 audit_hosts 索引失败：%w", err)
	}
	found := false
	for _, idx := range idxList {
		if idx.name != "audit_hosts_last_seen_at" {
			continue
		}
		if idx.unique || idx.partial {
			return errors.New("索引 audit_hosts_last_seen_at 不应是唯一或部分索引")
		}
		cols, err := sqliteIndexColumns(s.db, idx.name)
		if err != nil {
			return fmt.Errorf("读取索引列失败：%w", err)
		}
		if len(cols) != 1 || cols[0] != "last_seen_at" {
			return errors.New("索引 audit_hosts_last_seen_at 的列与预期不符")
		}
		found = true
		break
	}
	if !found {
		return errors.New("缺少索引 audit_hosts_last_seen_at")
	}
	return nil
}

// Close closes the audit database.
func (s *AuditStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if err := s.db.Close(); err != nil {
		return fmt.Errorf("关闭主机审计数据库失败：%w", err)
	}
	if err := hardenSQLiteFiles(s.path, s.skipOwnerCheck); err != nil {
		return err
	}
	return nil
}

func (s *AuditStore) checkpointTruncate() error {
	var busy, logFrames, checkpointed int64
	if err := s.db.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logFrames, &checkpointed); err != nil {
		return fmt.Errorf("截断 WAL 失败：%w", err)
	}
	if busy != 0 {
		return errors.New("截断 WAL 时数据库正忙")
	}
	return nil
}

// UpsertHosts writes a batch of normalized host names in one transaction and
// returns the total number of rows in audit_hosts.
func (s *AuditStore) UpsertHosts(hosts []string, now time.Time) (int64, error) {
	normalized := make([]string, 0, len(hosts))
	seen := make(map[string]struct{}, len(hosts))
	for _, host := range hosts {
		h, err := NormalizeHost(host)
		if err != nil {
			return 0, err
		}
		if _, ok := seen[h]; ok {
			continue
		}
		seen[h] = struct{}{}
		normalized = append(normalized, h)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errors.New("主机审计数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("开始审计写入事务失败：%w", err)
	}
	defer tx.Rollback()
	if len(normalized) > 0 {
		stmt, err := tx.Prepare(`INSERT INTO audit_hosts (host, last_seen_at) VALUES (?, ?)
			ON CONFLICT(host) DO UPDATE SET last_seen_at = excluded.last_seen_at`)
		if err != nil {
			return 0, fmt.Errorf("准备审计写入语句失败：%w", err)
		}
		ts := now.Unix()
		for _, host := range normalized {
			if _, err := stmt.Exec(host, ts); err != nil {
				stmt.Close()
				return 0, fmt.Errorf("写入主机审计记录失败：%w", err)
			}
		}
		if err := stmt.Close(); err != nil {
			return 0, fmt.Errorf("关闭审计写入语句失败：%w", err)
		}
	}
	var total int64
	if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
		return 0, fmt.Errorf("统计主机审计记录失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("提交审计写入事务失败：%w", err)
	}
	if err := hardenSQLiteFiles(s.path, s.skipOwnerCheck); err != nil {
		return total, err
	}
	return total, nil
}

// Hosts returns all audited host names sorted ascending, without timestamps.
func (s *AuditStore) Hosts() ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("主机审计数据库已关闭")
	}
	rows, err := s.db.Query(`SELECT host FROM audit_hosts ORDER BY host ASC`)
	if err != nil {
		return nil, fmt.Errorf("读取主机审计记录失败：%w", err)
	}
	defer rows.Close()
	hosts := []string{}
	for rows.Next() {
		var host string
		if err := rows.Scan(&host); err != nil {
			return nil, fmt.Errorf("读取主机审计记录失败：%w", err)
		}
		hosts = append(hosts, host)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("读取主机审计记录失败：%w", err)
	}
	return hosts, nil
}

// Count returns the number of rows in audit_hosts.
func (s *AuditStore) Count() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errors.New("主机审计数据库已关闭")
	}
	var total int64
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
		return 0, fmt.Errorf("统计主机审计记录失败：%w", err)
	}
	return total, nil
}

type auditTruncateError struct {
	err error
}

func (e *auditTruncateError) Error() string { return e.err.Error() }
func (e *auditTruncateError) Unwrap() error { return e.err }

// ClearHosts deletes every audit record in one transaction and truncates the WAL.
func (s *AuditStore) ClearHosts() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("主机审计数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始审计清空事务失败：%w", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM audit_hosts`); err != nil {
		return fmt.Errorf("清空主机审计记录失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交审计清空事务失败：%w", err)
	}
	if err := s.checkpointTruncate(); err != nil {
		return &auditTruncateError{err: err}
	}
	if err := hardenSQLiteFiles(s.path, s.skipOwnerCheck); err != nil {
		return &auditTruncateError{err: err}
	}
	return nil
}

// RollingCleanup deletes records older than 24 hours, then trims the remaining
// rows by last_seen_at down to auditKeepRows, and truncates the WAL
// (VAULT_DESIGN 6.6).
func (s *AuditStore) RollingCleanup(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("主机审计数据库已关闭")
	}
	cutoff := now.Add(-auditRetention).Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始审计清理事务失败：%w", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM audit_hosts WHERE last_seen_at < ?`, cutoff); err != nil {
		return fmt.Errorf("删除过期主机审计记录失败：%w", err)
	}
	if err := trimOldestTx(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交审计清理事务失败：%w", err)
	}
	if err := s.checkpointTruncate(); err != nil {
		return err
	}
	return hardenSQLiteFiles(s.path, s.skipOwnerCheck)
}

func trimOldestTx(tx *sql.Tx) error {
	var total int64
	if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
		return fmt.Errorf("统计主机审计记录失败：%w", err)
	}
	if total <= auditKeepRows {
		return nil
	}
	excess := total - auditKeepRows
	if _, err := tx.Exec(
		`DELETE FROM audit_hosts WHERE rowid IN (
			SELECT rowid FROM audit_hosts ORDER BY last_seen_at ASC, rowid ASC LIMIT ?
		)`, excess); err != nil {
		return fmt.Errorf("删除最旧主机审计记录失败：%w", err)
	}
	return nil
}

// ForceCleanup trims audit_hosts to the newest auditKeepRows rows in one
// transaction, commits, runs VACUUM, truncates the WAL and enforces 0600 file
// modes (VAULT_DESIGN 6.6).
func (s *AuditStore) ForceCleanup() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("主机审计数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始强制清理事务失败：%w", err)
	}
	defer tx.Rollback()
	if err := trimOldestTx(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交强制清理事务失败：%w", err)
	}
	if _, err := s.db.Exec(`VACUUM`); err != nil {
		return fmt.Errorf("整理主机审计数据库失败：%w", err)
	}
	if err := s.checkpointTruncate(); err != nil {
		return err
	}
	return hardenSQLiteFiles(s.path, s.skipOwnerCheck)
}

var (
	// ErrAuditPaused is returned when host audit writes are paused for a failed
	// cleanup or while a forced cleanup is pending.
	ErrAuditPaused = errors.New("主机审计写入已暂停")
	// ErrAuditClosed is returned after the audit log was closed.
	ErrAuditClosed = errors.New("主机审计已关闭")
)

// AuditLogOptions configures the serialized host audit writer. By default the
// audit database files must be owned by root:root; SkipOwnerCheck keeps the
// 0600 permission check while skipping the owner check.
type AuditLogOptions struct {
	SkipOwnerCheck  bool
	Now             func() time.Time
	CleanupInterval time.Duration
	RetryInitial    time.Duration
	RetryMax        time.Duration
	Log             *slog.Logger
}

// AuditStatus reports the writer's accepting state and cleanup failure.
type AuditStatus struct {
	Accepting        bool
	LastCleanupError string
	RetryScheduled   bool
}

type cleanupKind int

const (
	cleanupNone cleanupKind = iota
	cleanupRolling
	cleanupForce
)

type auditRequestKind int

const (
	auditRequestReport auditRequestKind = iota
	auditRequestClear
)

type auditRequest struct {
	kind  auditRequestKind
	hosts []string
	reply chan error
}

// AuditLog owns an AuditStore and serializes writes, periodic rolling cleanup,
// forced cleanup and retry through one goroutine (VAULT_DESIGN 6.6).
type AuditLog struct {
	store *AuditStore
	opts  AuditLogOptions

	accepting atomic.Bool
	reqCh     chan auditRequest
	done      chan struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
	closeErr  error

	statusMu       sync.Mutex
	lastErr        error
	retryScheduled bool
}

// OpenAuditLog opens the audit database and starts the writer goroutine. On
// startup it performs forced cleanup when more than 100,000 rows exist, then a
// rolling cleanup; a cleanup failure leaves writes paused and schedules retries.
func OpenAuditLog(path string, opts AuditLogOptions) (*AuditLog, error) {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.CleanupInterval <= 0 {
		opts.CleanupInterval = 5 * time.Minute
	}
	if opts.RetryInitial <= 0 {
		opts.RetryInitial = time.Second
	}
	if opts.RetryMax <= 0 {
		opts.RetryMax = time.Minute
	}
	if opts.RetryMax < opts.RetryInitial {
		opts.RetryMax = opts.RetryInitial
	}
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: opts.SkipOwnerCheck})
	if err != nil {
		return nil, err
	}
	log := &AuditLog{
		store: store,
		opts:  opts,
		reqCh: make(chan auditRequest),
		done:  make(chan struct{}),
	}
	count, err := store.Count()
	if err != nil {
		store.Close()
		return nil, err
	}
	pending := cleanupNone
	if count > auditForceRows {
		if err := store.ForceCleanup(); err != nil {
			pending = cleanupForce
			log.recordCleanupFailure(err, true)
		}
	}
	if pending == cleanupNone {
		if err := store.RollingCleanup(opts.Now()); err != nil {
			pending = cleanupRolling
			log.recordCleanupFailure(err, true)
		}
	}
	if pending == cleanupNone {
		log.accepting.Store(true)
		log.clearCleanupFailure()
	}
	log.wg.Add(1)
	go log.loop(pending, opts.RetryInitial)
	return log, nil
}

func (a *AuditLog) recordCleanupFailure(err error, retryScheduled bool) {
	a.statusMu.Lock()
	a.lastErr = err
	a.retryScheduled = retryScheduled
	a.statusMu.Unlock()
}

func (a *AuditLog) clearCleanupFailure() {
	a.statusMu.Lock()
	a.lastErr = nil
	a.retryScheduled = false
	a.statusMu.Unlock()
}

func (a *AuditLog) setRetryScheduled(scheduled bool) {
	a.statusMu.Lock()
	a.retryScheduled = scheduled
	a.statusMu.Unlock()
}

// Accepting reports whether new audit reports are currently accepted.
func (a *AuditLog) Accepting() bool { return a.accepting.Load() }

// Status returns the accepting state, the last cleanup error and whether a
// cleanup retry is scheduled.
func (a *AuditLog) Status() AuditStatus {
	a.statusMu.Lock()
	defer a.statusMu.Unlock()
	st := AuditStatus{
		Accepting:      a.accepting.Load(),
		RetryScheduled: a.retryScheduled,
	}
	if a.lastErr != nil {
		st.LastCleanupError = a.lastErr.Error()
	}
	return st
}

func (a *AuditLog) loop(pending cleanupKind, backoff time.Duration) {
	defer a.wg.Done()
	ticker := time.NewTicker(a.opts.CleanupInterval)
	defer ticker.Stop()
	var retryTimer *time.Timer
	var retryC <-chan time.Time
	scheduleRetry := func() {
		if retryTimer == nil {
			retryTimer = time.NewTimer(backoff)
		} else {
			if !retryTimer.Stop() {
				select {
				case <-retryTimer.C:
				default:
				}
			}
			retryTimer.Reset(backoff)
		}
		retryC = retryTimer.C
		a.setRetryScheduled(true)
	}
	runCleanup := func(kind cleanupKind) {
		var err error
		switch kind {
		case cleanupRolling:
			err = a.store.RollingCleanup(a.opts.Now())
		case cleanupForce:
			err = a.store.ForceCleanup()
		default:
			return
		}
		if err != nil {
			a.recordCleanupFailure(err, false)
			a.accepting.Store(false)
			backoff *= 2
			if backoff > a.opts.RetryMax {
				backoff = a.opts.RetryMax
			}
			scheduleRetry()
			return
		}
		pending = cleanupNone
		backoff = a.opts.RetryInitial
		if retryTimer != nil {
			if !retryTimer.Stop() {
				select {
				case <-retryTimer.C:
				default:
				}
			}
			retryTimer = nil
			retryC = nil
		}
		a.clearCleanupFailure()
		a.accepting.Store(true)
	}
	if pending != cleanupNone {
		scheduleRetry()
	}
	for {
		select {
		case <-a.done:
			if retryTimer != nil {
				retryTimer.Stop()
			}
			return
		case req := <-a.reqCh:
			switch req.kind {
			case auditRequestReport:
				if !a.accepting.Load() {
					req.reply <- ErrAuditPaused
					continue
				}
				total, err := a.store.UpsertHosts(req.hosts, a.opts.Now())
				if err != nil {
					req.reply <- err
					continue
				}
				if total <= auditForceRows {
					req.reply <- nil
					continue
				}
				a.accepting.Store(false)
				req.reply <- nil
				if err := a.store.ForceCleanup(); err != nil {
					pending = cleanupForce
					backoff = a.opts.RetryInitial
					a.recordCleanupFailure(err, false)
					scheduleRetry()
				} else {
					pending = cleanupNone
					a.clearCleanupFailure()
					a.accepting.Store(true)
				}
			case auditRequestClear:
				err := a.store.ClearHosts()
				var truncErr *auditTruncateError
				if errors.As(err, &truncErr) {
					log := a.opts.Log
					if log == nil {
						log = slog.Default()
					}
					log.Warn("audit WAL truncate after clear failed", "err", truncErr.err)
					err = nil
				}
				if err == nil {
					pending = cleanupNone
					backoff = a.opts.RetryInitial
					if retryTimer != nil {
						if !retryTimer.Stop() {
							select {
							case <-retryTimer.C:
							default:
							}
						}
						retryTimer = nil
						retryC = nil
					}
					a.clearCleanupFailure()
					a.accepting.Store(true)
				}
				req.reply <- err
			}
		case <-ticker.C:
			if pending != cleanupNone || !a.accepting.Load() {
				continue
			}
			if err := a.store.RollingCleanup(a.opts.Now()); err != nil {
				pending = cleanupRolling
				backoff = a.opts.RetryInitial
				a.recordCleanupFailure(err, false)
				a.accepting.Store(false)
				scheduleRetry()
			} else {
				a.clearCleanupFailure()
			}
		case <-retryC:
			retryC = nil
			kind := pending
			if kind == cleanupNone {
				a.setRetryScheduled(false)
				continue
			}
			runCleanup(kind)
		}
	}
}

// Report submits a batch of host names. It returns ErrAuditPaused while writes
// are paused by a forced cleanup or a failed cleanup retry, and ErrAuditClosed
// after Close. The batch that pushes the table past 100,000 rows is committed
// and then writes pause for forced cleanup.
func (a *AuditLog) Report(hosts []string) error {
	select {
	case <-a.done:
		return ErrAuditClosed
	default:
	}
	if !a.accepting.Load() {
		return ErrAuditPaused
	}
	if len(hosts) == 0 {
		return nil
	}
	req := auditRequest{
		kind:  auditRequestReport,
		hosts: append([]string(nil), hosts...),
		reply: make(chan error, 1),
	}
	select {
	case a.reqCh <- req:
	case <-a.done:
		return ErrAuditClosed
	}
	select {
	case err := <-req.reply:
		return err
	case <-a.done:
		return ErrAuditClosed
	}
}

// Hosts returns sorted audited host names.
func (a *AuditLog) Hosts() ([]string, error) {
	return a.store.Hosts()
}

// ClearHosts deletes all audit records, truncates the WAL, clears a pending
// cleanup retry and resumes accepting reports when the database operation
// succeeds.
func (a *AuditLog) ClearHosts() error {
	req := auditRequest{
		kind:  auditRequestClear,
		reply: make(chan error, 1),
	}
	select {
	case <-a.done:
		return ErrAuditClosed
	default:
	}
	select {
	case a.reqCh <- req:
	case <-a.done:
		return ErrAuditClosed
	}
	select {
	case err := <-req.reply:
		return err
	case <-a.done:
		return ErrAuditClosed
	}
}

// Close stops the writer goroutine and closes the audit database.
func (a *AuditLog) Close() error {
	a.closeOnce.Do(func() {
		close(a.done)
		a.wg.Wait()
		a.accepting.Store(false)
		a.closeErr = a.store.Close()
	})
	return a.closeErr
}
