package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

const sqliteBusyTimeout = 5000

type sqliteHandle struct {
	mu             sync.Mutex
	db             *sql.DB
	path           string
	skipOwnerCheck bool
	closed         bool
}

func (h *sqliteHandle) close(label string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil
	}
	h.closed = true
	if err := h.db.Close(); err != nil {
		return fmt.Errorf("关闭%s失败：%w", label, err)
	}
	return hardenSQLiteFiles(h.path, h.skipOwnerCheck)
}

func (h *sqliteHandle) withLocked(label string, fn func() error) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return fmt.Errorf("%s已关闭", label)
	}
	return fn()
}

func checkRootOwner(info os.FileInfo, path string) error {
	if st, ok := info.Sys().(*syscall.Stat_t); !ok || st.Uid != 0 || st.Gid != 0 {
		return fmt.Errorf("%s 的属主不是 root:root", path)
	}
	return nil
}

func applySQLiteFilePerms(f *os.File, path string) error {
	if err := f.Chmod(0o600); err != nil {
		return fmt.Errorf("设置 %s 权限失败：%w", path, err)
	}
	if os.Geteuid() == 0 {
		if err := f.Chown(0, 0); err != nil {
			return fmt.Errorf("设置 %s 属主失败：%w", path, err)
		}
	}
	return nil
}

func validateExistingSQLiteFile(path string, skipOwnerCheck bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s 不是普通文件", path)
	}
	if info.Mode().Perm() != 0o600 {
		return fmt.Errorf("%s 的权限为 %04o，要求 0600", path, info.Mode().Perm())
	}
	if !skipOwnerCheck {
		return checkRootOwner(info, path)
	}
	return nil
}

func prepareSQLiteFiles(path string, skipOwnerCheck bool) (bool, error) {
	_, err := os.Lstat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	exists := err == nil
	if exists {
		if err := validateExistingSQLiteFile(path, skipOwnerCheck); err != nil {
			return false, err
		}
	}
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		companion := path + suffix
		if _, err := os.Lstat(companion); err == nil {
			if !exists {
				return false, fmt.Errorf("%s 存在但没有对应的数据库 %s", companion, path)
			}
			if err := validateExistingSQLiteFile(companion, skipOwnerCheck); err != nil {
				return false, err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return false, fmt.Errorf("检查 %s 失败：%w", companion, err)
		}
	}
	if exists {
		return false, nil
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return false, fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	if err := applySQLiteFilePerms(f, path); err != nil {
		f.Close()
		os.Remove(path)
		return false, err
	}
	if err := f.Close(); err != nil {
		os.Remove(path)
		return false, fmt.Errorf("关闭 %s 失败：%w", path, err)
	}
	if err := validateExistingSQLiteFile(path, skipOwnerCheck); err != nil {
		os.Remove(path)
		return false, err
	}
	return true, nil
}

func hardenSQLiteFiles(path string, skipOwnerCheck bool) error {
	for i, p := range []string{path, path + "-journal", path + "-wal", path + "-shm"} {
		fd, err := unix.Open(p, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			if errors.Is(err, unix.ENOENT) && i > 0 {
				continue
			}
			return fmt.Errorf("打开 %s 失败：%w", p, err)
		}
		if err := hardenSQLiteFD(fd, p, skipOwnerCheck); err != nil {
			return err
		}
	}
	return nil
}

func hardenSQLiteFD(fd int, path string, skipOwnerCheck bool) error {
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s 不是普通文件", path)
	}
	if err := applySQLiteFilePerms(f, path); err != nil {
		return err
	}
	if !skipOwnerCheck {
		if info, err = f.Stat(); err != nil {
			return fmt.Errorf("检查 %s 失败：%w", path, err)
		}
		return checkRootOwner(info, path)
	}
	return nil
}

func sqliteDSN(path string, pragmas []string) string {
	params := url.Values{}
	for _, pragma := range pragmas {
		params.Add("_pragma", pragma)
	}
	return (&url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}).String()
}

func openValidatedSQLite(
	path, label string, pragmas []string, skipOwnerCheck bool,
	initLabel string, initSQLs []string, verify func(*sql.DB) error,
) (*sql.DB, error) {
	if path == "" {
		return nil, fmt.Errorf("%s路径为空", label)
	}
	created, err := prepareSQLiteFiles(path, skipOwnerCheck)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", sqliteDSN(path, pragmas))
	if err != nil {
		return nil, fmt.Errorf("打开数据库 %s 失败：%w", path, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	fail := func(err error) (*sql.DB, error) {
		db.Close()
		return nil, err
	}
	if err := db.Ping(); err != nil {
		return fail(fmt.Errorf("连接数据库 %s 失败：%w", path, err))
	}
	if created {
		if err := execSQLs(db, initLabel, initSQLs...); err != nil {
			return fail(err)
		}
	}
	if err := verify(db); err != nil {
		return fail(err)
	}
	if err := hardenSQLiteFiles(path, skipOwnerCheck); err != nil {
		return fail(err)
	}
	return db, nil
}

func checkPragmaInt(db *sql.DB, name string, want int) error {
	var got int
	if err := db.QueryRow("PRAGMA " + name).Scan(&got); err != nil {
		return fmt.Errorf("读取 PRAGMA %s 失败：%w", name, err)
	}
	if got != want {
		return fmt.Errorf("PRAGMA %s 为 %d，要求 %d", name, got, want)
	}
	return nil
}

func withTx(db *sql.DB, label string, commit bool, fn func(*sql.Tx) error) error {
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("开始%s事务失败：%w", label, err)
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	if commit {
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("提交%s事务失败：%w", label, err)
		}
	}
	return nil
}

func execSQLs(db *sql.DB, label string, stmts ...string) error {
	return withTx(db, label, true, func(tx *sql.Tx) error {
		for _, stmt := range stmts {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s失败：%w", label, err)
			}
		}
		return nil
	})
}

type sqlQuerier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func scanRows[T any](q sqlQuerier, query string, scan func(*sql.Rows) (T, bool, error), args ...any) ([]T, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		item, keep, err := scan(rows)
		if err != nil {
			return nil, err
		}
		if keep {
			out = append(out, item)
		}
	}
	return out, rows.Err()
}

func tableColumns(db *sql.DB, table string) ([]string, error) {
	return scanRows(db, "PRAGMA table_info("+table+")", func(r *sql.Rows) (string, bool, error) {
		var cid, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		err := r.Scan(&cid, &name, &typ, &notNull, &dflt, &pk)
		return name, true, err
	})
}

var ddlReplacer = strings.NewReplacer(" ,", ",", "( ", "(", " )", ")")

func normalizeSQLiteDDL(s string) string {
	s = strings.TrimSuffix(strings.TrimSpace(s), ";")
	return ddlReplacer.Replace(strings.Join(strings.Fields(s), " "))
}

func validateSQLiteSchema(db *sql.DB, dbLabel string, expected map[[2]string]string) error {
	type obj struct{ typ, name, sql string }
	rows, err := scanRows(db, `SELECT type, name, COALESCE(sql, '') FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
		func(r *sql.Rows) (obj, bool, error) {
			var o obj
			err := r.Scan(&o.typ, &o.name, &o.sql)
			return o, true, err
		})
	if err != nil {
		return fmt.Errorf("读取%s结构失败：%w", dbLabel, err)
	}
	if len(rows) != len(expected) {
		return fmt.Errorf("%s结构与预期不符", dbLabel)
	}
	for _, o := range rows {
		want, ok := expected[[2]string{o.typ, o.name}]
		if !ok {
			return fmt.Errorf("%s包含非预期的 %s %s", dbLabel, o.typ, o.name)
		}
		if normalizeSQLiteDDL(o.sql) != normalizeSQLiteDDL(want) {
			return fmt.Errorf("%s的 %s %s 结构与预期不符", dbLabel, o.typ, o.name)
		}
	}
	return nil
}
