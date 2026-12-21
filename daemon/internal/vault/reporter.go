package vault

import (
	"container/list"
	"context"
	"errors"
	"sync"
	"time"
)

// Host audit reporter capacities and intervals (VAULT_DESIGN 6.6, 10).
const (
	// auditRefreshInterval is the minimum time between two audit reports for
	// the same host while it keeps being observed.
	auditRefreshInterval = 60 * time.Second
	// auditLRUCapacity bounds the host names that keep a refresh timestamp:
	// 2048 entries cover recent hosts while keeping memory bounded.
	auditLRUCapacity = 2048
	// auditQueueCapacity bounds the pending host report queue; the oldest
	// entries are evicted first when it is full.
	auditQueueCapacity = 4096
	// auditBatchSize is the number of host names sent in one audit.report.
	auditBatchSize = 256

	defaultAuditRetryInitial = time.Second
	defaultAuditRetryMax     = time.Minute
	auditReportTimeout       = 10 * time.Second
)

// AuditReporterOptions configures the vault-process host name deduplication
// and batched audit reporting (VAULT_DESIGN 6.6).
type AuditReporterOptions struct {
	// Now returns the current time; defaults to time.Now.
	Now func() time.Time
	// RetryInitial and RetryMax bound the retry backoff after a failed report.
	RetryInitial time.Duration
	RetryMax     time.Duration
	// Report sends one batch of normalized host names to the daemon. A
	// non-nil error keeps the batch queued for retry.
	Report func(ctx context.Context, hosts []string) error
	// ReportWithGeneration, when set, is called instead of Report and receives
	// the audit generation associated with the batch.
	ReportWithGeneration func(ctx context.Context, hosts []string, generation uint64) error
	// InitialGeneration sets the starting audit generation.
	InitialGeneration uint64
}

type auditLRUEntry struct {
	host         string
	lastQueuedAt time.Time
}

// AuditReporter records observed host names in a bounded LRU, reports a host
// on its first observation and at most once every 60 seconds afterwards, and
// sends bounded batches to the daemon. Observe never waits for the network;
// failed batches are kept in the bounded queue and retried with backoff
// (VAULT_DESIGN 6.6).
type AuditReporter struct {
	opts AuditReporterOptions

	mu           sync.Mutex
	lru          map[string]*list.Element
	lruOrder     *list.List
	queue        *list.List // oldest pending host at the front
	generation   uint64
	closed       bool
	inflight     context.CancelFunc
	inflightDone chan struct{}

	wake  chan struct{}
	reset chan struct{}
	stop  chan struct{}
	done  chan struct{}

	rootCtx   context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once
}

// NewAuditReporter starts the reporter goroutine.
func NewAuditReporter(opts AuditReporterOptions) (*AuditReporter, error) {
	if opts.Report == nil && opts.ReportWithGeneration == nil {
		return nil, errors.New("审计上报回调不能为空")
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.RetryInitial <= 0 {
		opts.RetryInitial = defaultAuditRetryInitial
	}
	if opts.RetryMax <= 0 {
		opts.RetryMax = defaultAuditRetryMax
	}
	if opts.RetryMax < opts.RetryInitial {
		opts.RetryMax = opts.RetryInitial
	}
	rootCtx, cancel := context.WithCancel(context.Background())
	r := &AuditReporter{
		opts:       opts,
		lru:        make(map[string]*list.Element),
		lruOrder:   list.New(),
		queue:      list.New(),
		generation: opts.InitialGeneration,
		wake:       make(chan struct{}, 1),
		reset:      make(chan struct{}, 1),
		stop:       make(chan struct{}),
		done:       make(chan struct{}),
		rootCtx:    rootCtx,
		cancel:     cancel,
	}
	go r.loop()
	return r, nil
}

func notifyChannel(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// Observe records that host was seen on a connection. Invalid host names are
// ignored; host names are normalized again so only canonical names reach the
// audit database (VAULT_DESIGN 6.5, 6.6).
func (r *AuditReporter) Observe(host string) {
	normalized, err := NormalizeHost(host)
	if err != nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	now := r.opts.Now()
	enqueued := false
	if el, ok := r.lru[normalized]; ok {
		entry := el.Value.(*auditLRUEntry)
		r.lruOrder.MoveToFront(el)
		if now.Sub(entry.lastQueuedAt) >= auditRefreshInterval {
			entry.lastQueuedAt = now
			r.enqueueLocked(normalized)
			enqueued = true
		}
	} else {
		for r.lruOrder.Len() >= auditLRUCapacity {
			back := r.lruOrder.Back()
			evicted := back.Value.(*auditLRUEntry)
			r.lruOrder.Remove(back)
			delete(r.lru, evicted.host)
		}
		el := r.lruOrder.PushFront(&auditLRUEntry{host: normalized, lastQueuedAt: now})
		r.lru[normalized] = el
		r.enqueueLocked(normalized)
		enqueued = true
	}
	r.mu.Unlock()
	if enqueued {
		notifyChannel(r.wake)
	}
}

func (r *AuditReporter) enqueueLocked(host string) {
	for r.queue.Len() >= auditQueueCapacity {
		r.queue.Remove(r.queue.Front())
	}
	r.queue.PushBack(host)
}

func (r *AuditReporter) takeBatchLocked() ([]string, uint64) {
	n := r.queue.Len()
	if n > auditBatchSize {
		n = auditBatchSize
	}
	batch := make([]string, 0, n)
	for range n {
		el := r.queue.Front()
		batch = append(batch, el.Value.(string))
		r.queue.Remove(el)
	}
	return batch, r.generation
}

// requeueFailed returns the unconfirmed hosts to the front of the queue so
// they are retried before newer observations. It reports whether the batch
// still belongs to the current generation; a batch from before Clear is
// discarded (VAULT_DESIGN 6.6).
func (r *AuditReporter) requeueFailed(hosts []string, generation uint64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || generation != r.generation {
		return false
	}
	for i := len(hosts) - 1; i >= 0; i-- {
		r.queue.PushFront(hosts[i])
	}
	for r.queue.Len() > auditQueueCapacity {
		r.queue.Remove(r.queue.Front())
	}
	return true
}

// Clear resets the LRU, the pending queue and any in-flight report state,
// advancing the reporter generation and waiting for any active report call to
// return. Hosts observed after Clear are treated as first observations
// (VAULT_DESIGN 6.6).
func (r *AuditReporter) Clear() {
	r.clear(nil)
}

// ClearToGeneration resets the reporter state to generation and waits for any
// active report call to return before returning.
func (r *AuditReporter) ClearToGeneration(generation uint64) {
	r.clear(&generation)
}

func (r *AuditReporter) clear(nextGen *uint64) {
	r.mu.Lock()
	if nextGen != nil {
		r.generation = *nextGen
	} else {
		r.generation++
	}
	clear(r.lru)
	r.lruOrder.Init()
	r.queue.Init()
	cancel := r.inflight
	done := r.inflightDone
	r.inflight = nil
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-r.done:
		}
	}
	notifyChannel(r.reset)
}

// Close stops the background reporter and cancels an in-flight report.
func (r *AuditReporter) Close() error {
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		cancel := r.inflight
		r.inflight = nil
		r.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		r.cancel()
		close(r.stop)
		<-r.done
	})
	return nil
}

func (r *AuditReporter) loop() {
	defer close(r.done)
	backoff := r.opts.RetryInitial
	var retryTimer *time.Timer
	var retryC <-chan time.Time
	clearTimer := func() {
		if retryTimer != nil {
			retryTimer.Stop()
			retryTimer = nil
		}
		retryC = nil
	}

	for {
		if retryC == nil {
			r.mu.Lock()
			if r.closed {
				r.mu.Unlock()
				clearTimer()
				return
			}
			if r.queue.Len() == 0 {
				r.mu.Unlock()
				select {
				case <-r.wake:
					continue
				case <-r.reset:
					backoff = r.opts.RetryInitial
					continue
				case <-r.stop:
					clearTimer()
					return
				}
			}
			hosts, generation := r.takeBatchLocked()
			ctx, cancel := context.WithTimeout(r.rootCtx, auditReportTimeout)
			inflightDone := make(chan struct{})
			r.inflight = cancel
			r.inflightDone = inflightDone
			r.mu.Unlock()

			var err error
			if r.opts.ReportWithGeneration != nil {
				err = r.opts.ReportWithGeneration(ctx, hosts, generation)
			} else {
				err = r.opts.Report(ctx, hosts)
			}
			cancel()

			r.mu.Lock()
			r.inflight = nil
			r.inflightDone = nil
			close(inflightDone)
			closed := r.closed
			r.mu.Unlock()
			if closed {
				clearTimer()
				return
			}
			if err == nil {
				backoff = r.opts.RetryInitial
				continue
			}
			if !r.requeueFailed(hosts, generation) {
				backoff = r.opts.RetryInitial
				continue
			}
			if retryTimer == nil {
				retryTimer = time.NewTimer(backoff)
			} else {
				if !retryTimer.Stop() {
					select {
					case <-retryTimer.C:
					default:
					}
				}
				retryTimer.Reset(backoff)
			}
			retryC = retryTimer.C
			backoff *= 2
			if backoff > r.opts.RetryMax {
				backoff = r.opts.RetryMax
			}
			continue
		}

		select {
		case <-r.stop:
			clearTimer()
			return
		case <-r.reset:
			clearTimer()
			backoff = r.opts.RetryInitial
		case <-r.wake:
			// New observations do not bypass an active failure backoff.
		case <-retryC:
			retryTimer = nil
			retryC = nil
		}
	}
}
