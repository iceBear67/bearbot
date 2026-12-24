package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

func testDBPath(t *testing.T, name string) string {
	t.Helper()
	return filepath.Join(t.TempDir(), name)
}

func createRawDB(t *testing.T, path string, statements ...string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		t.Fatalf("create raw db: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", sqliteDSN(path, nil))
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	db.SetMaxOpenConns(1)
	defer db.Close()
	for _, stmt := range statements {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}
}

var validCredentialSchema = []string{
	createVaultMetaSQL,
	createCredentialsSQL,
	createCredentialHostsSQL,
	`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`,
}

func TestStoreOpenInitializeAndReopen(t *testing.T) {
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)

	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 0600", info.Mode().Perm())
	}
	version, err := store.Version()
	if err != nil || version != 0 {
		t.Fatalf("Version = %d, %v", version, err)
	}
	snap, err := store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snap.Version() != 0 || len(snap.Credentials()) != 0 {
		t.Fatalf("initial snapshot = version %d, %d creds", snap.Version(), len(snap.Credentials()))
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer store.Close()
	if got, err := store.Version(); err != nil || got != 0 {
		t.Fatalf("reopened version = %d, %v", got, err)
	}
}

func TestStoreFilePermissionChecks(t *testing.T) {
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)

	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenStore accepted mode 0644")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	wal := path + "-wal"
	if err := os.WriteFile(wal, []byte("not a wal"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wal, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenStore accepted -wal with mode 0644")
	}
	if err := os.Remove(wal); err != nil {
		t.Fatal(err)
	}
	shm := path + "-shm"
	if err := os.WriteFile(shm, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shm, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenStore accepted -shm with mode 0644")
	}
	if err := os.Remove(shm); err != nil {
		t.Fatal(err)
	}

	orphanPath := testDBPath(t, "orphan.db")
	if err := os.WriteFile(orphanPath+"-wal", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStore(orphanPath, StoreOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenStore accepted orphan -wal without database")
	}

	linkPath := testDBPath(t, "link.db")
	target := filepath.Join(filepath.Dir(linkPath), "target.db")
	if err := os.WriteFile(target, []byte("target"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, linkPath); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStore(linkPath, StoreOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenStore followed a symlink")
	}

	if os.Geteuid() != 0 {
		if _, err := OpenStore(path, StoreOptions{}); err == nil {
			t.Fatal("default owner check accepted non-root owner")
		}
		newPath := testDBPath(t, "owned.db")
		if _, err := OpenStore(newPath, StoreOptions{}); err == nil {
			t.Fatal("default owner check accepted newly created non-root file")
		}
		if _, err := os.Lstat(newPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed owner check left file behind: %v", err)
		}
		if s, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err != nil {
			t.Fatalf("SkipOwnerCheck rejected non-root owner: %v", err)
		} else if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func ptr[T any](v T) *T { return &v }

func TestStoreCRUDAndPersistence(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	now1 := time.Unix(1700000000, 0).UTC()
	v, err := store.AddWithOptions("alpha", "s3cr3t", []string{"API.Example.com.", "example.com"}, []string{"/api/", "/"}, []string{"header:Authorization", "body"}, true, false, now1)
	if err != nil {
		t.Fatalf("Add alpha: %v", err)
	}
	if v != 1 {
		t.Fatalf("version = %d, want 1", v)
	}
	now2 := time.Unix(1700000100, 0).UTC()
	v, err = store.AddWithOptions("beta", "b3ta", nil, nil, nil, false, false, now2)
	if err != nil {
		t.Fatalf("Add beta: %v", err)
	}
	if v != 2 {
		t.Fatalf("version = %d, want 2", v)
	}
	snap, err := store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	alpha, ok := snap.Lookup("alpha")
	if !ok {
		t.Fatal("alpha missing")
	}
	if alpha.Secret != "s3cr3t" || !alpha.ApplyToHTTP || !ValidDummy(alpha.Dummy) {
		t.Fatalf("alpha = %+v", alpha)
	}
	if !reflect.DeepEqual(alpha.Hosts, []string{"api.example.com", "example.com"}) {
		t.Fatalf("alpha hosts = %v", alpha.Hosts)
	}
	if !reflect.DeepEqual(alpha.PathPrefixes, []string{"/", "/api"}) {
		t.Fatalf("alpha paths = %v", alpha.PathPrefixes)
	}
	if !reflect.DeepEqual(alpha.Placements, []string{"body", "header:authorization"}) {
		t.Fatalf("alpha placements = %v", alpha.Placements)
	}
	if !alpha.UpdatedAt.Equal(now1) {
		t.Fatalf("alpha updatedAt = %v", alpha.UpdatedAt)
	}
	beta, _ := snap.Lookup("beta")
	if beta.Dummy == alpha.Dummy || len(beta.Hosts) != 0 || len(beta.PathPrefixes) != 0 || len(beta.Placements) != 0 || beta.ApplyToHTTP {
		t.Fatalf("beta = %+v", beta)
	}

	now3 := time.Unix(1700000200, 0).UTC()
	v, err = store.UpdateFieldsWithOptions("alpha", ptr([]string(nil)), ptr([]string(nil)), ptr([]string(nil)), ptr(false), nil, now3)
	if err != nil {
		t.Fatalf("Update alpha: %v", err)
	}
	if v != 3 {
		t.Fatalf("version = %d, want 3", v)
	}
	snap, _ = store.LoadSnapshot()
	alpha, _ = snap.Lookup("alpha")
	if len(alpha.Hosts) != 0 || len(alpha.PathPrefixes) != 0 || len(alpha.Placements) != 0 || alpha.ApplyToHTTP {
		t.Fatalf("cleared alpha = %+v", alpha)
	}
	if alpha.Secret != "s3cr3t" || alpha.Dummy == beta.Dummy {
		t.Fatal("update changed secret or dummy")
	}
	if !alpha.UpdatedAt.Equal(now3) {
		t.Fatalf("alpha updatedAt = %v", alpha.UpdatedAt)
	}
	oldDummy := alpha.Dummy

	now4 := time.Unix(1700000300, 0).UTC()
	v, err = store.Rotate("alpha", "new-secret", now4)
	if err != nil {
		t.Fatalf("Rotate alpha: %v", err)
	}
	if v != 4 {
		t.Fatalf("version = %d, want 4", v)
	}
	snap, _ = store.LoadSnapshot()
	alpha, _ = snap.Lookup("alpha")
	if alpha.Secret != "new-secret" || alpha.Dummy != oldDummy || !alpha.UpdatedAt.Equal(now4) {
		t.Fatalf("rotated alpha = %+v", alpha)
	}

	v, err = store.Remove("beta")
	if err != nil {
		t.Fatalf("Remove beta: %v", err)
	}
	if v != 5 {
		t.Fatalf("version = %d, want 5", v)
	}
	var hostRows int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM credential_hosts WHERE credential = 'beta'`).Scan(&hostRows); err != nil {
		t.Fatal(err)
	}
	if hostRows != 0 {
		t.Fatalf("beta host rows after remove = %d", hostRows)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	snap, err = store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snap.Version() != 5 || len(snap.Credentials()) != 1 {
		t.Fatalf("reopened snapshot = version %d, %d creds", snap.Version(), len(snap.Credentials()))
	}
	alpha, ok = snap.Lookup("alpha")
	if !ok {
		t.Fatal("alpha missing after reopen")
	}
	if len(alpha.Hosts) != 0 || len(alpha.PathPrefixes) != 0 || len(alpha.Placements) != 0 || alpha.Secret != "new-secret" || alpha.Dummy != oldDummy {
		t.Fatalf("reopened alpha = %+v", alpha)
	}
	if _, ok := snap.Lookup("beta"); ok {
		t.Fatal("beta still present after reopen")
	}
	v, err = store.Remove("alpha")
	if err != nil {
		t.Fatalf("Remove alpha: %v", err)
	}
	if v != 6 {
		t.Fatalf("version = %d, want 6", v)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	snap, err = store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snap.Version() != 6 || len(snap.Credentials()) != 0 {
		t.Fatalf("final snapshot = version %d, %d creds", snap.Version(), len(snap.Credentials()))
	}
}

func TestStoreValidationFailuresDoNotBumpVersion(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	now := time.Unix(1700000000, 0).UTC()
	if v, err := store.AddWithOptions("base", "secret", nil, nil, []string{"body"}, false, false, now); err != nil || v != 1 {
		t.Fatalf("Add base = %d, %v", v, err)
	}
	checkVersion := func(want int64) {
		t.Helper()
		if got, err := store.Version(); err != nil || got != want {
			t.Fatalf("version = %d (err=%v), want %d", got, err, want)
		}
	}
	checkVersion(1)

	for _, tc := range []struct {
		name, secret         string
		hosts, paths, places []string
		desc                 string
	}{
		{"base", "other", nil, nil, nil, "duplicate name"},
		{"badhost", "s", []string{"bad host"}, nil, nil, "bad host"},
		{"badpath", "s", nil, []string{"api"}, nil, "bad path"},
		{"badplace", "s", nil, nil, []string{"cookie"}, "bad placement"},
		{"hdrnl", "line1\nline2", nil, nil, nil, "newline secret with empty placements"},
		{"hdrnl2", "line1\rline2", nil, nil, []string{"header:X-Test"}, "CR secret with header placement"},
		{"hdrnul", "a\x00b", nil, nil, []string{"header:*"}, "NUL secret with header:*"},
	} {
		if _, err := store.AddWithOptions(tc.name, tc.secret, tc.hosts, tc.paths, tc.places, false, false, now); err == nil {
			t.Fatalf("%s accepted", tc.desc)
		}
		checkVersion(1)
	}

	v, err := store.AddWithOptions("nl", "line1\nline2", nil, nil, []string{"body"}, false, false, now)
	if err != nil || v != 2 {
		t.Fatalf("Add nl = %d, %v", v, err)
	}
	if _, err := store.UpdateFieldsWithOptions("nl", nil, nil, ptr([]string{"header:X-Test"}), nil, nil, now); err == nil {
		t.Fatal("Update allowed header placement with newline secret")
	}
	checkVersion(2)
	if _, err := store.UpdateFieldsWithOptions("nl", nil, nil, ptr([]string(nil)), nil, nil, now); err == nil {
		t.Fatal("Update to empty placements allowed header placement with newline secret")
	}
	checkVersion(2)
	v, err = store.UpdateFieldsWithOptions("nl", ptr([]string{"api.example.com"}), ptr([]string{"/v1"}), ptr([]string{"query:q"}), ptr(true), nil, now)
	if err != nil || v != 3 {
		t.Fatalf("Update nl = %d, %v", v, err)
	}
	v, err = store.Rotate("nl", "rotated\nline", now)
	if err != nil || v != 4 {
		t.Fatalf("Rotate nl = %d, %v", v, err)
	}
	snap, err := store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	nl, _ := snap.Lookup("nl")
	if nl.Secret != "rotated\nline" {
		t.Fatalf("nl secret not rotated: %q", nl.Secret)
	}

	v, err = store.AddWithOptions("hdr", "safe", nil, nil, []string{"header:X-Test"}, false, false, now)
	if err != nil || v != 5 {
		t.Fatalf("Add hdr = %d, %v", v, err)
	}
	if _, err := store.Rotate("hdr", "bad\nsecret", now); err == nil {
		t.Fatal("Rotate with newline secret allowed for header placement")
	}
	checkVersion(5)
	snap, _ = store.LoadSnapshot()
	hdr, _ := snap.Lookup("hdr")
	if hdr.Secret != "safe" {
		t.Fatalf("failed rotate changed secret to %q", hdr.Secret)
	}

	if _, err := store.UpdateFieldsWithOptions("missing", nil, nil, nil, nil, nil, now); err == nil {
		t.Fatal("Update missing credential succeeded")
	}
	if _, err := store.Rotate("missing", "s", now); err == nil {
		t.Fatal("Rotate missing credential succeeded")
	}
	if _, err := store.Remove("missing"); err == nil {
		t.Fatal("Remove missing credential succeeded")
	}
	checkVersion(5)
}

func TestStoreEmptyAndLongSecrets(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000000, 0).UTC()
	longSecret := strings.Repeat("bbv1_long-secret-", 8000)
	if v, err := store.AddWithOptions("empty", "", nil, nil, nil, false, false, now); err != nil || v != 1 {
		t.Fatalf("Add empty secret = %d, %v", v, err)
	}
	if v, err := store.AddWithOptions("long", longSecret, nil, nil, []string{"body"}, false, false, now); err != nil || v != 2 {
		t.Fatalf("Add long secret = %d, %v", v, err)
	}
	snap, err := store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	empty, ok := snap.Lookup("empty")
	if !ok || empty.Secret != "" {
		t.Fatalf("empty secret credential = %+v, %v", empty, ok)
	}
	long, ok := snap.Lookup("long")
	if !ok || long.Secret != longSecret {
		t.Fatalf("long secret mismatch: len=%d, %v", len(long.Secret), ok)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	snap, err = store.LoadSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	long, _ = snap.Lookup("long")
	if long.Secret != longSecret {
		t.Fatal("long secret did not persist")
	}
}

func TestStorePathWithSpacesAndURICharacters(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "dir with space #1")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "vault ?.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("OpenStore special path: %v", err)
	}
	now := time.Unix(1700000000, 0).UTC()
	if _, err := store.AddWithOptions("a", "secret", nil, nil, nil, false, false, now); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("reopen special path: %v", err)
	}
	defer store.Close()
	if v, err := store.Version(); err != nil || v != 1 {
		t.Fatalf("version = %d, %v", v, err)
	}
	auditPath := filepath.Join(dir, "audit ? #.db")
	audit, err := OpenAuditStore(auditPath, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("OpenAuditStore special path: %v", err)
	}
	if _, err := audit.UpsertEvents([]AuditEvent{{Credential: "api", Host: "example.com"}}, now); err != nil {
		t.Fatal(err)
	}
	if err := audit.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestStoreSchemaAndDataValidation(t *testing.T) {
	t.Run("migrate legacy schema without clean_response", func(t *testing.T) {
		path := testDBPath(t, "legacy-vault.db")
		dummy, err := NewDummy()
		if err != nil {
			t.Fatal(err)
		}
		legacyCredentials := `CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL UNIQUE,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0 CHECK (apply_to_http IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT`
		createRawDB(t, path, createVaultMetaSQL, legacyCredentials, createCredentialHostsSQL,
			`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 1)`,
			fmt.Sprintf(`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, updated_at) VALUES ('legacy', 'sec-1', '%s', '[]', '[]', 1, 1700000000)`, dummy))
		st, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatalf("OpenStore legacy migrate failed: %v", err)
		}
		defer st.Close()
		snap, err := st.LoadSnapshot()
		if err != nil {
			t.Fatalf("LoadSnapshot after migrate: %v", err)
		}
		cred, ok := snap.Lookup("legacy")
		if !ok || cred.Secret != "sec-1" || !cred.ApplyToHTTP || cred.CleanResponse {
			t.Fatalf("migrated cred = %+v, ok=%v", cred, ok)
		}
	})
	t.Run("missing table", func(t *testing.T) {
		path := testDBPath(t, "vault.db")
		createRawDB(t, path, createVaultMetaSQL)
		if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("missing tables accepted")
		}
	})
	t.Run("non strict", func(t *testing.T) {
		path := testDBPath(t, "vault.db")
		badCredentials := `CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL UNIQUE,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0 CHECK (apply_to_http IN (0, 1)),
  updated_at INTEGER NOT NULL
)`
		createRawDB(t, path, createVaultMetaSQL, badCredentials, createCredentialHostsSQL,
			`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`)
		if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("non-STRICT table accepted")
		}
	})
	t.Run("missing unique dummy", func(t *testing.T) {
		path := testDBPath(t, "vault.db")
		badCredentials := `CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0 CHECK (apply_to_http IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT`
		createRawDB(t, path, createVaultMetaSQL, badCredentials, createCredentialHostsSQL,
			`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`)
		if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("missing unique dummy accepted")
		}
	})
	t.Run("missing check", func(t *testing.T) {
		path := testDBPath(t, "vault.db")
		badCredentials := `CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL UNIQUE,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT`
		createRawDB(t, path, createVaultMetaSQL, badCredentials, createCredentialHostsSQL,
			`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`)
		if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("missing CHECK constraint accepted")
		}
	})
	t.Run("missing foreign key", func(t *testing.T) {
		path := testDBPath(t, "vault.db")
		badHosts := `CREATE TABLE credential_hosts (
  credential TEXT NOT NULL,
  suffix TEXT NOT NULL,
  PRIMARY KEY (credential, suffix)
) STRICT`
		createRawDB(t, path, createVaultMetaSQL, createCredentialsSQL, badHosts,
			`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`)
		if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("missing foreign key accepted")
		}
	})
	t.Run("invalid stored rows", func(t *testing.T) {
		validDummy, err := NewDummy()
		if err != nil {
			t.Fatal(err)
		}
		cases := []struct {
			name string
			sql  []string
		}{
			{
				name: "invalid dummy",
				sql: []string{
					`INSERT INTO credentials VALUES ('c','s','bbv1_bad','[]','[]',0,0,0)`,
				},
			},
			{
				name: "invalid host suffix",
				sql: []string{
					`INSERT INTO credentials VALUES ('c','s','` + validDummy + `','[]','[]',0,0,0)`,
					`INSERT INTO credential_hosts VALUES ('c','bad host')`,
				},
			},
			{
				name: "orphan host",
				sql: []string{
					`INSERT INTO credential_hosts VALUES ('ghost','example.com')`,
				},
			},
			{
				name: "bad path json",
				sql: []string{
					`INSERT INTO credentials VALUES ('c','s','` + validDummy + `','not-json','[]',0,0,0)`,
				},
			},
			{
				name: "bad placement json",
				sql: []string{
					`INSERT INTO credentials VALUES ('c','s','` + validDummy + `','[]','[1]',0,0,0)`,
				},
			},
			{
				name: "newline secret with header placement",
				sql: []string{
					`INSERT INTO credentials VALUES ('c','line1` + "\n" + `line2','` + validDummy + `','[]','["header:X-Test"]',0,0,0)`,
				},
			},
			{
				name: "missing version",
				sql: []string{
					`DELETE FROM vault_meta`,
				},
			},
			{
				name: "unknown meta key",
				sql: []string{
					`INSERT INTO vault_meta VALUES ('other',1)`,
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				path := testDBPath(t, "vault.db")
				stmts := append(append([]string{}, validCredentialSchema...), tc.sql...)
				createRawDB(t, path, stmts...)
				if _, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true}); err == nil {
					t.Fatalf("OpenStore accepted %s", tc.name)
				}
			})
		}
	})
}
