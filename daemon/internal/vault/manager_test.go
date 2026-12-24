package vault

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestManagerCRUDAndSync(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	fixedNow := time.Unix(1700000000, 0)
	var (
		mu        sync.Mutex
		synced    []int64
		removed   []string
		removeVer []int64
	)
	m, err := NewManager(store, ManagerOptions{
		Now: func() time.Time { return fixedNow },
		Sync: func(ctx context.Context, snap *Snapshot) error {
			if _, ok := ctx.Deadline(); !ok {
				t.Error("sync callback has no deadline")
			}
			mu.Lock()
			defer mu.Unlock()
			synced = append(synced, snap.Version())
			for _, cred := range snap.Credentials() {
				if cred.Name == "alpha" && cred.Secret == "" {
					t.Error("sync snapshot lost alpha secret")
				}
			}
			return nil
		},
		OnRemove: func(name string, version int64) {
			mu.Lock()
			defer mu.Unlock()
			removed = append(removed, name)
			removeVer = append(removeVer, version)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := m.AddWithOptions("alpha", "secret-1", []string{"api.example.com"}, []string{"/api"}, []string{"header:Authorization"}, true, false)
	if err != nil {
		t.Fatalf("Add alpha: %v", err)
	}
	if result.Version != 1 || !result.Synced || result.SyncErr != nil {
		t.Fatalf("Add alpha result = %+v", result)
	}
	if m.Version() != 1 {
		t.Fatalf("Version = %d", m.Version())
	}
	alpha, err := m.Get("alpha", false)
	if err != nil || alpha.Secret != "" || alpha.Name != "alpha" || !alpha.ApplyToHTTP {
		t.Fatalf("Get hidden = %+v, %v", alpha, err)
	}
	alpha, err = m.Get("alpha", true)
	if err != nil || alpha.Secret != "secret-1" {
		t.Fatalf("Get reveal = %+v, %v", alpha, err)
	}
	list := m.List()
	if len(list) != 1 || list[0].Secret != "" || list[0].Dummy != alpha.Dummy {
		t.Fatalf("List = %+v", list)
	}
	oldSnap := m.Snapshot()
	if oldSnap.Version() != 1 {
		t.Fatalf("snapshot version = %d", oldSnap.Version())
	}

	result, err = m.AddWithOptions("beta", "secret-2", nil, nil, []string{"body"}, false, false)
	if err != nil || result.Version != 2 || !result.Synced {
		t.Fatalf("Add beta = %+v, %v", result, err)
	}
	beta1, _ := m.Get("beta", true)
	result, err = m.UpdateFieldsWithOptions("alpha", ptr([]string(nil)), ptr([]string(nil)), ptr([]string(nil)), ptr(false), nil)
	if err != nil || result.Version != 3 || !result.Synced {
		t.Fatalf("Update alpha = %+v, %v", result, err)
	}
	alpha, _ = m.Get("alpha", true)
	if len(alpha.Hosts) != 0 || len(alpha.PathPrefixes) != 0 || len(alpha.Placements) != 0 || alpha.ApplyToHTTP || alpha.Secret != "secret-1" {
		t.Fatalf("updated alpha = %+v", alpha)
	}
	result, err = m.Rotate("beta", "secret-2-new")
	if err != nil || result.Version != 4 || !result.Synced {
		t.Fatalf("Rotate beta = %+v, %v", result, err)
	}
	beta2, _ := m.Get("beta", true)
	if beta2.Dummy != beta1.Dummy || beta2.Secret != "secret-2-new" {
		t.Fatalf("rotated beta = %+v", beta2)
	}

	oldAlpha, ok := oldSnap.Lookup("alpha")
	if !ok || oldAlpha.Secret != "secret-1" || len(oldAlpha.Hosts) != 1 {
		t.Fatalf("old snapshot mutated: %+v", oldAlpha)
	}
	if _, ok := oldSnap.Lookup("beta"); ok {
		t.Fatal("old snapshot unexpectedly contains beta")
	}

	status := m.Status()
	if status.Version != 4 || status.VaultVersion != 4 || !status.Synced || status.LastSyncError != "" {
		t.Fatalf("Status after rotate = %+v", status)
	}

	result, err = m.Remove("alpha")
	if err != nil || result.Version != 5 || !result.Synced {
		t.Fatalf("Remove alpha = %+v, %v", result, err)
	}
	mu.Lock()
	if len(removed) != 1 || removed[0] != "alpha" || removeVer[0] != 5 {
		mu.Unlock()
		t.Fatalf("OnRemove calls = %v %v", removed, removeVer)
	}
	if len(synced) != 5 || synced[len(synced)-1] != 5 || synced[0] != 1 {
		mu.Unlock()
		t.Fatalf("Sync calls = %v", synced)
	}
	mu.Unlock()
	if _, err := m.Get("alpha", true); err == nil {
		t.Fatal("removed credential still found")
	}
	list = m.List()
	if len(list) != 1 || list[0].Name != "beta" {
		t.Fatalf("List after remove = %+v", list)
	}
	if err := m.Close(); err != nil {
		t.Fatalf("Manager.Close: %v", err)
	}

	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	m, err = NewManager(store, ManagerOptions{Now: func() time.Time { return fixedNow }})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if m.Version() != 5 {
		t.Fatalf("reopened version = %d", m.Version())
	}
	beta, err := m.Get("beta", true)
	if err != nil || beta.Secret != "secret-2-new" || beta.Dummy != beta1.Dummy {
		t.Fatalf("reopened beta = %+v, %v", beta, err)
	}
	status = m.Status()
	if status.Version != 5 || status.VaultVersion != 0 || status.Synced {
		t.Fatalf("reopened status = %+v", status)
	}
}

func TestManagerValidationFailuresAndSecretOmission(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	var syncCalls int
	m, err := NewManager(store, ManagerOptions{
		Now:  func() time.Time { return time.Unix(1700000000, 0) },
		Sync: func(context.Context, *Snapshot) error { syncCalls++; return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	base, err := m.AddWithOptions("base", "secret", nil, nil, nil, false, false)
	if err != nil || base.Version != 1 {
		t.Fatalf("Add base = %+v, %v", base, err)
	}
	snapBefore := m.Snapshot()
	syncBefore := syncCalls

	checkUnchanged := func(what string) {
		t.Helper()
		if m.Version() != 1 || syncCalls != syncBefore || m.Snapshot() != snapBefore {
			t.Fatalf("%s changed state: version=%d sync=%d", what, m.Version(), syncCalls)
		}
	}
	if _, err := m.AddWithOptions("base", "x", nil, nil, nil, false, false); err == nil {
		t.Fatal("duplicate add accepted")
	}
	checkUnchanged("duplicate add")
	if _, err := m.AddWithOptions("bad", "x", []string{"bad host"}, nil, nil, false, false); err == nil {
		t.Fatal("bad host accepted")
	}
	checkUnchanged("bad host")
	secret := "SUPERSECRET\nVALUE"
	if _, err := m.AddWithOptions("nlheader", secret, nil, nil, []string{"header:X-Test"}, false, false); err == nil {
		t.Fatal("newline secret header accepted")
	} else if strings.Contains(err.Error(), "SUPERSECRET") {
		t.Fatalf("error leaked secret: %v", err)
	}
	checkUnchanged("newline header")
	if _, err := m.UpdateFieldsWithOptions("missing", nil, nil, nil, nil, nil); err == nil {
		t.Fatal("update missing succeeded")
	}
	checkUnchanged("update missing")
	if _, err := m.Rotate("missing", "x"); err == nil {
		t.Fatal("rotate missing succeeded")
	}
	checkUnchanged("rotate missing")
	if _, err := m.Remove("missing"); err == nil {
		t.Fatal("remove missing succeeded")
	}
	checkUnchanged("remove missing")

	bodyNL, err := m.AddWithOptions("nlbody", "line1\nline2", nil, nil, []string{"body"}, false, false)
	if err != nil || bodyNL.Version != 2 {
		t.Fatalf("Add nlbody = %+v, %v", bodyNL, err)
	}
	_, err = m.UpdateFieldsWithOptions("nlbody", nil, nil, ptr([]string(nil)), nil, nil)
	if err == nil || strings.Contains(err.Error(), "line2") {
		t.Fatalf("Update nlbody to empty placements = %v", err)
	}
	if m.Version() != 2 {
		t.Fatalf("version after failed update = %d", m.Version())
	}
	_, err = m.Rotate("nlbody", "other\nline")
	if err != nil {
		t.Fatalf("Rotate nlbody body placement: %v", err)
	}
	if m.Version() != 3 {
		t.Fatalf("version after rotate = %d", m.Version())
	}
	hdr, err := m.AddWithOptions("hdr", "safe", nil, nil, []string{"header:X-Test"}, false, false)
	if err != nil || hdr.Version != 4 {
		t.Fatalf("Add hdr = %+v, %v", hdr, err)
	}
	if _, err := m.Rotate("hdr", "bad\nvalue"); err == nil {
		t.Fatal("rotate newline into header credential accepted")
	}
	if m.Version() != 4 {
		t.Fatalf("version after failed rotate = %d", m.Version())
	}
	if _, err := m.Get("missing", true); err == nil {
		t.Fatal("Get missing succeeded")
	}
}

func TestManagerSyncFailureTimeoutAndStatus(t *testing.T) {
	path := testDBPath(t, "vault.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	syncMode := "fail"
	var syncFn func(ctx context.Context, snap *Snapshot) error
	syncFn = func(ctx context.Context, snap *Snapshot) error {
		mu.Lock()
		mode := syncMode
		mu.Unlock()
		switch mode {
		case "fail":
			return errors.New("vault unavailable")
		case "ok":
			return nil
		default:
			return nil
		}
	}
	m, err := NewManager(store, ManagerOptions{
		Now:         func() time.Time { return time.Unix(1700000000, 0) },
		SyncTimeout: 40 * time.Millisecond,
		Sync:        func(ctx context.Context, snap *Snapshot) error { return syncFn(ctx, snap) },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	res, err := m.AddWithOptions("a", "s1", nil, nil, nil, false, false)
	if err != nil {
		t.Fatalf("Add with failing sync returned error: %v", err)
	}
	if res.Version != 1 || res.Synced || res.SyncErr == nil || res.SyncErrorText() == "" {
		t.Fatalf("failed sync result = %+v", res)
	}
	st := m.Status()
	if st.Version != 1 || st.VaultVersion != 0 || st.Synced || st.LastSyncError == "" {
		t.Fatalf("status after failed sync = %+v", st)
	}
	if _, err := m.Get("a", true); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	syncMode = "ok"
	mu.Unlock()
	res, err = m.AddWithOptions("b", "s2", nil, nil, nil, false, false)
	if err != nil || res.Version != 2 || !res.Synced || res.SyncErr != nil {
		t.Fatalf("successful sync result = %+v, %v", res, err)
	}
	st = m.Status()
	if st.Version != 2 || st.VaultVersion != 2 || !st.Synced || st.LastSyncError != "" {
		t.Fatalf("status after successful sync = %+v", st)
	}

	started := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan struct{})
	mu.Lock()
	syncMode = "block"
	mu.Unlock()
	syncFn = func(ctx context.Context, snap *Snapshot) error {
		close(started)
		<-release
		close(finished)
		return nil
	}
	begin := time.Now()
	res, err = m.UpdateFieldsWithOptions("a", nil, nil, nil, ptr(true), nil)
	elapsed := time.Since(begin)
	if err != nil {
		t.Fatalf("Update on sync timeout returned error: %v", err)
	}
	if res.Version != 3 || res.Synced || res.SyncErr == nil || !errors.Is(res.SyncErr, context.DeadlineExceeded) {
		t.Fatalf("timeout result = %+v", res)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("timeout took %s", elapsed)
	}
	<-started
	close(release)
	<-finished
	st = m.Status()
	if st.Version != 3 || st.VaultVersion != 2 || st.Synced || st.LastSyncError == "" {
		t.Fatalf("status after timeout = %+v", st)
	}
	if err := m.NoteVaultSynced(4); err == nil {
		t.Fatal("NoteVaultSynced accepted future version")
	}
	if err := m.NoteVaultSynced(-1); err == nil {
		t.Fatal("NoteVaultSynced accepted negative version")
	}
	if err := m.NoteVaultSynced(3); err != nil {
		t.Fatal(err)
	}
	st = m.Status()
	if st.VaultVersion != 3 || !st.Synced || st.LastSyncError != "" {
		t.Fatalf("status after NoteVaultSynced = %+v", st)
	}

	noSyncStore, err := OpenStore(testDBPath(t, "nosync.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	noSync, err := NewManager(noSyncStore, ManagerOptions{Now: func() time.Time { return time.Unix(1700000000, 0) }})
	if err != nil {
		t.Fatal(err)
	}
	defer noSync.Close()
	res, err = noSync.AddWithOptions("x", "s", nil, nil, nil, false, false)
	if err != nil || res.Version != 1 || res.Synced || res.SyncErr != nil {
		t.Fatalf("no-sync Add = %+v, %v", res, err)
	}
	st = noSync.Status()
	if st.Version != 1 || st.VaultVersion != 0 || st.Synced {
		t.Fatalf("no-sync status = %+v", st)
	}
}

func TestManagerHostsAndClearHosts(t *testing.T) {
	auditPath := testDBPath(t, "vault-audit.db")
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	var (
		clearCalls int
		clearErr   error
	)
	m, err := NewManager(store, ManagerOptions{
		Now:   func() time.Time { return time.Unix(1700000000, 0) },
		Audit: audit,
		OnClearHosts: func(ctx context.Context) error {
			if _, ok := ctx.Deadline(); !ok {
				t.Error("clear hosts callback has no deadline")
			}
			clearCalls++
			return clearErr
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if hosts, err := m.Hosts(); err != nil || len(hosts) != 0 {
		t.Fatalf("initial Hosts = %v, %v", hosts, err)
	}
	if err := audit.Report([]AuditEvent{
		{Credential: "cred-b", Host: "b.example.com"},
		{Credential: "cred-a", Host: "a.example.com"},
	}); err != nil {
		t.Fatal(err)
	}
	entries, err := m.HostEntries()
	if err != nil {
		t.Fatalf("Manager.HostEntries: %v", err)
	}
	if len(entries) != 2 || entries[0].Host != "a.example.com" || entries[0].Credential != "cred-a" ||
		entries[1].Host != "b.example.com" || entries[1].Credential != "cred-b" {
		t.Fatalf("HostEntries = %+v", entries)
	}
	hosts, err := m.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"a.example.com", "b.example.com"}
	if fmt.Sprint(hosts) != fmt.Sprint(want) {
		t.Fatalf("Hosts = %v, want %v", hosts, want)
	}
	clearErr = errors.New("vault control unavailable")
	if err := m.ClearHosts(); err == nil || !strings.Contains(err.Error(), "vault control unavailable") {
		t.Fatalf("ClearHosts notify error = %v", err)
	}
	if clearCalls != 1 {
		t.Fatalf("clearCalls = %d", clearCalls)
	}
	if hosts, err := m.Hosts(); err != nil || fmt.Sprint(hosts) != fmt.Sprint(want) {
		t.Fatalf("Hosts after failed clear = %v, %v (want %v)", hosts, err, want)
	}
	clearErr = nil
	if err := audit.Report(testAuditEvents([]string{"c.example.com"})); err != nil {
		t.Fatal(err)
	}
	if err := m.ClearHosts(); err != nil {
		t.Fatalf("ClearHosts: %v", err)
	}
	if clearCalls != 2 {
		t.Fatalf("clearCalls after success = %d", clearCalls)
	}
	if hosts, err := m.Hosts(); err != nil || len(hosts) != 0 {
		t.Fatalf("Hosts after second clear = %v, %v", hosts, err)
	}
	if entries, err := m.HostEntries(); err != nil || len(entries) != 0 {
		t.Fatalf("HostEntries after clear = %+v, %v", entries, err)
	}
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	if err := audit.Report(testAuditEvents([]string{"after.example.com"})); !errors.Is(err, ErrAuditClosed) {
		t.Fatalf("Report after Manager.Close = %v", err)
	}

	noAuditStore, err := OpenStore(testDBPath(t, "noaudit.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	noAudit, err := NewManager(noAuditStore, ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer noAudit.Close()
	if _, err := noAudit.Hosts(); !errors.Is(err, ErrAuditNotConfigured) {
		t.Fatalf("Hosts without audit = %v", err)
	}
	if _, err := noAudit.HostEntries(); !errors.Is(err, ErrAuditNotConfigured) {
		t.Fatalf("HostEntries without audit = %v", err)
	}
	if err := noAudit.ClearHosts(); !errors.Is(err, ErrAuditNotConfigured) {
		t.Fatalf("ClearHosts without audit = %v", err)
	}
}

func TestManagerCleanResponsePersistence(t *testing.T) {
	path := testDBPath(t, "vault-clean.db")
	store, err := OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	m, err := NewManager(store, ManagerOptions{Now: func() time.Time { return time.Unix(1700000000, 0) }})
	if err != nil {
		t.Fatal(err)
	}
	if res, err := m.AddWithOptions("clean", "sec-clean", []string{"api.example.com"}, nil, nil, false, true); err != nil || res.Version != 1 {
		t.Fatalf("Add clean = %+v, %v", res, err)
	}
	cred, err := m.Get("clean", false)
	if err != nil || !cred.CleanResponse {
		t.Fatalf("Get clean = %+v, %v", cred, err)
	}
	if _, err := m.UpdateFieldsWithOptions("clean", nil, nil, nil, nil, ptr(false)); err != nil {
		t.Fatalf("Update clean=false: %v", err)
	}
	cred, err = m.Get("clean", false)
	if err != nil || cred.CleanResponse {
		t.Fatalf("Get after false = %+v, %v", cred, err)
	}
	if _, err := m.UpdateFieldsWithOptions("clean", nil, nil, nil, nil, ptr(true)); err != nil {
		t.Fatalf("Update clean=true: %v", err)
	}
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	m, err = NewManager(store, ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	cred, err = m.Get("clean", false)
	if err != nil || !cred.CleanResponse {
		t.Fatalf("reopened clean = %+v, %v", cred, err)
	}
}

func TestManagerCallbackSerializationAndClose(t *testing.T) {
	audit, err := OpenAuditLog(testDBPath(t, "vault-audit.db"), AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(testDBPath(t, "vault.db"), StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}

	var active atomic.Int32
	var overlap atomic.Bool
	syncStarted := make(chan struct{})
	syncRelease := make(chan struct{})
	clearStarted := make(chan struct{})
	clearRelease := make(chan struct{})
	var syncCalls atomic.Int32
	var clearCalls atomic.Int32

	m, err := NewManager(store, ManagerOptions{
		SyncTimeout: 30 * time.Millisecond,
		Audit:       audit,
		Sync: func(ctx context.Context, _ *Snapshot) error {
			if active.Add(1) != 1 {
				overlap.Store(true)
			}
			defer active.Add(-1)
			if syncCalls.Add(1) == 1 {
				close(syncStarted)
				<-syncRelease
			}
			return nil
		},
		OnClearHosts: func(ctx context.Context) error {
			if active.Add(1) != 1 {
				overlap.Store(true)
			}
			defer active.Add(-1)
			if clearCalls.Add(1) == 1 {
				close(clearStarted)
				<-clearRelease
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	res, err := m.AddWithOptions("a", "sec-a", []string{"a.example.com"}, nil, nil, false, false)
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if res.SyncErr == nil {
		t.Fatal("expected Sync timeout error")
	}
	<-syncStarted

	clearDone := make(chan error, 1)
	go func() {
		clearDone <- m.ClearHosts()
	}()
	select {
	case <-clearStarted:
		t.Fatal("OnClearHosts started while Sync was still active")
	case <-time.After(40 * time.Millisecond):
	}
	close(syncRelease)

	<-clearStarted
	if err := <-clearDone; err == nil {
		t.Fatal("expected ClearHosts timeout error")
	}

	closeDone := make(chan error, 1)
	go func() {
		closeDone <- m.Close()
	}()
	select {
	case err := <-closeDone:
		t.Fatalf("Close returned before OnClearHosts finished: %v", err)
	case <-time.After(40 * time.Millisecond):
	}
	close(clearRelease)
	if err := <-closeDone; err != nil {
		t.Fatalf("Close: %v", err)
	}
	if overlap.Load() {
		t.Fatal("callbacks overlapped across timeout")
	}
}
