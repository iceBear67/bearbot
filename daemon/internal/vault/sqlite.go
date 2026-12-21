package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const sqliteBusyTimeout = 5000

func prepareSQLiteFiles(path string, skipOwnerCheck bool) (bool, error) {
	_, err := os.Lstat(path)
	if err == nil {
		if err := validateExistingSQLiteFile(path, skipOwnerCheck); err != nil {
			return false, err
		}
		for _, suffix := range []string{"-wal", "-shm"} {
			companion := path + suffix
			if _, err := os.Lstat(companion); err == nil {
				if err := validateExistingSQLiteFile(companion, skipOwnerCheck); err != nil {
					return false, err
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				return false, fmt.Errorf("检查 %s 失败：%w", companion, err)
			}
		}
		return false, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		companion := path + suffix
		if _, err := os.Lstat(companion); err == nil {
			return false, fmt.Errorf("%s 存在但没有对应的数据库 %s", companion, path)
		} else if !errors.Is(err, os.ErrNotExist) {
			return false, fmt.Errorf("检查 %s 失败：%w", companion, err)
		}
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return false, fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		os.Remove(path)
		return false, fmt.Errorf("设置 %s 权限失败：%w", path, err)
	}
	if os.Geteuid() == 0 {
		if err := f.Chown(0, 0); err != nil {
			f.Close()
			os.Remove(path)
			return false, fmt.Errorf("设置 %s 属主失败：%w", path, err)
		}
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
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 || st.Gid != 0 {
			return fmt.Errorf("%s 的属主不是 root:root", path)
		}
	}
	return nil
}

// hardenSQLiteFiles explicitly sets permissions and ownership for the database
// and its WAL companions after SQLite created them under the process umask
// (VAULT_DESIGN 5.1, 6.6).
func hardenSQLiteFiles(path string, skipOwnerCheck bool) error {
	for i, p := range []string{path, path + "-wal", path + "-shm"} {
		required := i == 0
		if err := hardenSQLiteFile(p, required, skipOwnerCheck); err != nil {
			return err
		}
	}
	return nil
}

func hardenSQLiteFile(path string, required, skipOwnerCheck bool) error {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) && !required {
			return nil
		}
		return fmt.Errorf("打开 %s 失败：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s 不是普通文件", path)
	}
	if err := f.Chmod(0o600); err != nil {
		return fmt.Errorf("设置 %s 权限失败：%w", path, err)
	}
	if os.Geteuid() == 0 {
		if err := f.Chown(0, 0); err != nil {
			return fmt.Errorf("设置 %s 属主失败：%w", path, err)
		}
	}
	if !skipOwnerCheck {
		info, err = f.Stat()
		if err != nil {
			return fmt.Errorf("检查 %s 失败：%w", path, err)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 || st.Gid != 0 {
			return fmt.Errorf("%s 的属主不是 root:root", path)
		}
	}
	return nil
}

func sqliteDSN(path string, pragmas []string) string {
	params := url.Values{}
	for _, pragma := range pragmas {
		params.Add("_pragma", pragma)
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}
	return u.String()
}

func openSQLiteDB(path string, pragmas []string, skipOwnerCheck bool) (*sql.DB, error) {
	db, err := sql.Open("sqlite", sqliteDSN(path, pragmas))
	if err != nil {
		return nil, fmt.Errorf("打开数据库 %s 失败：%w", path, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("连接数据库 %s 失败：%w", path, err)
	}
	if err := hardenSQLiteFiles(path, skipOwnerCheck); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

type sqliteColumn struct {
	name         string
	typ          string
	notNull      bool
	defaultValue sql.NullString
	pk           int
}

type sqliteIndex struct {
	name    string
	unique  bool
	origin  string
	partial bool
}

type sqliteForeignKey struct {
	table    string
	from     string
	to       string
	onUpdate string
	onDelete string
}

func sqliteTableInfo(db *sql.DB, table string) ([]sqliteColumn, error) {
	rows, err := db.Query("PRAGMA table_info(" + quoteSQLiteIdent(table) + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var cols []sqliteColumn
	for rows.Next() {
		var cid int
		var col sqliteColumn
		var notNull, pk int
		if err := rows.Scan(&cid, &col.name, &col.typ, &notNull, &col.defaultValue, &pk); err != nil {
			return nil, err
		}
		col.notNull = notNull != 0
		col.pk = pk
		cols = append(cols, col)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return cols, nil
}

func sqliteMainTables(db *sql.DB) (map[string]bool, error) {
	rows, err := db.Query("PRAGMA table_list")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tables := make(map[string]bool)
	for rows.Next() {
		var schema, name, typ string
		var ncol, wr, strict int
		if err := rows.Scan(&schema, &name, &typ, &ncol, &wr, &strict); err != nil {
			return nil, err
		}
		if schema != "main" || typ != "table" || strings.HasPrefix(name, "sqlite_") {
			continue
		}
		tables[name] = strict != 0
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return tables, nil
}

func sqliteExplicitIndexes(db *sql.DB) ([]string, error) {
	rows, err := db.Query("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}

func sqliteCheckNoViewsOrTriggers(db *sql.DB) error {
	rows, err := db.Query("SELECT type, name FROM sqlite_master WHERE type IN ('view', 'trigger') AND name NOT LIKE 'sqlite_%'")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		var typ, name string
		if err := rows.Scan(&typ, &name); err != nil {
			return err
		}
		return fmt.Errorf("数据库包含非预期的 %s %s", typ, name)
	}
	return rows.Err()
}

func sqliteIndexList(db *sql.DB, table string) ([]sqliteIndex, error) {
	rows, err := db.Query("PRAGMA index_list(" + quoteSQLiteIdent(table) + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var indexes []sqliteIndex
	for rows.Next() {
		var seq int
		var idx sqliteIndex
		var unique, partial int
		if err := rows.Scan(&seq, &idx.name, &unique, &idx.origin, &partial); err != nil {
			return nil, err
		}
		idx.unique = unique != 0
		idx.partial = partial != 0
		indexes = append(indexes, idx)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return indexes, nil
}

func sqliteIndexColumns(db *sql.DB, index string) ([]string, error) {
	rows, err := db.Query("PRAGMA index_info(" + quoteSQLiteIdent(index) + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var cols []string
	for rows.Next() {
		var seqno, cid int
		var name sql.NullString
		if err := rows.Scan(&seqno, &cid, &name); err != nil {
			return nil, err
		}
		if !name.Valid {
			return nil, fmt.Errorf("索引 %s 包含表达式列", index)
		}
		cols = append(cols, name.String)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return cols, nil
}

func sqliteForeignKeys(db *sql.DB, table string) ([]sqliteForeignKey, error) {
	rows, err := db.Query("PRAGMA foreign_key_list(" + quoteSQLiteIdent(table) + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []sqliteForeignKey
	for rows.Next() {
		var id, seq int
		var fk sqliteForeignKey
		var match string
		if err := rows.Scan(&id, &seq, &fk.table, &fk.from, &fk.to, &fk.onUpdate, &fk.onDelete, &match); err != nil {
			return nil, err
		}
		keys = append(keys, fk)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return keys, nil
}

func quoteSQLiteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

type expectedColumn struct {
	name       string
	typ        string
	notNull    bool
	defaultVal string
	pk         int
}

func checkColumns(cols []sqliteColumn, expected []expectedColumn) error {
	if len(cols) != len(expected) {
		return fmt.Errorf("列数为 %d，要求 %d", len(cols), len(expected))
	}
	for i, want := range expected {
		got := cols[i]
		if got.name != want.name || got.typ != want.typ || got.notNull != want.notNull || got.pk != want.pk {
			return fmt.Errorf("第 %d 列的属性与预期不符", i+1)
		}
		switch {
		case want.defaultVal == "":
			if got.defaultValue.Valid {
				return fmt.Errorf("列 %s 不应有默认值", want.name)
			}
		default:
			if !got.defaultValue.Valid || got.defaultValue.String != want.defaultVal {
				return fmt.Errorf("列 %s 的默认值与预期不符", want.name)
			}
		}
	}
	return nil
}
