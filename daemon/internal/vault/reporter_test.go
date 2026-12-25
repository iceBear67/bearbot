package vault

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sourcegraph/jsonrpc2"
)

func auditHostTimestamp(t *testing.T, audit *AuditLog, host string) (int64, bool) {
	t.Helper()
	var ts int64
	err := audit.store.db.QueryRow(`SELECT last_seen_at FROM audit_hosts WHERE host = ? ORDER BY id DESC LIMIT 1`, host).Scan(&ts)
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
	out := make([]string, len(r.queue))
	for i, ev := range r.queue {
		out[i] = ev.Host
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
		return len(r.queue) == 0 && r.inflight == nil
	})
}

func newTestAuditControl(t *testing.T, clock *testClock, fastCleanup bool) (*AuditLog, string, *controlEndpoint, *jsonrpc2.Conn) {
	t.Helper()
	auditPath := filepath.Join(t.TempDir(), "vault-audit.db")
	opts := AuditLogOptions{SkipOwnerCheck: true, Now: clock.Now, CleanupInterval: time.Hour}
	if fastCleanup {
		opts.CleanupInterval = 20 * time.Millisecond
		opts.RetryInitial = 20 * time.Millisecond
		opts.RetryMax = 100 * time.Millisecond
	}
	audit, err := OpenAuditLog(auditPath, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = audit.Close() })
	endpoint := newControlEndpoint(audit, discardSlog())
	client, cleanup := startControlServer(t, endpoint)
	t.Cleanup(cleanup)
	return audit, auditPath, endpoint, client
}

func pauseAuditLog(t *testing.T, audit *AuditLog, auditPath string) func() {
	t.Helper()
	if err := audit.Report([]AuditEvent{{Credential: "api", Host: "warm.example.com"}}); err != nil {
		t.Fatalf("warmup audit report: %v", err)
	}
	reader, err := sql.Open("sqlite", sqliteDSN(auditPath, nil))
	if err != nil {
		t.Fatal(err)
	}
	reader.SetMaxOpenConns(1)
	readTx, err := reader.Begin()
	if err != nil {
		_ = reader.Close()
		t.Fatal(err)
	}
	var count int
	if err := readTx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&count); err != nil {
		_ = readTx.Rollback()
		_ = reader.Close()
		t.Fatal(err)
	}
	var once sync.Once
	release := func() {
		once.Do(func() {
			_ = readTx.Rollback()
			_ = reader.Close()
		})
	}
	t.Cleanup(release)
	waitFor(t, 10*time.Second, "audit paused", func() bool { return !audit.Accepting() })
	return release
}

func TestAuditReporterRefreshAndTimestamp(t *testing.T) {
	clock := &testClock{}
	t0 := time.Unix(1700000000, 0)
	clock.Set(t0)
	audit, _, _, client := newTestAuditControl(t, clock, false)
	var reportCalls atomic.Int32
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now: clock.Now,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			reportCalls.Add(1)
			return SendAuditReportWithGeneration(ctx, client, events, gen)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	host := "api.example.com"
	reporter.Observe("api", host)
	waitQueueDrained(t, reporter, 5*time.Second)
	ts, ok := auditHostTimestamp(t, audit, host)
	if !ok || ts != t0.Unix() {
		t.Fatalf("first timestamp = %d (ok=%v), want %d", ts, ok, t0.Unix())
	}

	clock.Set(t0.Add(30 * time.Second))
	reporter.Observe("api", host)
	if q := reporterQueueSlice(reporter); len(q) != 0 {
		t.Fatalf("reporter observed too early: queue = %v", q)
	}
	// Observe a second host to prove the reporter loop completes another cycle without re-reporting host.
	reporter.Observe("api", "other.example.com")
	waitQueueDrained(t, reporter, 5*time.Second)
	if reportCalls.Load() != 2 {
		t.Fatalf("reportCalls = %d, want 2", reportCalls.Load())
	}
	if ts, _ := auditHostTimestamp(t, audit, host); ts != t0.Unix() {
		t.Fatalf("timestamp refreshed before 60s: %d", ts)
	}

	clock.Set(t0.Add(60 * time.Second))
	reporter.Observe("api", host)
	waitQueueDrained(t, reporter, 5*time.Second)
	waitFor(t, 5*time.Second, "timestamp refresh after 60s", func() bool {
		ts, ok := auditHostTimestamp(t, audit, host)
		return ok && ts == t0.Add(60*time.Second).Unix()
	})
}

func TestAuditReporterLRUQueueAndClear(t *testing.T) {
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, auditPath, _, client := newTestAuditControl(t, clock, true)
	pauseAuditLog(t, audit, auditPath)

	var reportCalls atomic.Int64
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: time.Hour,
		RetryMax:     time.Hour,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			reportCalls.Add(1)
			return SendAuditReportWithGeneration(ctx, client, events, gen)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("api", "seed.example.com")
	waitFor(t, 5*time.Second, "seed requeued after paused report", func() bool {
		reporter.mu.Lock()
		q, inflight := len(reporter.queue), reporter.inflight != nil
		reporter.mu.Unlock()
		return reportCalls.Load() >= 1 && q == 1 && !inflight
	})

	for i := 1; i <= auditLRUCapacity; i++ {
		reporter.Observe("api", fmt.Sprintf("h%04d.example.com", i))
	}
	reporter.mu.Lock()
	if reporter.lru.Len() != auditLRUCapacity || reporter.lru.Contains(AuditEvent{Credential: "api", Host: "seed.example.com"}) {
		reporter.mu.Unlock()
		t.Fatalf("unexpected LRU state after capacity fill")
	}
	reporter.mu.Unlock()
	queue := reporterQueueSlice(reporter)
	if len(queue) != auditLRUCapacity+1 || queue[0] != "seed.example.com" || queue[len(queue)-1] != "h2048.example.com" {
		t.Fatalf("queue after LRU fill: len=%d first=%q last=%q", len(queue), queue[0], queue[len(queue)-1])
	}

	reporter.Observe("api", "seed.example.com")
	reporter.mu.Lock()
	seedInLRU := reporter.lru.Contains(AuditEvent{Credential: "api", Host: "seed.example.com"})
	h1InLRU := reporter.lru.Contains(AuditEvent{Credential: "api", Host: "h0001.example.com"})
	lruLen := reporter.lru.Len()
	reporter.mu.Unlock()
	if !seedInLRU || h1InLRU || lruLen != auditLRUCapacity {
		t.Fatalf("LRU after re-observing evicted host: seed=%v h0001=%v len=%d", seedInLRU, h1InLRU, lruLen)
	}

	const extra = 2100
	for i := 1; i <= extra; i++ {
		reporter.Observe("api", fmt.Sprintf("q%04d.example.com", i))
	}
	queue = reporterQueueSlice(reporter)
	if len(queue) != auditQueueCapacity || queue[0] != "h0054.example.com" || queue[len(queue)-1] != fmt.Sprintf("q%04d.example.com", extra) {
		t.Fatalf("bounded queue: len=%d first=%q last=%q", len(queue), queue[0], queue[len(queue)-1])
	}

	reporter.ClearToGeneration(1)
	reporter.mu.Lock()
	if reporter.generation != 1 || reporter.lru.Len() != 0 || len(reporter.queue) != 0 || reporter.inflight != nil {
		gen, lruLen, qLen, inflight := reporter.generation, reporter.lru.Len(), len(reporter.queue), reporter.inflight != nil
		reporter.mu.Unlock()
		t.Fatalf("state after Clear: gen=%d lru=%d queue=%d inflight=%v", gen, lruLen, qLen, inflight)
	}
	reporter.mu.Unlock()

	callsBefore := reportCalls.Load()
	reporter.Observe("api", "h0001.example.com")
	waitFor(t, 5*time.Second, "cleared reporter reports host again", func() bool {
		reporter.mu.Lock()
		q, inflight := len(reporter.queue), reporter.inflight != nil
		reporter.mu.Unlock()
		return reportCalls.Load() > callsBefore && q == 1 && !inflight
	})
	if q := reporterQueueSlice(reporter); len(q) != 1 || q[0] != "h0001.example.com" {
		t.Fatalf("queue after clear + observe = %v", q)
	}
}

func TestAuditReporterClearDiscardsInflightBatch(t *testing.T) {
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, _, _, client := newTestAuditControl(t, clock, false)

	started := make(chan []AuditEvent, 4)
	release := make(chan struct{})
	finished := make(chan struct{}, 4)
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: time.Hour,
		RetryMax:     time.Hour,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			select {
			case started <- append([]AuditEvent(nil), events...):
			default:
			}
			defer func() { finished <- struct{}{} }()
			select {
			case <-release:
				return SendAuditReportWithGeneration(ctx, client, events, gen)
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("api", "old.example.com")
	select {
	case batch := <-started:
		if len(batch) != 1 || batch[0].Host != "old.example.com" {
			t.Fatalf("inflight batch = %v", batch)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("report did not start")
	}
	reporter.ClearToGeneration(1)
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("inflight report was not canceled by Clear")
	}
	waitFor(t, 5*time.Second, "inflight state cleared", func() bool {
		reporter.mu.Lock()
		defer reporter.mu.Unlock()
		return reporter.inflight == nil && len(reporter.queue) == 0 && reporter.lru.Len() == 0 && reporter.generation == 1
	})

	close(release)
	reporter.Observe("api", "new.example.com")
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
	waitQueueDrained(t, reporter, 5*time.Second)
	if q := reporterQueueSlice(reporter); len(q) != 0 {
		t.Fatalf("old inflight batch requeued after Clear: %v", q)
	}
}

func TestAuditReporterRetriesWhileAuditPaused(t *testing.T) {
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, auditPath, _, client := newTestAuditControl(t, clock, true)
	closeReader := pauseAuditLog(t, audit, auditPath)

	var pausedSeen atomic.Bool
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: 20 * time.Millisecond,
		RetryMax:     100 * time.Millisecond,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			err := SendAuditReportWithGeneration(ctx, client, events, gen)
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

	reporter.Observe("api", "retry.example.com")
	waitFor(t, 5*time.Second, "paused error seen and requeued", func() bool {
		reporter.mu.Lock()
		defer reporter.mu.Unlock()
		return pausedSeen.Load() && len(reporter.queue) == 1 && reporter.inflight == nil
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
		return err == nil && len(hosts) == 2 && hosts[0] == "retry.example.com" && hosts[1] == "warm.example.com"
	})
	waitQueueDrained(t, reporter, 5*time.Second)
}

func TestAuditReporterObserveDoesNotBlock(t *testing.T) {
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, auditPath, _, client := newTestAuditControl(t, clock, false)
	reportStarted := make(chan struct{})
	firstReturned := make(chan struct{})
	var firstOnce sync.Once
	reporter, err := NewAuditReporter(AuditReporterOptions{
		Now:          clock.Now,
		RetryInitial: 20 * time.Millisecond,
		RetryMax:     100 * time.Millisecond,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			isFirst := false
			firstOnce.Do(func() {
				isFirst = true
				close(reportStarted)
			})
			err := SendAuditReportWithGeneration(ctx, client, events, gen)
			if isFirst {
				close(firstReturned)
			}
			return err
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

	reporter.Observe("api", "slow.example.com")
	select {
	case <-reportStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("report did not start")
	}
	select {
	case <-firstReturned:
		t.Fatal("report was not blocked by the SQLite write lock")
	default:
	}

	const concurrentObservers = 100
	start := time.Now()
	var wg sync.WaitGroup
	wg.Add(concurrentObservers)
	for i := 0; i < concurrentObservers; i++ {
		go func(i int) {
			defer wg.Done()
			reporter.Observe("api", fmt.Sprintf("concurrent%03d.example.com", i))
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
	select {
	case <-firstReturned:
		t.Fatal("report should still be blocked before releasing the SQLite write lock")
	default:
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
		events []AuditEvent
		gen    uint64
	}

	reporter, err := NewAuditReporter(AuditReporterOptions{
		InitialGeneration: 2,
		RetryInitial:      10 * time.Millisecond,
		RetryMax:          50 * time.Millisecond,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, generation uint64) error {
			if generation == 2 {
				close(inReport)
				<-ctx.Done()
				<-releaseReport
				return ctx.Err()
			}
			mu.Lock()
			reported = append(reported, struct {
				events []AuditEvent
				gen    uint64
			}{events: append([]AuditEvent(nil), events...), gen: generation})
			mu.Unlock()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("api", "inflight.example.com")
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

	reporter.Observe("api", "inflight.example.com")
	waitFor(t, 5*time.Second, "new generation report", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(reported) == 1
	})
	mu.Lock()
	defer mu.Unlock()
	if reported[0].gen != 3 || len(reported[0].events) != 1 || reported[0].events[0].Host != "inflight.example.com" {
		t.Fatalf("reported after ClearToGeneration = %+v", reported)
	}
}

func TestAuditReporterMultiBatchRequeueCapAndCloseCancel(t *testing.T) {
	if _, err := NewAuditReporter(AuditReporterOptions{}); err == nil {
		t.Fatal("NewAuditReporter accepted nil ReportWithGeneration")
	}

	t.Run("multi-batch respects 256 limit and ignores invalid observations", func(t *testing.T) {
		var mu sync.Mutex
		var batchSizes []int
		var received []AuditEvent
		firstStarted := make(chan struct{})
		releaseFirst := make(chan struct{})
		var firstOnce sync.Once
		reporter, err := NewAuditReporter(AuditReporterOptions{
			RetryInitial: 10 * time.Millisecond,
			RetryMax:     50 * time.Millisecond,
			ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
				firstOnce.Do(func() {
					close(firstStarted)
					<-releaseFirst
				})
				mu.Lock()
				batchSizes = append(batchSizes, len(events))
				received = append(received, events...)
				mu.Unlock()
				return nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer reporter.Close()

		// Invalid credential or host must be ignored.
		reporter.Observe("", "a.example.com")
		reporter.Observe("bad\ncred", "a.example.com")
		reporter.Observe("api", "bad host")

		reporter.Observe("api", "batch-000.example.com")
		<-firstStarted
		// Enqueue 599 more events while first batch is blocked so subsequent batches hit the 256 cap.
		for i := 1; i < 600; i++ {
			reporter.Observe("api", fmt.Sprintf("batch-%03d.example.com", i))
		}
		close(releaseFirst)
		waitQueueDrained(t, reporter, 5*time.Second)

		mu.Lock()
		defer mu.Unlock()
		if len(received) != 600 {
			t.Fatalf("received %d events, want 600", len(received))
		}
		sawFullBatch := false
		for _, sz := range batchSizes {
			if sz > auditBatchSize {
				t.Fatalf("batch size %d exceeded auditBatchSize %d", sz, auditBatchSize)
			}
			if sz == auditBatchSize {
				sawFullBatch = true
			}
		}
		if !sawFullBatch {
			t.Fatalf("expected at least one full batch of %d, got sizes %v", auditBatchSize, batchSizes)
		}
	})

	t.Run("requeueFailed truncates at auditQueueCapacity keeping newest", func(t *testing.T) {
		firstStarted := make(chan struct{})
		releaseFirst := make(chan struct{})
		var calls atomic.Int32
		reporter, err := NewAuditReporter(AuditReporterOptions{
			RetryInitial: time.Hour,
			RetryMax:     time.Hour,
			ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
				if calls.Add(1) == 1 {
					close(firstStarted)
					<-releaseFirst
				}
				return errors.New("temporary failure")
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer reporter.Close()

		reporter.Observe("api", "oldest.example.com")
		<-firstStarted
		// Fill the queue to full capacity while "oldest" is in flight.
		for i := 0; i < auditQueueCapacity; i++ {
			reporter.Observe("api", fmt.Sprintf("fill-%04d.example.com", i))
		}
		close(releaseFirst)
		waitFor(t, 5*time.Second, "failed batch requeued", func() bool {
			return !reporterInflight(reporter)
		})
		q := reporterQueueSlice(reporter)
		if len(q) != auditQueueCapacity {
			t.Fatalf("queue len = %d, want %d", len(q), auditQueueCapacity)
		}
		if q[0] != "fill-0000.example.com" || q[len(q)-1] != fmt.Sprintf("fill-%04d.example.com", auditQueueCapacity-1) {
			t.Fatalf("requeueFailed did not retain newest events: first=%q last=%q", q[0], q[len(q)-1])
		}
	})

	t.Run("Close cancels in-flight report and is idempotent", func(t *testing.T) {
		inFlight := make(chan struct{})
		ctxCanceled := make(chan struct{})
		reporter, err := NewAuditReporter(AuditReporterOptions{
			RetryInitial: time.Hour,
			RetryMax:     time.Hour,
			ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
				close(inFlight)
				<-ctx.Done()
				close(ctxCanceled)
				return ctx.Err()
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		reporter.Observe("api", "inflight-close.example.com")
		<-inFlight

		closeDone := make(chan error, 1)
		go func() { closeDone <- reporter.Close() }()
		select {
		case <-ctxCanceled:
		case <-time.After(5 * time.Second):
			t.Fatal("Close did not cancel in-flight report context")
		}
		select {
		case err := <-closeDone:
			if err != nil {
				t.Fatalf("Close: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Close hung waiting for loop")
		}
		// Second Close and Observe after Close are safe no-ops.
		if err := reporter.Close(); err != nil {
			t.Fatalf("second Close: %v", err)
		}
		reporter.Observe("api", "after-close.example.com")
		if q := reporterQueueSlice(reporter); len(q) != 0 {
			t.Fatalf("Observe after Close enqueued %v", q)
		}
	})
}

func TestAuditReporterClearToGenerationInterruptsBackoff(t *testing.T) {
	var calls atomic.Int32
	gen1Ch := make(chan []AuditEvent, 4)
	reporter, err := NewAuditReporter(AuditReporterOptions{
		RetryInitial:      time.Hour,
		RetryMax:          time.Hour,
		InitialGeneration: 0,
		ReportWithGeneration: func(ctx context.Context, events []AuditEvent, gen uint64) error {
			calls.Add(1)
			if gen == 0 {
				return errors.New("temporary failure")
			}
			gen1Ch <- append([]AuditEvent(nil), events...)
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Close()

	reporter.Observe("api", "fail.example.com")
	waitFor(t, 5*time.Second, "failed gen-0 report requeued into backoff", func() bool {
		return calls.Load() >= 1 && !reporterInflight(reporter) && len(reporterQueueSlice(reporter)) == 1
	})

	reporter.ClearToGeneration(1)
	reporter.Observe("api", "after-clear.example.com")

	select {
	case got := <-gen1Ch:
		if len(got) != 1 || got[0] != (AuditEvent{Credential: "api", Host: "after-clear.example.com"}) {
			t.Fatalf("gen-1 report = %+v, want after-clear.example.com", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ClearToGeneration did not interrupt active backoff timer")
	}
}
