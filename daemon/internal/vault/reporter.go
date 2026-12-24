package vault

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/hashicorp/golang-lru/v2/simplelru"
)

const (
	auditRefreshInterval     = 60 * time.Second
	auditLRUCapacity         = 2048
	auditQueueCapacity       = 4096
	auditBatchSize           = 256
	defaultAuditRetryInitial = time.Second
	defaultAuditRetryMax     = time.Minute
	auditReportTimeout       = 10 * time.Second
)

type AuditReporterOptions struct {
	Now                  func() time.Time
	RetryInitial         time.Duration
	RetryMax             time.Duration
	ReportWithGeneration func(ctx context.Context, events []AuditEvent, generation uint64) error
	InitialGeneration    uint64
}

type AuditReporter struct {
	opts AuditReporterOptions

	mu           sync.Mutex
	lru          *simplelru.LRU[AuditEvent, time.Time]
	queue        []AuditEvent
	generation   uint64
	closed       bool
	inflight     context.CancelFunc
	inflightDone chan struct{}

	wake, reset, done chan struct{}
	rootCtx           context.Context
	cancel            context.CancelFunc
	closeOnce         sync.Once
}

func NewAuditReporter(opts AuditReporterOptions) (*AuditReporter, error) {
	if opts.ReportWithGeneration == nil {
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
	opts.RetryMax = max(opts.RetryMax, opts.RetryInitial)
	lruCache, err := simplelru.NewLRU[AuditEvent, time.Time](auditLRUCapacity, nil)
	if err != nil {
		return nil, err
	}
	rootCtx, cancel := context.WithCancel(context.Background())
	r := &AuditReporter{
		opts: opts, lru: lruCache, generation: opts.InitialGeneration,
		wake: make(chan struct{}, 1), reset: make(chan struct{}, 1), done: make(chan struct{}),
		rootCtx: rootCtx, cancel: cancel,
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

func (r *AuditReporter) Observe(credential, host string) {
	if !validNonControl(credential) {
		return
	}
	normalized, err := NormalizeHost(host)
	if err != nil {
		return
	}
	key := AuditEvent{Credential: credential, Host: normalized}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	now, enqueued := r.opts.Now(), false
	if last, ok := r.lru.Get(key); !ok || now.Sub(last) >= auditRefreshInterval {
		r.lru.Add(key, now)
		r.queue = append(r.queue, key)
		if len(r.queue) > auditQueueCapacity {
			r.queue = append(r.queue[:0], r.queue[len(r.queue)-auditQueueCapacity:]...)
		}
		enqueued = true
	}
	r.mu.Unlock()
	if enqueued {
		notifyChannel(r.wake)
	}
}

func (r *AuditReporter) takeBatchLocked() ([]AuditEvent, uint64) {
	n := min(len(r.queue), auditBatchSize)
	batch := append([]AuditEvent(nil), r.queue[:n]...)
	remaining := copy(r.queue, r.queue[n:])
	clear(r.queue[remaining:])
	r.queue = r.queue[:remaining]
	return batch, r.generation
}

func (r *AuditReporter) requeueFailed(events []AuditEvent, generation uint64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || generation != r.generation {
		return false
	}
	combined := append(append(make([]AuditEvent, 0, len(events)+len(r.queue)), events...), r.queue...)
	if len(combined) > auditQueueCapacity {
		combined = combined[len(combined)-auditQueueCapacity:]
	}
	r.queue = combined
	return true
}

func (r *AuditReporter) ClearToGeneration(generation uint64) {
	r.mu.Lock()
	r.generation = generation
	r.lru.Purge()
	r.queue = nil
	cancel, done := r.inflight, r.inflightDone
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
		<-r.done
	})
	return nil
}

func (r *AuditReporter) loop() {
	defer close(r.done)
	backoff := r.opts.RetryInitial
	for {
		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			return
		}
		if len(r.queue) == 0 {
			r.mu.Unlock()
			select {
			case <-r.wake:
			case <-r.reset:
				backoff = r.opts.RetryInitial
			case <-r.rootCtx.Done():
				return
			}
			continue
		}
		events, generation := r.takeBatchLocked()
		ctx, cancel := context.WithTimeout(r.rootCtx, auditReportTimeout)
		inflightDone := make(chan struct{})
		r.inflight, r.inflightDone = cancel, inflightDone
		r.mu.Unlock()

		err := r.opts.ReportWithGeneration(ctx, events, generation)
		cancel()

		r.mu.Lock()
		r.inflight, r.inflightDone = nil, nil
		close(inflightDone)
		closed := r.closed
		r.mu.Unlock()
		if closed {
			return
		}
		if err == nil || !r.requeueFailed(events, generation) {
			backoff = r.opts.RetryInitial
			continue
		}
		timer := time.NewTimer(backoff)
		backoff = min(backoff*2, r.opts.RetryMax)
		select {
		case <-r.rootCtx.Done():
			timer.Stop()
			return
		case <-r.reset:
			timer.Stop()
			backoff = r.opts.RetryInitial
		case <-timer.C:
		}
	}
}
