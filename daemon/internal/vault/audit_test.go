package vault

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"sync"
	"syscall"
	"testing"
	"time"
)

type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *testClock) Set(t time.Time) {
	c.mu.Lock()
	c.t = t
	c.mu.Unlock()
}

func auditPragmaInt(t *testing.T, store *AuditStore, pragma string) int {
	t.Helper()
	var value int
	if err := store.db.QueryRow("PRAGMA " + pragma).Scan(&value); err != nil {
		t.Fatalf("PRAGMA %s: %v", pragma, err)
	}
	return value
}

func auditPragmaString(t *testing.T, store *AuditStore, pragma string) string {
	t.Helper()
	var value string
	if err := store.db.QueryRow("PRAGMA " + pragma).Scan(&value); err != nil {
		t.Fatalf("PRAGMA %s: %v", pragma, err)
	}
	return value
}

func checkAuditFileModes(t *testing.T, path string) {
	t.Helper()
	for _, p := range []string{path, path + "-journal", path + "-wal", path + "-shm"} {
		info, err := os.Stat(p)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		if !info.Mode().IsRegular() {
			t.Fatalf("%s is not a regular file", p)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %o, want 0600", p, info.Mode().Perm())
		}
	}
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAuditStoreOpenWALAndPermissions(t *testing.T) {
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)

	path := testDBPath(t, "vault-audit.db")
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("OpenAuditStore: %v", err)
	}
	if mode := auditPragmaString(t, store, "journal_mode"); mode != "wal" {
		t.Fatalf("journal_mode = %q", mode)
	}
	if sync := auditPragmaInt(t, store, "synchronous"); sync != 1 {
		t.Fatalf("synchronous = %d", sync)
	}
	if busy := auditPragmaInt(t, store, "busy_timeout"); busy != sqliteBusyTimeout {
		t.Fatalf("busy_timeout = %d", busy)
	}
	checkAuditFileModes(t, path)

	now := time.Unix(1700000000, 0)
	if _, err := store.UpsertEvents([]AuditEvent{{Credential: "api", Host: "example.com"}}, now); err != nil {
		t.Fatal(err)
	}
	checkAuditFileModes(t, path)
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	checkAuditFileModes(t, path)

	store, err = OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	hosts, err := store.Hosts()
	if err != nil || len(hosts) != 1 || hosts[0] != "example.com" {
		t.Fatalf("hosts after reopen = %v, %v", hosts, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true}); err == nil {
		t.Fatal("OpenAuditStore accepted mode 0644")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 {
		if _, err := OpenAuditStore(path, AuditOptions{}); err == nil {
			t.Fatal("default owner check accepted non-root audit database")
		}
		reopened, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatalf("SkipOwnerCheck rejected non-root audit database: %v", err)
		}
		if err := reopened.Close(); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("migrate credential-host primary key schema to append-only", func(t *testing.T) {
		migPath := testDBPath(t, "cred-host-audit.db")
		createRawDB(t, migPath,
			`CREATE TABLE audit_hosts (credential TEXT NOT NULL, host TEXT NOT NULL, last_seen_at INTEGER NOT NULL, PRIMARY KEY (credential, host)) STRICT`,
			`CREATE INDEX audit_hosts_last_seen_at ON audit_hosts(last_seen_at)`,
			`INSERT INTO audit_hosts (credential, host, last_seen_at) VALUES ('openai', 'api.openai.com', 1700000000)`)
		migStore, err := OpenAuditStore(migPath, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatalf("OpenAuditStore cred-host migrate failed: %v", err)
		}
		defer migStore.Close()
		if _, err := migStore.UpsertEvents([]AuditEvent{{Credential: "openai", Host: "api.openai.com"}}, time.Unix(1700000120, 0)); err != nil {
			t.Fatalf("UpsertEvents after migration: %v", err)
		}
		entries, err := migStore.HostEntries()
		if err != nil || len(entries) != 2 || entries[0].LastSeenAt != 1700000120 || entries[1].LastSeenAt != 1700000000 {
			t.Fatalf("entries after migration = %v, %v", entries, err)
		}
	})
	t.Run("non strict schema", func(t *testing.T) {
		badPath := testDBPath(t, "bad-audit.db")
		createRawDB(t, badPath,
			`CREATE TABLE audit_hosts (id INTEGER PRIMARY KEY, credential TEXT NOT NULL, host TEXT NOT NULL, last_seen_at INTEGER NOT NULL)`,
			createAuditIndexSQL)
		if _, err := OpenAuditStore(badPath, AuditOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("OpenAuditStore accepted non-STRICT audit_hosts")
		}
	})
	t.Run("migrate legacy host-only schema", func(t *testing.T) {
		migPath := testDBPath(t, "legacy-audit.db")
		createRawDB(t, migPath,
			`CREATE TABLE audit_hosts (host TEXT PRIMARY KEY, last_seen_at INTEGER NOT NULL) STRICT`,
			`CREATE INDEX audit_hosts_last_seen_at ON audit_hosts(last_seen_at)`,
			`INSERT INTO audit_hosts (host, last_seen_at) VALUES ('orphan.example.com', 1700000000)`)
		migStore, err := OpenAuditStore(migPath, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatalf("OpenAuditStore legacy migrate failed: %v", err)
		}
		defer migStore.Close()
		entries, err := migStore.HostEntries()
		if err != nil || len(entries) != 0 {
			t.Fatalf("expected unassociated legacy rows dropped, got %v, %v", entries, err)
		}
		if _, err := migStore.UpsertEvents([]AuditEvent{{Credential: "openai", Host: "api.openai.com"}}, time.Unix(1700000100, 0)); err != nil {
			t.Fatalf("UpsertEvents after migration: %v", err)
		}
		entries, err = migStore.HostEntries()
		if err != nil || len(entries) != 1 || entries[0].Credential != "openai" || entries[0].Host != "api.openai.com" {
			t.Fatalf("entries after migration = %v, %v", entries, err)
		}
	})
	t.Run("missing index", func(t *testing.T) {
		badPath := testDBPath(t, "bad-audit.db")
		createRawDB(t, badPath, createAuditHostsSQL)
		if _, err := OpenAuditStore(badPath, AuditOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("OpenAuditStore accepted missing audit index")
		}
	})
	t.Run("symlink", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "target.db")
		if err := os.WriteFile(target, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "audit.db")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenAuditStore(link, AuditOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("OpenAuditStore followed symlink")
		}
	})
	t.Run("adversarial companions directory fifo and post-close", func(t *testing.T) {
		basePath := testDBPath(t, "adv-audit.db")
		st, err := OpenAuditStore(basePath, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}
		// Post-close errors on AuditStore.
		if _, err := st.UpsertEvents([]AuditEvent{{Credential: "api", Host: "a.example.com"}}, time.Unix(1700000000, 0)); err == nil {
			t.Fatal("UpsertEvents after Close succeeded")
		}
		if _, err := st.Hosts(); err == nil {
			t.Fatal("Hosts after Close succeeded")
		}
		if _, err := st.HostEntries(); err == nil {
			t.Fatal("HostEntries after Close succeeded")
		}
		if _, err := st.Count(); err == nil {
			t.Fatal("Count after Close succeeded")
		}
		if err := st.ClearHosts(); err == nil {
			t.Fatal("ClearHosts after Close succeeded")
		}
		if err := st.RollingCleanup(time.Unix(1700000000, 0)); err == nil {
			t.Fatal("RollingCleanup after Close succeeded")
		}
		if err := st.ForceCleanup(); err == nil {
			t.Fatal("ForceCleanup after Close succeeded")
		}

		for _, suffix := range []string{"-journal", "-wal", "-shm"} {
			comp := basePath + suffix
			if err := os.WriteFile(comp, []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(comp, 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := OpenAuditStore(basePath, AuditOptions{SkipOwnerCheck: true}); err == nil {
				t.Fatalf("OpenAuditStore accepted %s with mode 0644", suffix)
			}
			if err := os.Remove(comp); err != nil {
				t.Fatal(err)
			}

			symTarget := filepath.Join(filepath.Dir(basePath), "sym"+suffix)
			if err := os.WriteFile(symTarget, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(symTarget, comp); err != nil {
				t.Fatal(err)
			}
			if _, err := OpenAuditStore(basePath, AuditOptions{SkipOwnerCheck: true}); err == nil {
				t.Fatalf("OpenAuditStore accepted symlinked %s", suffix)
			}
			if err := os.Remove(comp); err != nil {
				t.Fatal(err)
			}

			orphan := testDBPath(t, "orphan-audit"+suffix+".db")
			if err := os.WriteFile(orphan+suffix, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := OpenAuditStore(orphan, AuditOptions{SkipOwnerCheck: true}); err == nil {
				t.Fatalf("OpenAuditStore accepted orphan %s", suffix)
			}
		}

		dirPath := testDBPath(t, "audit-dir.db")
		if err := os.Mkdir(dirPath, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenAuditStore(dirPath, AuditOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("OpenAuditStore accepted directory")
		}

		fifoPath := testDBPath(t, "audit-fifo.db")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenAuditStore(fifoPath, AuditOptions{SkipOwnerCheck: true}); err == nil {
			t.Fatal("OpenAuditStore accepted FIFO")
		}
	})
}

func TestAuditStoreUpsertHostsUniqueAndSorted(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	now1 := time.Unix(1700000000, 0)
	total, err := store.UpsertEvents([]AuditEvent{
		{Credential: "api", Host: "B.example.com."},
		{Credential: "api", Host: "a.example.com"},
		{Credential: "api", Host: "b.example.com"},
		{Credential: "api", Host: "A.EXAMPLE.com:443"},
	}, now1)
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 {
		t.Fatalf("total = %d, want 2", total)
	}
	hosts, err := store.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"a.example.com", "b.example.com"}
	if fmt.Sprint(hosts) != fmt.Sprint(want) {
		t.Fatalf("Hosts = %v, want %v", hosts, want)
	}
	var ts int64
	if err := store.db.QueryRow(`SELECT last_seen_at FROM audit_hosts WHERE credential = ? AND host = ?`, "api", "a.example.com").Scan(&ts); err != nil {
		t.Fatal(err)
	}
	if ts != now1.Unix() {
		t.Fatalf("a timestamp = %d", ts)
	}
	now2 := time.Unix(1700000300, 0)
	if total, err = store.UpsertEvents([]AuditEvent{{Credential: "api", Host: "b.example.com"}}, now2); err != nil || total != 3 {
		t.Fatalf("second append = %d, %v", total, err)
	}
	if err := store.db.QueryRow(`SELECT last_seen_at FROM audit_hosts WHERE credential = ? AND host = ? ORDER BY id DESC LIMIT 1`, "api", "b.example.com").Scan(&ts); err != nil {
		t.Fatal(err)
	}
	if ts != now2.Unix() {
		t.Fatalf("b latest timestamp = %d", ts)
	}
	if err := store.db.QueryRow(`SELECT last_seen_at FROM audit_hosts WHERE credential = ? AND host = ? ORDER BY id DESC LIMIT 1`, "api", "a.example.com").Scan(&ts); err != nil {
		t.Fatal(err)
	}
	if ts != now1.Unix() {
		t.Fatalf("a timestamp changed to %d", ts)
	}
	if _, err := store.UpsertEvents([]AuditEvent{{Credential: "api", Host: "good.example.com"}, {Credential: "api", Host: "bad host"}}, now2); err == nil {
		t.Fatal("invalid host accepted")
	}
	if _, err := store.UpsertEvents([]AuditEvent{{Credential: "", Host: "good.example.com"}}, now2); err == nil {
		t.Fatal("empty credential accepted")
	}
	if count, err := store.Count(); err != nil || count != 3 {
		t.Fatalf("invalid batch partially wrote: count=%d, %v", count, err)
	}
}

func testAuditEvents(hosts []string) []AuditEvent {
	out := make([]AuditEvent, len(hosts))
	for i, h := range hosts {
		out[i] = AuditEvent{Credential: "api", Host: h}
	}
	return out
}

func TestAuditStoreRollingCleanup(t *testing.T) {
	t.Run("24 hours", func(t *testing.T) {
		path := testDBPath(t, "vault-audit.db")
		store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		base := time.Unix(1700000000, 0)
		if _, err := store.UpsertEvents(testAuditEvents([]string{"old.example.com"}), base.Add(-time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, err := store.UpsertEvents(testAuditEvents([]string{"edge.example.com"}), base); err != nil {
			t.Fatal(err)
		}
		if _, err := store.UpsertEvents(testAuditEvents([]string{"recent.example.com"}), base.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := store.RollingCleanup(base.Add(24 * time.Hour)); err != nil {
			t.Fatal(err)
		}
		hosts, err := store.Hosts()
		if err != nil {
			t.Fatal(err)
		}
		want := []string{"edge.example.com", "recent.example.com"}
		if fmt.Sprint(hosts) != fmt.Sprint(want) {
			t.Fatalf("Hosts = %v, want %v", hosts, want)
		}
	})

	t.Run("50000 rows", func(t *testing.T) {
		path := testDBPath(t, "vault-audit.db")
		store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		tOld := time.Unix(1700000000, 0)
		tNew := tOld.Add(time.Hour)
		oldHosts := make([]string, 10)
		for i := range oldHosts {
			oldHosts[i] = fmt.Sprintf("old-%02d.example.com", i)
		}
		if total, err := store.UpsertEvents(testAuditEvents(oldHosts), tOld); err != nil || total != 10 {
			t.Fatalf("old upsert = %d, %v", total, err)
		}
		newHosts := make([]string, 50000)
		for i := range newHosts {
			newHosts[i] = fmt.Sprintf("new-%05d.example.com", i)
		}
		if total, err := store.UpsertEvents(testAuditEvents(newHosts), tNew); err != nil || total != 50010 {
			t.Fatalf("new upsert = %d, %v", total, err)
		}
		cleanupNow := tNew.Add(time.Hour)
		if err := store.RollingCleanup(cleanupNow); err != nil {
			t.Fatalf("RollingCleanup: %v", err)
		}
		count, err := store.Count()
		if err != nil || count != 50000 {
			t.Fatalf("count after trim = %d, %v", count, err)
		}
		hosts, err := store.Hosts()
		if err != nil {
			t.Fatal(err)
		}
		if len(hosts) != 50000 || !sort.StringsAreSorted(hosts) {
			t.Fatalf("hosts len=%d sorted=%v", len(hosts), sort.StringsAreSorted(hosts))
		}
		if hosts[0] != "new-00000.example.com" || hosts[len(hosts)-1] != "new-49999.example.com" {
			t.Fatalf("unexpected host range: first=%q last=%q", hosts[0], hosts[len(hosts)-1])
		}
		oldSet := make(map[string]struct{}, len(oldHosts))
		for _, h := range oldHosts {
			oldSet[h] = struct{}{}
		}
		for _, h := range hosts {
			if _, ok := oldSet[h]; ok {
				t.Fatalf("old host %q survived trim", h)
			}
		}
	})
}

func TestAuditStoreForceCleanupAndVacuum(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	tOld := time.Unix(1700000000, 0)
	tNew := tOld.Add(time.Hour)
	oldHosts := make([]string, 60000)
	for i := range oldHosts {
		oldHosts[i] = fmt.Sprintf("old-%05d.example.com", i)
	}
	if total, err := store.UpsertEvents(testAuditEvents(oldHosts), tOld); err != nil || total != 60000 {
		t.Fatalf("old upsert = %d, %v", total, err)
	}
	newHosts := make([]string, 50000)
	for i := range newHosts {
		newHosts[i] = fmt.Sprintf("new-%05d.example.com", i)
	}
	if total, err := store.UpsertEvents(testAuditEvents(newHosts), tNew); err != nil || total != 110000 {
		t.Fatalf("new upsert = %d, %v", total, err)
	}
	if err := store.ForceCleanup(); err != nil {
		t.Fatalf("ForceCleanup: %v", err)
	}
	count, err := store.Count()
	if err != nil || count != 50000 {
		t.Fatalf("count after ForceCleanup = %d, %v", count, err)
	}
	hosts, err := store.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if hosts[0] != "new-00000.example.com" || hosts[len(hosts)-1] != "new-49999.example.com" {
		t.Fatalf("unexpected retained hosts: first=%q last=%q", hosts[0], hosts[len(hosts)-1])
	}
	var freelist int
	if err := store.db.QueryRow("PRAGMA freelist_count").Scan(&freelist); err != nil {
		t.Fatal(err)
	}
	if freelist != 0 {
		t.Fatalf("freelist_count after VACUUM = %d", freelist)
	}
	if mode := auditPragmaString(t, store, "journal_mode"); mode != "wal" {
		t.Fatalf("journal_mode after VACUUM = %q", mode)
	}
	checkAuditFileModes(t, path)
	info, err := os.Stat(path + "-wal")
	if err == nil && info.Size() != 0 {
		t.Fatalf("-wal size after checkpoint = %d", info.Size())
	}
}

func TestAuditStoreClearHostsTruncatesWAL(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	oldUmask := syscall.Umask(0o002)
	defer syscall.Umask(oldUmask)
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	hosts := make([]string, 2000)
	for i := range hosts {
		hosts[i] = fmt.Sprintf("h%05d.example.com", i)
	}
	if _, err := store.UpsertEvents(testAuditEvents(hosts), time.Unix(1700000000, 0)); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path + "-wal")
	if err != nil {
		t.Fatalf("stat wal before clear: %v", err)
	}
	if info.Size() == 0 {
		t.Fatal("expected non-empty WAL before clear")
	}
	if err := store.ClearHosts(); err != nil {
		t.Fatalf("ClearHosts: %v", err)
	}
	got, err := store.Hosts()
	if err != nil || len(got) != 0 {
		t.Fatalf("hosts after clear = %v, %v", got, err)
	}
	if count, err := store.Count(); err != nil || count != 0 {
		t.Fatalf("count after clear = %d, %v", count, err)
	}
	info, err = os.Stat(path + "-wal")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err == nil && info.Size() != 0 {
		t.Fatalf("-wal size after ClearHosts = %d", info.Size())
	}
	checkAuditFileModes(t, path)
}

func TestAuditLogThresholdForceCleanup(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	oldHosts := make([]string, 100000)
	for i := range oldHosts {
		oldHosts[i] = fmt.Sprintf("h%06d.example.com", i)
	}
	if err := log.Report(testAuditEvents(oldHosts)); err != nil {
		t.Fatalf("first Report: %v", err)
	}
	if !log.Accepting() {
		t.Fatal("not accepting after 100000 rows")
	}
	clock.Set(time.Unix(1700003600, 0))
	if err := log.Report(testAuditEvents([]string{"newest.example.com", "second.example.com"})); err != nil {
		t.Fatalf("threshold Report: %v", err)
	}
	waitFor(t, 10*time.Second, "forced cleanup completion", func() bool {
		count, err := log.store.Count()
		return err == nil && log.Accepting() && count == 50000
	})
	status := log.Status()
	if status.LastCleanupError != "" || status.RetryScheduled || !status.Accepting {
		t.Fatalf("status after cleanup = %+v", status)
	}
	hosts, err := log.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	found := make(map[string]bool, 2)
	for _, h := range hosts {
		if h == "newest.example.com" || h == "second.example.com" {
			found[h] = true
		}
	}
	if len(hosts) != 50000 || !found["newest.example.com"] || !found["second.example.com"] {
		t.Fatalf("retained hosts len=%d found=%v", len(hosts), found)
	}
	var freelist int
	if err := log.store.db.QueryRow("PRAGMA freelist_count").Scan(&freelist); err != nil {
		t.Fatal(err)
	}
	if freelist != 0 {
		t.Fatalf("freelist_count after VACUUM = %d", freelist)
	}
	if err := log.Report(testAuditEvents([]string{"later.example.com"})); err != nil {
		t.Fatalf("Report after resume: %v", err)
	}
	if count, err := log.store.Count(); err != nil || count != 50001 {
		t.Fatalf("count after resume report = %d, %v", count, err)
	}
}

func TestAuditLogStartupRecovery(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	store, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	hosts := make([]string, 100001)
	for i := range hosts {
		hosts[i] = fmt.Sprintf("s%06d.example.com", i)
	}
	if total, err := store.UpsertEvents(testAuditEvents(hosts), time.Unix(1700000000, 0)); err != nil || total != 100001 {
		t.Fatalf("seed = %d, %v", total, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	if !log.Accepting() {
		t.Fatalf("startup left writes paused: %+v", log.Status())
	}
	count, err := log.store.Count()
	if err != nil || count != 50000 {
		t.Fatalf("count after startup recovery = %d, %v", count, err)
	}
	if err := log.Report(testAuditEvents([]string{"afterstartup.example.com"})); err != nil {
		t.Fatalf("Report after startup recovery: %v", err)
	}
}

func TestAuditLogCleanupFailurePausesAndRetries(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	hosts := make([]string, 100000)
	for i := range hosts {
		hosts[i] = fmt.Sprintf("h%06d.example.com", i)
	}
	if err := log.Report(testAuditEvents(hosts)); err != nil {
		t.Fatalf("seed Report: %v", err)
	}

	reader, err := sql.Open("sqlite", sqliteDSN(path, nil))
	if err != nil {
		t.Fatal(err)
	}
	reader.SetMaxOpenConns(1)
	readTx, err := reader.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var seeded int64
	if err := readTx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	if seeded != 100000 {
		t.Fatalf("reader saw %d rows", seeded)
	}
	closeReader := func() {
		if readTx != nil {
			readTx.Rollback()
			readTx = nil
		}
		if reader != nil {
			reader.Close()
			reader = nil
		}
	}
	defer closeReader()

	clock.Set(time.Unix(1700003600, 0))
	if err := log.Report(testAuditEvents([]string{"trigger.example.com"})); err != nil {
		t.Fatalf("threshold Report: %v", err)
	}
	if log.Accepting() {
		t.Fatal("audit writes still enabled after crossing the cleanup threshold")
	}
	// Each attempt runs VACUUM before the WAL checkpoint can wait on the reader.
	const cleanupTimeout = time.Minute
	var status AuditStatus
	waitFor(t, cleanupTimeout, "cleanup failure state", func() bool {
		status = log.Status()
		if status.Accepting {
			t.Fatalf("audit writes resumed while the reader still held its transaction: %+v", status)
		}
		return status.LastCleanupError != ""
	})
	if !status.RetryScheduled {
		t.Fatalf("cleanup failure did not schedule a retry: %+v", status)
	}
	if err := log.Report(testAuditEvents([]string{"rejected.example.com"})); !errors.Is(err, ErrAuditPaused) {
		t.Fatalf("Report while paused = %v, want ErrAuditPaused", err)
	}
	hostsBefore, err := log.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range hostsBefore {
		if h == "rejected.example.com" {
			t.Fatal("paused Report was written")
		}
	}
	closeReader()
	waitFor(t, cleanupTimeout, "cleanup retry success", func() bool {
		status = log.Status()
		return status.Accepting
	})
	if status.LastCleanupError != "" || status.RetryScheduled {
		t.Fatalf("status after retry = %+v", status)
	}
	count, err := log.store.Count()
	if err != nil {
		t.Fatal(err)
	}
	if count != 50000 {
		t.Fatalf("rows after retry = %d, want 50000", count)
	}
	hostsAfter, err := log.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if len(hostsAfter) != 50000 {
		t.Fatalf("hosts after retry = %d", len(hostsAfter))
	}
	hasTrigger := false
	hasRejected := false
	for _, h := range hostsAfter {
		switch h {
		case "trigger.example.com":
			hasTrigger = true
		case "rejected.example.com":
			hasRejected = true
		}
	}
	if !hasTrigger || hasRejected {
		t.Fatalf("trigger=%v rejected=%v", hasTrigger, hasRejected)
	}
	if err := log.Report(testAuditEvents([]string{"after.example.com"})); err != nil {
		t.Fatalf("Report after recovery: %v", err)
	}
	checkAuditFileModes(t, path)
}

func TestAuditLogPeriodicRollingCleanupAndClearHosts(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: 10 * time.Millisecond,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	if err := log.Report(testAuditEvents([]string{"old.example.com"})); err != nil {
		t.Fatal(err)
	}
	hosts, err := log.Hosts()
	if err != nil || len(hosts) != 1 {
		t.Fatalf("hosts = %v, %v", hosts, err)
	}
	clock.Set(time.Unix(1700100000, 0))
	waitFor(t, 5*time.Second, "periodic rolling cleanup", func() bool {
		hosts, err := log.Hosts()
		return err == nil && len(hosts) == 0
	})
	data := testAuditEvents([]string{"a.example.com", "b.example.com"})
	if err := log.Report(data); err != nil {
		t.Fatal(err)
	}
	hosts, err = log.Hosts()
	if err != nil || len(hosts) != 2 {
		t.Fatalf("hosts before clear = %v, %v", hosts, err)
	}
	if err := log.ClearHosts(); err != nil {
		t.Fatalf("ClearHosts: %v", err)
	}
	hosts, err = log.Hosts()
	if err != nil || len(hosts) != 0 {
		t.Fatalf("hosts after clear = %v, %v", hosts, err)
	}
	if !log.Accepting() {
		t.Fatal("not accepting after ClearHosts")
	}
	checkAuditFileModes(t, path)
}

func TestAuditLogClearHostsSucceedsWhenTruncateFails(t *testing.T) {
	path := testDBPath(t, "vault-audit.db")
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	if err := log.Report(testAuditEvents([]string{"before.example.com"})); err != nil {
		t.Fatal(err)
	}

	reader, err := sql.Open("sqlite", sqliteDSN(path, nil))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	tx, err := reader.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&count); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}

	err = log.ClearHosts()
	_ = tx.Rollback()
	if err != nil {
		t.Fatalf("ClearHosts with blocked WAL truncate = %v, want nil", err)
	}
	hosts, err := log.Hosts()
	if err != nil || len(hosts) != 0 {
		t.Fatalf("hosts after clear = %v, %v", hosts, err)
	}
	if !log.Accepting() {
		t.Fatal("AuditLog not accepting after ClearHosts")
	}
	if err := log.Report(testAuditEvents([]string{"after.example.com"})); err != nil {
		t.Fatalf("Report after ClearHosts: %v", err)
	}
}

func TestAuditLogHostEntriesAndPostCloseErrors(t *testing.T) {
	path := testDBPath(t, "vault-audit-entries.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := log.Report([]AuditEvent{{Credential: "github", Host: "api.github.com"}}); err != nil {
		t.Fatal(err)
	}
	clock.Set(time.Unix(1700000060, 0))
	if err := log.Report([]AuditEvent{{Credential: "openai", Host: "api.openai.com"}}); err != nil {
		t.Fatal(err)
	}
	entries, err := log.HostEntries()
	if err != nil {
		t.Fatalf("AuditLog.HostEntries: %v", err)
	}
	if len(entries) != 2 ||
		entries[0] != (HostEntry{Credential: "openai", Host: "api.openai.com", LastSeenAt: 1700000060}) ||
		entries[1] != (HostEntry{Credential: "github", Host: "api.github.com", LastSeenAt: 1700000000}) {
		t.Fatalf("HostEntries = %+v", entries)
	}
	if err := log.ClearHosts(); err != nil {
		t.Fatal(err)
	}
	if entries, err := log.HostEntries(); err != nil || len(entries) != 0 {
		t.Fatalf("HostEntries after clear = %+v, %v", entries, err)
	}
	if err := log.Close(); err != nil {
		t.Fatal(err)
	}
	if err := log.Report([]AuditEvent{{Credential: "a", Host: "a.example.com"}}); !errors.Is(err, ErrAuditClosed) {
		t.Fatalf("Report after Close = %v, want ErrAuditClosed", err)
	}
	if err := log.ClearHosts(); !errors.Is(err, ErrAuditClosed) {
		t.Fatalf("ClearHosts after Close = %v, want ErrAuditClosed", err)
	}
}

func TestAuditLogInitialCleanupFailurePendingRetry(t *testing.T) {
	path := testDBPath(t, "vault-audit-init-retry.db")
	now := time.Unix(1700000000, 0)

	seed, err := OpenAuditStore(path, AuditOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := seed.UpsertEvents(testAuditEvents([]string{"seed.example.com"}), now); err != nil {
		_ = seed.Close()
		t.Fatal(err)
	}

	// Hold an open SQLite read transaction on the WAL before closing seed so
	// OpenAuditLog's initial RollingCleanup fails PRAGMA wal_checkpoint(TRUNCATE).
	reader, err := sql.Open("sqlite", sqliteDSN(path, nil))
	if err != nil {
		_ = seed.Close()
		t.Fatal(err)
	}
	defer reader.Close()
	tx, err := reader.Begin()
	if err != nil {
		_ = seed.Close()
		t.Fatal(err)
	}
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&count); err != nil {
		_ = tx.Rollback()
		_ = seed.Close()
		t.Fatal(err)
	}
	if err := seed.Close(); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}

	log, err := OpenAuditLog(path, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return now },
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		_ = tx.Rollback()
		t.Fatalf("OpenAuditLog with blocked initial cleanup: %v", err)
	}
	defer log.Close()

	st := log.Status()
	if st.Accepting || !st.RetryScheduled || st.LastCleanupError == "" {
		_ = tx.Rollback()
		t.Fatalf("initial status = %+v, want accepting=false retryScheduled=true non-empty error", st)
	}
	if err := log.Report(testAuditEvents([]string{"paused.example.com"})); !errors.Is(err, ErrAuditPaused) {
		_ = tx.Rollback()
		t.Fatalf("Report while initial cleanup pending = %v, want ErrAuditPaused", err)
	}

	_ = tx.Rollback()
	_ = reader.Close()

	waitFor(t, 5*time.Second, "initial cleanup retry recovery", func() bool {
		s := log.Status()
		return s.Accepting && !s.RetryScheduled && s.LastCleanupError == ""
	})
	if err := log.Report(testAuditEvents([]string{"recovered.example.com"})); err != nil {
		t.Fatalf("Report after initial cleanup retry: %v", err)
	}
	hosts, err := log.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(hosts, []string{"recovered.example.com", "seed.example.com"}) {
		t.Fatalf("hosts after recovery = %v", hosts)
	}
}
