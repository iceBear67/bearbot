package sqliteutil

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenCreatesAndHardensPermissions(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")

	if err := os.WriteFile(dbPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dbPath, 0o644); err != nil {
		t.Fatal(err)
	}

	db, err := Open(dbPath, Options{
		ExtraPragmas: []string{"foreign_keys(ON)"},
		Label:        "测试库",
	}, func(db *sql.DB) error {
		_, err := db.Exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)`)
		return err
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer db.Close()

	if _, err := db.Exec(`INSERT INTO items (val) VALUES ('hello')`); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbPath); err != nil {
		t.Fatalf("HardenCompanions: %v", err)
	}

	for _, p := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		info, err := os.Lstat(p)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatalf("lstat %s: %v", p, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %o, want 0600", p, info.Mode().Perm())
		}
	}

	var fk int
	if err := db.QueryRow(`PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("PRAGMA foreign_keys = %d, err=%v; want 1", fk, err)
	}
	var journalMode string
	if err := db.QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil || strings.ToLower(journalMode) != "wal" {
		t.Fatalf("PRAGMA journal_mode = %q, err=%v; want wal", journalMode, err)
	}
}

func TestOpenRejectsSymlinksAndNonRegularFiles(t *testing.T) {
	dir := t.TempDir()
	realFile := filepath.Join(dir, "real.db")
	if err := os.WriteFile(realFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	linkDB := filepath.Join(dir, "link.db")
	if err := os.Symlink(realFile, linkDB); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(linkDB, Options{}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("symlink DB err = %v, want 不是普通文件", err)
	}

	dirDB := filepath.Join(dir, "dir.db")
	if err := os.Mkdir(dirDB, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dirDB, Options{}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("dir DB err = %v, want 不是普通文件", err)
	}

	walVictim := filepath.Join(dir, "victim")
	if err := os.WriteFile(walVictim, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	dbWithSymWAL := filepath.Join(dir, "symwal.db")
	if err := os.Symlink(walVictim, dbWithSymWAL+"-wal"); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbWithSymWAL); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("HardenCompanions symlink -wal err = %v", err)
	}
	if _, err := Open(dbWithSymWAL, Options{}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("Open symlink -wal err = %v", err)
	}

	dbWithSymSHM := filepath.Join(dir, "symshm.db")
	if err := os.Symlink(walVictim, dbWithSymSHM+"-shm"); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbWithSymSHM); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("HardenCompanions symlink -shm err = %v", err)
	}
	if _, err := Open(dbWithSymSHM, Options{}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("Open symlink -shm err = %v", err)
	}
	info, err := os.Stat(walVictim)
	if err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("victim file changed: %v %v", info, err)
	}
}

func TestOpenErrorsAndWithTx(t *testing.T) {
	if _, err := Open("", Options{Label: "测试库"}, nil); err == nil || !strings.Contains(err.Error(), "路径为空") {
		t.Fatalf("empty path err = %v", err)
	}

	p := filepath.Join(t.TempDir(), "tx.db")
	db, err := Open(p, Options{}, func(d *sql.DB) error {
		_, err := d.Exec(`CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	if err := WithTx(db, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO kv (k, v) VALUES ('a', '1')`)
		return err
	}); err != nil {
		t.Fatalf("WithTx commit: %v", err)
	}

	boom := errors.New("abort tx")
	if err := WithTx(db, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO kv (k, v) VALUES ('b', '2')`); err != nil {
			return err
		}
		return boom
	}); !errors.Is(err, boom) {
		t.Fatalf("WithTx rollback err = %v, want %v", err, boom)
	}

	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM kv`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("row count = %d, err=%v; want 1", count, err)
	}
}
