package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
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
	for _, suffix := range []string{"-wal", "-shm"} {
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
	for i, p := range []string{path, path + "-wal", path + "-shm"} {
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
	if err := hardenSQLiteFiles(path, skipOwnerCheck); err != nil {
		return fail(err)
	}
	if created {
		if err := execTx(db, initLabel, initSQLs...); err != nil {
			return fail(err)
		}
		if err := hardenSQLiteFiles(path, skipOwnerCheck); err != nil {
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

func execTx(db *sql.DB, errLabel string, stmts ...string) error {
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("开始%s事务失败：%w", errLabel, err)
	}
	defer tx.Rollback()
	for _, stmt := range stmts {
		if _, err := tx.Exec(stmt); err != nil {
			return fmt.Errorf("%s失败：%w", errLabel, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交%s事务失败：%w", errLabel, err)
	}
	return nil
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
	var out []T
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

type expectedColumn struct {
	name, typ, defaultVal string
	notNull               bool
	pk                    int
}

func quoteSQLiteIdent(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }

func sqliteCheckIndex(db *sql.DB, table, wantName string, wantUnique bool, wantCols []string, missingErr string) error {
	type idxRow struct {
		name            string
		unique, partial bool
	}
	idxs, err := scanRows(db, "PRAGMA index_list("+quoteSQLiteIdent(table)+")", func(r *sql.Rows) (idxRow, bool, error) {
		var seq, unique, partial int
		var name, origin string
		err := r.Scan(&seq, &name, &unique, &origin, &partial)
		return idxRow{name: name, unique: unique != 0, partial: partial != 0}, true, err
	})
	if err != nil {
		return fmt.Errorf("读取 %s 索引失败：%w", table, err)
	}
	for _, idx := range idxs {
		if wantName != "" && idx.name != wantName {
			continue
		}
		if idx.unique != wantUnique || idx.partial {
			if wantName != "" {
				return fmt.Errorf("索引 %s 属性与预期不符", wantName)
			}
			continue
		}
		cols, err := scanRows(db, "PRAGMA index_info("+quoteSQLiteIdent(idx.name)+")", func(r *sql.Rows) (string, bool, error) {
			var seqno, cid int
			var name sql.NullString
			if err := r.Scan(&seqno, &cid, &name); err != nil {
				return "", false, err
			}
			if !name.Valid {
				return "", false, fmt.Errorf("索引 %s 包含表达式列", idx.name)
			}
			return name.String, true, nil
		})
		if err != nil {
			return fmt.Errorf("读取索引列失败：%w", err)
		}
		if slices.Equal(cols, wantCols) {
			return nil
		}
		if wantName != "" {
			return fmt.Errorf("索引 %s 的列与预期不符", wantName)
		}
	}
	return errors.New(missingErr)
}

func validateSQLiteSchema(db *sql.DB, dbLabel string, expectedTables map[string][]expectedColumn, expectedIndexes []string) error {
	type tableEntry struct {
		name   string
		strict bool
	}
	entries, err := scanRows(db, "PRAGMA table_list", func(r *sql.Rows) (tableEntry, bool, error) {
		var schema, name, typ string
		var ncol, wr, strict int
		err := r.Scan(&schema, &name, &typ, &ncol, &wr, &strict)
		return tableEntry{name: name, strict: strict != 0}, schema == "main" && typ == "table" && !strings.HasPrefix(name, "sqlite_"), err
	})
	if err != nil {
		return fmt.Errorf("读取%s表结构失败：%w", dbLabel, err)
	}
	tables := make(map[string]bool, len(entries))
	for _, e := range entries {
		tables[e.name] = e.strict
	}
	if len(tables) != len(expectedTables) {
		return fmt.Errorf("%s包含非预期的表", dbLabel)
	}
	for name := range expectedTables {
		if strict, ok := tables[name]; !ok {
			return fmt.Errorf("%s缺少表 %s", dbLabel, name)
		} else if !strict {
			return fmt.Errorf("表 %s 不是 STRICT 表", name)
		}
	}
	views, err := scanRows(db, "SELECT type, name FROM sqlite_master WHERE type IN ('view', 'trigger') AND name NOT LIKE 'sqlite_%'", func(r *sql.Rows) (string, bool, error) {
		var typ, name string
		err := r.Scan(&typ, &name)
		return typ + " " + name, true, err
	})
	if err != nil {
		return fmt.Errorf("%s结构不合法：%w", dbLabel, err)
	}
	if len(views) > 0 {
		return fmt.Errorf("%s包含非预期的 %s", dbLabel, views[0])
	}
	indexes, err := scanRows(db, "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name", func(r *sql.Rows) (string, bool, error) {
		var name string
		err := r.Scan(&name)
		return name, true, err
	})
	if err != nil {
		return fmt.Errorf("读取%s索引失败：%w", dbLabel, err)
	}
	if !slices.Equal(indexes, expectedIndexes) {
		return fmt.Errorf("%s的索引与预期不符", dbLabel)
	}
	for table, expected := range expectedTables {
		type colRow struct {
			name, typ string
			notNull   bool
			defVal    sql.NullString
			pk        int
		}
		cols, err := scanRows(db, "PRAGMA table_info("+quoteSQLiteIdent(table)+")", func(r *sql.Rows) (colRow, bool, error) {
			var cid, notNull, pk int
			var c colRow
			err := r.Scan(&cid, &c.name, &c.typ, &notNull, &c.defVal, &pk)
			c.notNull, c.pk = notNull != 0, pk
			return c, true, err
		})
		if err != nil {
			return fmt.Errorf("读取 %s 列失败：%w", table, err)
		}
		if len(cols) != len(expected) {
			return fmt.Errorf("表 %s 的结构不合法：列数为 %d，要求 %d", table, len(cols), len(expected))
		}
		for i, want := range expected {
			got := cols[i]
			if got.name != want.name || got.typ != want.typ || got.notNull != want.notNull || got.pk != want.pk {
				return fmt.Errorf("表 %s 的结构不合法：第 %d 列的属性与预期不符", table, i+1)
			}
			if (want.defaultVal == "" && got.defVal.Valid) || (want.defaultVal != "" && (!got.defVal.Valid || got.defVal.String != want.defaultVal)) {
				return fmt.Errorf("表 %s 的结构不合法：列 %s 的默认值与预期不符", table, want.name)
			}
		}
	}
	return nil
}
