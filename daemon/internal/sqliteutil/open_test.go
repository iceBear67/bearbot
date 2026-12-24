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

	// Pre-create with overly permissive 0644 mode; Open must tighten to 0600.
	if err := os.WriteFile(dbPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dbPath, 0o644); err != nil {
		t.Fatal(err)
	}

	db, err := Open(dbPath, Options{
		Rootless:     true,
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

	// Trigger WAL write so -wal/-shm companions exist.
	if _, err := db.Exec(`INSERT INTO items (val) VALUES ('hello')`); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbPath, true); err != nil {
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

	// Verify ExtraPragmas took effect.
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

	// Symlinked DB file must be rejected.
	linkDB := filepath.Join(dir, "link.db")
	if err := os.Symlink(realFile, linkDB); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(linkDB, Options{Rootless: true}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("symlink DB err = %v, want 不是普通文件", err)
	}

	// Directory at DB path must be rejected.
	dirDB := filepath.Join(dir, "dir.db")
	if err := os.Mkdir(dirDB, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dirDB, Options{Rootless: true}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("dir DB err = %v, want 不是普通文件", err)
	}

	// Symlinked -wal companion must be rejected by both HardenCompanions and Open.
	walVictim := filepath.Join(dir, "victim")
	if err := os.WriteFile(walVictim, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	dbWithSymWAL := filepath.Join(dir, "symwal.db")
	if err := os.Symlink(walVictim, dbWithSymWAL+"-wal"); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbWithSymWAL, true); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("HardenCompanions symlink -wal err = %v", err)
	}
	if _, err := Open(dbWithSymWAL, Options{Rootless: true}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("Open symlink -wal err = %v", err)
	}

	// Symlinked -shm companion must also be rejected.
	dbWithSymSHM := filepath.Join(dir, "symshm.db")
	if err := os.Symlink(walVictim, dbWithSymSHM+"-shm"); err != nil {
		t.Fatal(err)
	}
	if err := HardenCompanions(dbWithSymSHM, true); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("HardenCompanions symlink -shm err = %v", err)
	}
	if _, err := Open(dbWithSymSHM, Options{Rootless: true}, nil); err == nil || !strings.Contains(err.Error(), "不是普通文件") {
		t.Fatalf("Open symlink -shm err = %v", err)
	}
	// Victim file mode must not have been altered through the symlink.
	info, err := os.Stat(walVictim)
	if err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("victim file changed: %v %v", info, err)
	}
}

func TestOpenErrors(t *testing.T) {
	t.Run("empty path", func(t *testing.T) {
		if _, err := Open("", Options{Rootless: true, Label: "测试库"}, nil); err == nil || !strings.Contains(err.Error(), "路径为空") {
			t.Fatalf("empty path err = %v", err)
		}
	})

	t.Run("corrupted db file", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "corrupt.db")
		if err := os.WriteFile(p, []byte("not a valid sqlite database header!!!"), 0o600); err != nil {
			t.Fatal(err)
		}
		if db, err := Open(p, Options{Rootless: true}, nil); err == nil {
			db.Close()
			t.Fatal("Open succeeded on corrupted DB file")
		}
	})

	t.Run("initFn error closes db", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "initerr.db")
		var captured *sql.DB
		wantErr := errors.New("schema failure")
		db, err := Open(p, Options{Rootless: true}, func(d *sql.DB) error {
			captured = d
			return wantErr
		})
		if db != nil || !errors.Is(err, wantErr) {
			t.Fatalf("Open = %v, %v; want nil, %v", db, err, wantErr)
		}
		if captured == nil {
			t.Fatal("initFn was not called")
		}
		if perr := captured.Ping(); perr == nil {
			t.Fatal("DB was not closed after initFn error")
		}
	})
}

func TestWithTxCommitAndRollback(t *testing.T) {
	p := filepath.Join(t.TempDir(), "tx.db")
	db, err := Open(p, Options{Rootless: true}, func(d *sql.DB) error {
		_, err := d.Exec(`CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// Commit path.
	if err := WithTx(db, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO kv (k, v) VALUES ('a', '1')`)
		return err
	}); err != nil {
		t.Fatalf("WithTx commit: %v", err)
	}

	// Rollback path.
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
	var val string
	if err := db.QueryRow(`SELECT v FROM kv WHERE k = 'a'`).Scan(&val); err != nil || val != "1" {
		t.Fatalf("row a = %q, err=%v", val, err)
	}
}
