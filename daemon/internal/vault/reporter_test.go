package vault

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func auditHostTimestamp(t *testing.T, audit *AuditLog, host string) (int64, bool) {
	t.Helper()
	var ts int64
	err := audit.store.db.QueryRow(`SELECT last_seen_at FROM audit_hosts WHERE host = ?`, host).Scan(&ts)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false
	}
	if err != nil {
		t.Fatalf("read audit timestamp for %s: %v", host, err)
	}
	return ts, true
}

func reporterQueueSlice(r *AuditReporter) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, r.queue.Len())
	for el := r.queue.Front(); el != nil; el = el.Next() {
		out = append(out, el.Value.(string))
	}
	return out
}

func reporterInflight(r *AuditReporter) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.inflight != nil
}

func waitQueueDrained(t *testing.T, r *AuditReporter, timeout time.Duration) {
	t.Helper()
	waitFor(t, timeout, "reporter queue drained", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.queue.Len() == 0 && r.inflight == nil
	})
}

func TestAuditReporterRefreshAndTimestamp(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvr")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	clock := &testClock{}
	t0 := time.Unix(1700000000, 0)
	clock.Set(t0)
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()

	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanupClient := startControlServer(t, endpoint)
	defer cleanupClient()
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now: clock.Now,
		Report: func(ctx context.Context, hosts []string) error {
			return SendAuditReport(ctx, client, hosts)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	host := "api.example.com"
	reporter.Observe(host)
	waitQueueDrained(t, reporter, 5*time.Second)
	ts, ok := auditHostTimestamp(t, audit, host)
	if !ok || ts != t0.Unix() {
		t.Fatalf("first timestamp = %d (ok=%v), want %d", ts, ok, t0.Unix())
	}

	clock.Set(t0.Add(30 * time.Second))
	reporter.Observe(host)
	time.Sleep(30 * time.Millisecond)
	if q := reporterQueueSlice(reporter); len(q) != 0 {
		t.Fatalf("reporter observed too early: queue = %v", q)
	}
	if ts, _ := auditHostTimestamp(t, audit, host); ts != t0.Unix() {
		t.Fatalf("timestamp refreshed before 60s: %d", ts)
	}

	clock.Set(t0.Add(60 * time.Second))
	reporter.Observe(host)
	waitQueueDrained(t, reporter, 5*time.Second)
	waitFor(t, 5*time.Second, "timestamp refresh after 60s", func() bool {
		ts, ok := auditHostTimestamp(t, audit, host)
		return ok && ts == t0.Add(60*time.Second).Unix()
	})
}

func TestAuditReporterLRUQueueAndClear(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvl")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: 20 * time.Millisecond,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()
	// Write one row so the WAL contains frames; an open read transaction then
	// makes the cleanup checkpoint fail and pauses audit writes.
	if err := audit.Report([]string{"warm.example.com"}); err != nil {
		t.Fatalf("warmup audit report: %v", err)
	}
	// Hold a real read transaction so rolling cleanup fails and audit writes
	// are paused while the queue is filled.
	reader, err := sql.Open("sqlite", sqliteDSN(auditPath, nil))
	if err != nil {
		t.Fatal(err)
	}
	reader.SetMaxOpenConns(1)
	readTx, err := reader.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := readTx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	closeReader := func() {
		if readTx != nil {
			_ = readTx.Rollback()
			readTx = nil
		}
		if reader != nil {
			_ = reader.Close()
			reader = nil
		}
	}
	defer closeReader()
	waitFor(t, 10*time.Second, "audit paused", func() bool { return !audit.Accepting() })

	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanupClient := startControlServer(t, endpoint)
	defer cleanupClient()
	var reportCalls atomic.Int64
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: time.Hour,
		RetryMax:     time.Hour,
		Report: func(ctx context.Context, hosts []string) error {
			reportCalls.Add(1)
			return SendAuditReport(ctx, client, hosts)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	// Seed one failed batch; it is requeued and the reporter enters its long
	// backoff while the background loop stays quiet.
	reporter.Observe("seed.example.com")
	waitFor(t, 5*time.Second, "seed requeued after paused report", func() bool {
		reporter.mu.Lock()
		q, inflight := reporter.queue.Len(), reporter.inflight != nil
		reporter.mu.Unlock()
		return reportCalls.Load() >= 1 && q == 1 && !inflight
	})

	// LRU capacity is 2048: 2048 new hosts evict the seed entry, while the
	// bounded queue keeps every enqueued host.
	for i := 1; i <= auditLRUCapacity; i++ {
		reporter.Observe(fmt.Sprintf("h%04d.example.com", i))
	}
	reporter.mu.Lock()
	if reporter.lruOrder.Len() != auditLRUCapacity {
		reporter.mu.Unlock()
		t.Fatalf("LRU length = %d, want %d", reporter.lruOrder.Len(), auditLRUCapacity)
	}
	if _, ok := reporter.lru["seed.example.com"]; ok {
		reporter.mu.Unlock()
		t.Fatal("seed still in LRU after capacity eviction")
	}
	reporter.mu.Unlock()
	queue := reporterQueueSlice(reporter)
	if len(queue) != auditLRUCapacity+1 || queue[0] != "seed.example.com" || queue[len(queue)-1] != "h2048.example.com" {
		t.Fatalf("queue after LRU fill: len=%d first=%q last=%q", len(queue), queue[0], queue[len(queue)-1])
	}

	// An evicted host is treated as a first observation even within 60s and
	// evicts the least recently observed remaining host.
	reporter.Observe("seed.example.com")
	reporter.mu.Lock()
	_, seedInLRU := reporter.lru["seed.example.com"]
	_, h1InLRU := reporter.lru["h0001.example.com"]
	lruLen := reporter.lruOrder.Len()
	reporter.mu.Unlock()
	if !seedInLRU || h1InLRU || lruLen != auditLRUCapacity {
		t.Fatalf("LRU after re-observing evicted host: seed=%v h0001=%v len=%d", seedInLRU, h1InLRU, lruLen)
	}

	// Fill past the queue capacity; the oldest entries are discarded.
	const extra = 2100
	for i := 1; i <= extra; i++ {
		reporter.Observe(fmt.Sprintf("q%04d.example.com", i))
	}
	queue = reporterQueueSlice(reporter)
	if len(queue) != auditQueueCapacity {
		t.Fatalf("queue length = %d, want %d", len(queue), auditQueueCapacity)
	}
	if queue[0] != "h0054.example.com" || queue[len(queue)-1] != fmt.Sprintf("q%04d.example.com", extra) {
		t.Fatalf("bounded queue ends: first=%q last=%q", queue[0], queue[len(queue)-1])
	}

	// Clear resets the generation, LRU and queue; the previously evicted host
	// is reported again as a first observation.
	reporter.mu.Lock()
	genBefore := reporter.generation
	reporter.mu.Unlock()
	reporter.Clear()
	reporter.mu.Lock()
	if reporter.generation != genBefore+1 || reporter.lruOrder.Len() != 0 || reporter.queue.Len() != 0 || reporter.inflight != nil {
		gen, lruLen, qLen, inflight := reporter.generation, reporter.lruOrder.Len(), reporter.queue.Len(), reporter.inflight != nil
		reporter.mu.Unlock()
		t.Fatalf("state after Clear: gen=%d lru=%d queue=%d inflight=%v", gen, lruLen, qLen, inflight)
	}
	reporter.mu.Unlock()

	callsBefore := reportCalls.Load()
	reporter.Observe("h0001.example.com")
	waitFor(t, 5*time.Second, "cleared reporter reports host again", func() bool {
		reporter.mu.Lock()
		q, inflight := reporter.queue.Len(), reporter.inflight != nil
		reporter.mu.Unlock()
		return reportCalls.Load() > callsBefore && q == 1 && !inflight
	})
	if q := reporterQueueSlice(reporter); len(q) != 1 || q[0] != "h0001.example.com" {
		t.Fatalf("queue after clear + observe = %v", q)
	}
}

func TestAuditReporterClearDiscardsInflightBatch(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvi")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()
	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanupClient := startControlServer(t, endpoint)
	defer cleanupClient()

	started := make(chan []string, 4)
	release := make(chan struct{})
	finished := make(chan struct{}, 4)
	report := func(ctx context.Context, hosts []string) error {
		select {
		case started <- append([]string(nil), hosts...):
		default:
		}
		defer func() { finished <- struct{}{} }()
		select {
		case <-release:
			return SendAuditReport(ctx, client, hosts)
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: time.Hour,
		RetryMax:     time.Hour,
		Report:       report,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("old.example.com")
	select {
	case batch := <-started:
		if len(batch) != 1 || batch[0] != "old.example.com" {
			t.Fatalf("inflight batch = %v", batch)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("report did not start")
	}
	reporter.mu.Lock()
	genBefore := reporter.generation
	reporter.mu.Unlock()
	reporter.Clear()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("inflight report was not canceled by Clear")
	}
	waitFor(t, 5*time.Second, "inflight state cleared", func() bool {
		reporter.mu.Lock()
		defer reporter.mu.Unlock()
		return reporter.inflight == nil && reporter.queue.Len() == 0 && reporter.lruOrder.Len() == 0
	})
	reporter.mu.Lock()
	genAfter := reporter.generation
	reporter.mu.Unlock()
	if genAfter != genBefore+1 {
		t.Fatalf("generation = %d, want %d", genAfter, genBefore+1)
	}
	// The canceled old batch must not be re-enqueued after Clear.
	time.Sleep(50 * time.Millisecond)
	if q := reporterQueueSlice(reporter); len(q) != 0 {
		t.Fatalf("old inflight batch requeued after Clear: %v", q)
	}

	close(release)
	reporter.Observe("new.example.com")
	waitFor(t, 5*time.Second, "new host reported", func() bool {
		hosts, err := audit.Hosts()
		if err != nil {
			return false
		}
		found := false
		for _, h := range hosts {
			if h == "old.example.com" {
				t.Fatal("old host from discarded batch reached the database")
			}
			if h == "new.example.com" {
				found = true
			}
		}
		return found
	})
}

func TestAuditReporterRetriesWhileAuditPaused(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvp")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: 20 * time.Millisecond,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()
	// Write one row so the WAL contains frames; an open read transaction then
	// makes the cleanup checkpoint fail and pauses audit writes.
	if err := audit.Report([]string{"warm.example.com"}); err != nil {
		t.Fatalf("warmup audit report: %v", err)
	}
	reader, err := sql.Open("sqlite", sqliteDSN(auditPath, nil))
	if err != nil {
		t.Fatal(err)
	}
	reader.SetMaxOpenConns(1)
	readTx, err := reader.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := readTx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	closeReader := func() {
		if readTx != nil {
			_ = readTx.Rollback()
			readTx = nil
		}
		if reader != nil {
			_ = reader.Close()
			reader = nil
		}
	}
	defer closeReader()
	waitFor(t, 10*time.Second, "audit paused", func() bool { return !audit.Accepting() })

	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanupClient := startControlServer(t, endpoint)
	defer cleanupClient()
	var pausedSeen atomic.Bool
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: 20 * time.Millisecond,
		RetryMax:     100 * time.Millisecond,
		Report: func(ctx context.Context, hosts []string) error {
			err := SendAuditReport(ctx, client, hosts)
			if errors.Is(err, ErrAuditReportPaused) {
				pausedSeen.Store(true)
			}
			return err
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("retry.example.com")
	waitFor(t, 5*time.Second, "paused error seen and requeued", func() bool {
		reporter.mu.Lock()
		defer reporter.mu.Unlock()
		return pausedSeen.Load() && reporter.queue.Len() == 1 && reporter.inflight == nil
	})
	if hosts, err := audit.Hosts(); err != nil {
		t.Fatal(err)
	} else if len(hosts) != 1 || hosts[0] != "warm.example.com" {
		t.Fatalf("paused report wrote hosts: %v", hosts)
	}

	closeReader()
	waitFor(t, 10*time.Second, "audit resumed", func() bool { return audit.Accepting() })
	waitFor(t, 10*time.Second, "retried host written", func() bool {
		hosts, err := audit.Hosts()
		if err != nil {
			return false
		}
		if len(hosts) != 2 || hosts[0] != "retry.example.com" || hosts[1] != "warm.example.com" {
			return false
		}
		return true
	})
	waitQueueDrained(t, reporter, 5*time.Second)
}

func TestAuditReporterObserveDoesNotBlock(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvc")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()
	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanupClient := startControlServer(t, endpoint)
	defer cleanupClient()
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          func() time.Time { return time.Unix(1700000000, 0) },
		RetryInitial: 20 * time.Millisecond,
		RetryMax:     100 * time.Millisecond,
		Report: func(ctx context.Context, hosts []string) error {
			return SendAuditReport(ctx, client, hosts)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	lockDB, err := sql.Open("sqlite", sqliteDSN(auditPath, nil))
	if err != nil {
		t.Fatal(err)
	}
	lockDB.SetMaxOpenConns(1)
	lockCtx := context.Background()
	lockConn, err := lockDB.Conn(lockCtx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.ExecContext(lockCtx, "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	released := false
	release := func() {
		if released {
			return
		}
		released = true
		_, _ = lockConn.ExecContext(context.Background(), "ROLLBACK")
		_ = lockConn.Close()
		_ = lockDB.Close()
	}
	defer release()

	reporter.Observe("slow.example.com")
	waitFor(t, 5*time.Second, "report in flight", func() bool { return reporterInflight(reporter) })
	// Give the daemon handler time to reach the locked SQLite write.
	time.Sleep(50 * time.Millisecond)
	if !reporterInflight(reporter) {
		t.Fatal("report was not blocked by the SQLite write lock")
	}

	const concurrentObservers = 100
	start := time.Now()
	var wg sync.WaitGroup
	wg.Add(concurrentObservers)
	for i := 0; i < concurrentObservers; i++ {
		go func(i int) {
			defer wg.Done()
			reporter.Observe(fmt.Sprintf("concurrent%03d.example.com", i))
		}(i)
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Observe blocked while a report was waiting for SQLite")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Observe took %s while a report was blocked", elapsed)
	}
	if !reporterInflight(reporter) {
		t.Fatal("report should still be blocked before releasing the SQLite write lock")
	}

	release()
	waitFor(t, 10*time.Second, "all reports written", func() bool {
		hosts, err := audit.Hosts()
		return err == nil && len(hosts) == concurrentObservers+1
	})
	waitQueueDrained(t, reporter, 5*time.Second)
}

func TestAuditReporterClearToGenerationWaitsForInflight(t *testing.T) {
	inReport := make(chan struct{})
	releaseReport := make(chan struct{})
	var mu sync.Mutex
	var reported []struct {
		hosts []string
		gen   uint64
	}

	reporter, err := NewAuditReporter(AuditReporterOptions{
		InitialGeneration: 2,
		RetryInitial:      10 * time.Millisecond,
		RetryMax:          50 * time.Millisecond,
		ReportWithGeneration: func(ctx context.Context, hosts []string, generation uint64) error {
			if generation == 2 {
				close(inReport)
				<-ctx.Done()
				<-releaseReport
				return ctx.Err()
			}
			mu.Lock()
			reported = append(reported, struct {
				hosts []string
				gen   uint64
			}{hosts: append([]string(nil), hosts...), gen: generation})
			mu.Unlock()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("inflight.example.com")
	<-inReport

	clearDone := make(chan struct{})
	go func() {
		reporter.ClearToGeneration(3)
		close(clearDone)
	}()

	select {
	case <-clearDone:
		t.Fatal("ClearToGeneration returned before in-flight Report finished")
	case <-time.After(40 * time.Millisecond):
	}
	close(releaseReport)
	<-clearDone

	reporter.Observe("inflight.example.com")
	waitFor(t, 5*time.Second, "new generation report", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(reported) == 1
	})
	mu.Lock()
	defer mu.Unlock()
	if reported[0].gen != 3 || len(reported[0].hosts) != 1 || reported[0].hosts[0] != "inflight.example.com" {
		t.Fatalf("reported after ClearToGeneration = %+v", reported)
	}
}
