// Package sqliteutil provides hardened root-0600 SQLite WAL opening, companion file hardening, and transaction helpers.
package sqliteutil

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"

	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

// Options configures SQLite database preparation and opening.
type Options struct {
	Rootless     bool
	Synchronous  string // defaults to "NORMAL"
	BusyTimeout  int    // milliseconds; defaults to 5000
	ExtraPragmas []string
	Label        string // human-readable database name for error messages
}

// EnsurePrivateFile verifies path is a regular file with mode 0600 (and root:root when not rootless),
// or creates it atomically with O_NOFOLLOW|O_EXCL if absent.
func EnsurePrivateFile(path string, rootless bool) error {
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

// HardenCompanions enforces mode 0600 (and root:root when not rootless) on the SQLite file and its -wal/-shm companions.
func HardenCompanions(path string, rootless bool) error {
	for _, p := range []string{path, path + "-wal", path + "-shm"} {
		info, err := os.Lstat(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return fmt.Errorf("检查 %s 失败：%w", p, err)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s 不是普通文件", p)
		}
		if err := os.Chmod(p, 0o600); err != nil {
			return fmt.Errorf("修改 %s 权限失败：%w", p, err)
		}
		if !rootless && os.Geteuid() == 0 {
			if err := os.Chown(p, 0, 0); err != nil {
				return fmt.Errorf("修改 %s 属主失败：%w", p, err)
			}
		}
	}
	return nil
}

// Open prepares the private database file, opens a single-connection WAL SQLite DB, runs initFn if provided,
// and hardens the companion files.
func Open(path string, opts Options, initFn func(*sql.DB) error) (*sql.DB, error) {
	label := opts.Label
	if label == "" {
		label = "数据库"
	}
	if path == "" {
		return nil, fmt.Errorf("%s路径为空", label)
	}
	if err := EnsurePrivateFile(path, opts.Rootless); err != nil {
		return nil, err
	}
	if err := HardenCompanions(path, opts.Rootless); err != nil {
		return nil, err
	}
	syncMode := opts.Synchronous
	if syncMode == "" {
		syncMode = "NORMAL"
	}
	busy := opts.BusyTimeout
	if busy <= 0 {
		busy = 5000
	}
	params := url.Values{}
	params.Add("_pragma", "journal_mode(WAL)")
	params.Add("_pragma", fmt.Sprintf("synchronous(%s)", syncMode))
	params.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", busy))
	for _, p := range opts.ExtraPragmas {
		params.Add("_pragma", p)
	}
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开%s %s 失败：%w", label, path, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("连接%s %s 失败：%w", label, path, err)
	}
	if initFn != nil {
		if err := initFn(db); err != nil {
			db.Close()
			return nil, fmt.Errorf("初始化%s表结构失败：%w", label, err)
		}
	}
	if err := HardenCompanions(path, opts.Rootless); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// WithTx executes fn inside a SQLite transaction, rolling back on error.
func WithTx(db *sql.DB, fn func(*sql.Tx) error) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}
