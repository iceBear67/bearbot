package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"slices"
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
  id INTEGER PRIMARY KEY,
  credential TEXT NOT NULL,
  host TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT`
	createAuditIndexSQL = `CREATE INDEX audit_hosts_last_seen_at ON audit_hosts(last_seen_at)`
)

var (
	auditPragmas        = []string{"journal_mode(WAL)", "synchronous(NORMAL)", fmt.Sprintf("busy_timeout(%d)", sqliteBusyTimeout)}
	auditInitSQLs       = []string{createAuditHostsSQL, createAuditIndexSQL}
	auditExpectedSchema = map[string][]expectedColumn{
		"audit_hosts": {
			{name: "id", typ: "INTEGER", notNull: false, pk: 1},
			{name: "credential", typ: "TEXT", notNull: true},
			{name: "host", typ: "TEXT", notNull: true},
			{name: "last_seen_at", typ: "INTEGER", notNull: true},
		},
	}
)

type AuditOptions struct {
	SkipOwnerCheck bool
}

type AuditStore struct {
	sqliteHandle
}

func OpenAuditStore(path string, opts AuditOptions) (*AuditStore, error) {
	var s *AuditStore
	db, err := openValidatedSQLite(path, "主机审计数据库", auditPragmas, opts.SkipOwnerCheck, "审计数据库初始化", auditInitSQLs, func(db *sql.DB) error {
		var mode string
		if err := db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil {
			return fmt.Errorf("读取 journal_mode 失败：%w", err)
		}
		if !strings.EqualFold(mode, "wal") {
			return fmt.Errorf("主机审计数据库未启用 WAL 模式，当前为 %q", mode)
		}
		if err := checkPragmaInt(db, "synchronous", 1); err != nil {
			return err
		}
		if err := checkPragmaInt(db, "busy_timeout", sqliteBusyTimeout); err != nil {
			return err
		}
		if err := migrateAuditSchema(db); err != nil {
			return err
		}
		if err := validateSQLiteSchema(db, "主机审计数据库", auditExpectedSchema, []string{"audit_hosts_last_seen_at"}); err != nil {
			return err
		}
		if err := sqliteCheckIndex(db, "audit_hosts", "audit_hosts_last_seen_at", false, []string{"last_seen_at"}, "缺少索引 audit_hosts_last_seen_at"); err != nil {
			return err
		}
		s = &AuditStore{sqliteHandle: sqliteHandle{db: db, path: path, skipOwnerCheck: opts.SkipOwnerCheck}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.db = db
	return s, nil
}

func migrateAuditSchema(db *sql.DB) error {
	cols, err := scanRows(db, "PRAGMA table_info("+quoteSQLiteIdent("audit_hosts")+")", func(r *sql.Rows) (string, bool, error) {
		var cid, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		err := r.Scan(&cid, &name, &typ, &notNull, &dflt, &pk)
		return name, true, err
	})
	if err != nil {
		return fmt.Errorf("检查 audit_hosts 表结构失败：%w", err)
	}
	if len(cols) == 0 || slices.Contains(cols, "id") {
		return nil
	}
	if slices.Contains(cols, "credential") {
		return execTx(db, "主机审计数据库迁移",
			`ALTER TABLE audit_hosts RENAME TO audit_hosts_old`,
			createAuditHostsSQL,
			`INSERT INTO audit_hosts (credential, host, last_seen_at) SELECT credential, host, last_seen_at FROM audit_hosts_old ORDER BY last_seen_at ASC, credential ASC, host ASC`,
			`DROP TABLE audit_hosts_old`,
			createAuditIndexSQL,
		)
	}
	return execTx(db, "主机审计数据库迁移",
		`DROP TABLE audit_hosts`,
		createAuditHostsSQL,
		createAuditIndexSQL,
	)
}

func (s *AuditStore) Close() error { return s.sqliteHandle.close("主机审计数据库") }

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

func (s *AuditStore) execTx(label string, fn func(*sql.Tx) error) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始%s事务失败：%w", label, err)
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交%s事务失败：%w", label, err)
	}
	return nil
}

type AuditEvent struct {
	Credential string `json:"credential"`
	Host       string `json:"host"`
}

func normalizeAuditEvents(events []AuditEvent) ([]AuditEvent, error) {
	if len(events) == 0 {
		return []AuditEvent{}, nil
	}
	seen := make(map[AuditEvent]struct{}, len(events))
	out := make([]AuditEvent, 0, len(events))
	for _, ev := range events {
		if !validNonControl(ev.Credential) {
			return nil, fmt.Errorf("凭据名称 %q 不合法", ev.Credential)
		}
		host, err := NormalizeHost(ev.Host)
		if err != nil {
			return nil, err
		}
		norm := AuditEvent{Credential: ev.Credential, Host: host}
		if _, ok := seen[norm]; !ok {
			seen[norm] = struct{}{}
			out = append(out, norm)
		}
	}
	return out, nil
}

func (s *AuditStore) UpsertEvents(events []AuditEvent, now time.Time) (int64, error) {
	normalized, err := normalizeAuditEvents(events)
	if err != nil {
		return 0, err
	}
	var total int64
	err = s.withLocked("主机审计数据库", func() error {
		if err := s.execTx("审计写入", func(tx *sql.Tx) error {
			if len(normalized) > 0 {
				stmt, err := tx.Prepare(`INSERT INTO audit_hosts (credential, host, last_seen_at) VALUES (?, ?, ?)`)
				if err != nil {
					return fmt.Errorf("准备审计写入语句失败：%w", err)
				}
				ts := now.Unix()
				for _, ev := range normalized {
					if _, err := stmt.Exec(ev.Credential, ev.Host, ts); err != nil {
						stmt.Close()
						return fmt.Errorf("写入主机审计记录失败：%w", err)
					}
				}
				if err := stmt.Close(); err != nil {
					return fmt.Errorf("关闭审计写入语句失败：%w", err)
				}
			}
			if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
				return fmt.Errorf("统计主机审计记录失败：%w", err)
			}
			return nil
		}); err != nil {
			return err
		}
		return hardenSQLiteFiles(s.path, s.skipOwnerCheck)
	})
	return total, err
}

type HostEntry struct {
	Credential string `json:"credential"`
	Host       string `json:"host"`
	LastSeenAt int64  `json:"lastSeenAt"`
}

func (s *AuditStore) HostEntries() ([]HostEntry, error) {
	var entries []HostEntry
	err := s.withLocked("主机审计数据库", func() error {
		var err error
		entries, err = scanRows(s.db, `SELECT credential, host, last_seen_at FROM audit_hosts ORDER BY last_seen_at DESC, id DESC`, func(r *sql.Rows) (HostEntry, bool, error) {
			var e HostEntry
			err := r.Scan(&e.Credential, &e.Host, &e.LastSeenAt)
			return e, true, err
		})
		if err != nil {
			return fmt.Errorf("读取主机审计记录失败：%w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if entries == nil {
		return []HostEntry{}, nil
	}
	return entries, nil
}

func (s *AuditStore) Hosts() ([]string, error) {
	var hosts []string
	err := s.withLocked("主机审计数据库", func() error {
		var err error
		hosts, err = scanRows(s.db, `SELECT DISTINCT host FROM audit_hosts ORDER BY host ASC`, func(r *sql.Rows) (string, bool, error) {
			var host string
			err := r.Scan(&host)
			return host, true, err
		})
		if err != nil {
			return fmt.Errorf("读取主机审计记录失败：%w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if hosts == nil {
		return []string{}, nil
	}
	return hosts, nil
}

func (s *AuditStore) Count() (int64, error) {
	var total int64
	err := s.withLocked("主机审计数据库", func() error {
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
			return fmt.Errorf("统计主机审计记录失败：%w", err)
		}
		return nil
	})
	return total, err
}

type auditTruncateError struct{ err error }

func (e *auditTruncateError) Error() string { return e.err.Error() }
func (e *auditTruncateError) Unwrap() error { return e.err }

func (s *AuditStore) runMaintenance(label string, vacuum, wrapTruncate bool, fn func(*sql.Tx) error) error {
	return s.withLocked("主机审计数据库", func() error {
		if err := s.execTx(label, fn); err != nil {
			return err
		}
		if vacuum {
			if _, err := s.db.Exec(`VACUUM`); err != nil {
				return fmt.Errorf("整理主机审计数据库失败：%w", err)
			}
		}
		err := s.checkpointTruncate()
		if err == nil {
			err = hardenSQLiteFiles(s.path, s.skipOwnerCheck)
		}
		if err != nil && wrapTruncate {
			return &auditTruncateError{err: err}
		}
		return err
	})
}

func (s *AuditStore) ClearHosts() error {
	return s.runMaintenance("审计清空", false, true, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`DELETE FROM audit_hosts`); err != nil {
			return fmt.Errorf("清空主机审计记录失败：%w", err)
		}
		return nil
	})
}

func (s *AuditStore) RollingCleanup(now time.Time) error {
	cutoff := now.Add(-auditRetention).Unix()
	return s.runMaintenance("审计清理", false, false, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`DELETE FROM audit_hosts WHERE last_seen_at < ?`, cutoff); err != nil {
			return fmt.Errorf("删除过期主机审计记录失败：%w", err)
		}
		return trimOldestTx(tx)
	})
}

func trimOldestTx(tx *sql.Tx) error {
	var total int64
	if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&total); err != nil {
		return fmt.Errorf("统计主机审计记录失败：%w", err)
	}
	if total <= auditKeepRows {
		return nil
	}
	if _, err := tx.Exec(
		`DELETE FROM audit_hosts WHERE id IN (
			SELECT id FROM audit_hosts ORDER BY last_seen_at ASC, id ASC LIMIT ?
		)`, total-auditKeepRows); err != nil {
		return fmt.Errorf("删除最旧主机审计记录失败：%w", err)
	}
	return nil
}

func (s *AuditStore) ForceCleanup() error {
	return s.runMaintenance("强制清理", true, false, trimOldestTx)
}

var (
	ErrAuditPaused = errors.New("主机审计写入已暂停")
	ErrAuditClosed = errors.New("主机审计已关闭")
)

type AuditLogOptions struct {
	SkipOwnerCheck  bool
	Now             func() time.Time
	CleanupInterval time.Duration
	RetryInitial    time.Duration
	RetryMax        time.Duration
	Log             *slog.Logger
}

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

type auditRequest struct {
	clear  bool
	events []AuditEvent
	reply  chan error
}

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
	opts.RetryMax = max(opts.RetryMax, opts.RetryInitial)
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: opts.SkipOwnerCheck})
	if err != nil {
		return nil, err
	}
	count, err := store.Count()
	if err != nil {
		store.Close()
		return nil, err
	}
	log := &AuditLog{store: store, opts: opts, reqCh: make(chan auditRequest), done: make(chan struct{})}
	pending := cleanupNone
	if count > auditForceRows {
		if err := store.ForceCleanup(); err != nil {
			pending = cleanupForce
			log.setCleanupState(err, true)
		}
	}
	if pending == cleanupNone {
		if err := store.RollingCleanup(opts.Now()); err != nil {
			pending = cleanupRolling
			log.setCleanupState(err, true)
		} else {
			log.accepting.Store(true)
		}
	}
	log.wg.Add(1)
	go log.loop(pending, opts.RetryInitial)
	return log, nil
}

func (a *AuditLog) setCleanupState(err error, retryScheduled bool) {
	a.statusMu.Lock()
	a.lastErr, a.retryScheduled = err, retryScheduled
	a.statusMu.Unlock()
}

func (a *AuditLog) Accepting() bool { return a.accepting.Load() }

func (a *AuditLog) Status() AuditStatus {
	a.statusMu.Lock()
	defer a.statusMu.Unlock()
	st := AuditStatus{Accepting: a.accepting.Load(), RetryScheduled: a.retryScheduled}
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
	stopRetry := func() {
		if retryTimer != nil {
			retryTimer.Stop()
			retryTimer = nil
		}
		retryC = nil
	}
	defer stopRetry()
	scheduleRetry := func(err error) {
		if retryTimer == nil {
			retryTimer = time.NewTimer(backoff)
		} else {
			retryTimer.Reset(backoff)
		}
		retryC = retryTimer.C
		a.setCleanupState(err, true)
	}
	resume := func() {
		pending, backoff = cleanupNone, a.opts.RetryInitial
		stopRetry()
		a.setCleanupState(nil, false)
		a.accepting.Store(true)
	}
	runCleanup := func(kind cleanupKind, resetBackoff bool) {
		var err error
		if kind == cleanupForce {
			err = a.store.ForceCleanup()
		} else {
			err = a.store.RollingCleanup(a.opts.Now())
		}
		if err != nil {
			pending = kind
			a.accepting.Store(false)
			if resetBackoff {
				backoff = a.opts.RetryInitial
			} else {
				backoff = min(backoff*2, a.opts.RetryMax)
			}
			scheduleRetry(err)
			return
		}
		resume()
	}
	if pending != cleanupNone {
		a.statusMu.Lock()
		initErr := a.lastErr
		a.statusMu.Unlock()
		scheduleRetry(initErr)
	}

	for {
		select {
		case <-a.done:
			return
		case req := <-a.reqCh:
			if req.clear {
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
					resume()
				}
				req.reply <- err
				continue
			}
			if !a.accepting.Load() {
				req.reply <- ErrAuditPaused
				continue
			}
			total, err := a.store.UpsertEvents(req.events, a.opts.Now())
			if err != nil || total <= auditForceRows {
				req.reply <- err
				continue
			}
			a.accepting.Store(false)
			req.reply <- nil
			runCleanup(cleanupForce, true)
		case <-ticker.C:
			if pending == cleanupNone && a.accepting.Load() {
				runCleanup(cleanupRolling, true)
			}
		case <-retryC:
			retryC = nil
			if pending == cleanupNone {
				a.statusMu.Lock()
				a.retryScheduled = false
				a.statusMu.Unlock()
				continue
			}
			runCleanup(pending, false)
		}
	}
}

func (a *AuditLog) submit(req auditRequest) error {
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

func (a *AuditLog) Report(events []AuditEvent) error {
	select {
	case <-a.done:
		return ErrAuditClosed
	default:
	}
	if !a.accepting.Load() {
		return ErrAuditPaused
	}
	if len(events) == 0 {
		return nil
	}
	return a.submit(auditRequest{events: append([]AuditEvent(nil), events...), reply: make(chan error, 1)})
}

func (a *AuditLog) Hosts() ([]string, error)          { return a.store.Hosts() }
func (a *AuditLog) HostEntries() ([]HostEntry, error) { return a.store.HostEntries() }

func (a *AuditLog) ClearHosts() error {
	return a.submit(auditRequest{clear: true, reply: make(chan error, 1)})
}

func (a *AuditLog) Close() error {
	a.closeOnce.Do(func() {
		close(a.done)
		a.wg.Wait()
		a.accepting.Store(false)
		a.closeErr = a.store.Close()
	})
	return a.closeErr
}
