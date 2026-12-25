// Package runstore provides a generic in-memory store for recent runs with ring-buffered events and LRU eviction.
package runstore

import (
	"regexp"
	"slices"
	"sync"
)

const (
	DefaultMaxRuns   = 50
	DefaultMaxEvents = 500
	// IDPattern restricts run IDs to safe characters to prevent URL path and WebSocket topic injection.
	IDPattern = `^[A-Za-z0-9._-]{1,100}$`
)

var validID = regexp.MustCompile(IDPattern)

// ValidID reports whether id matches IDPattern.
func ValidID(id string) bool { return validID.MatchString(id) }

// TruncateRunes truncates s to at most maxLen runes without splitting UTF-8 sequences.
func TruncateRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

// TruncateTailRunes retains at most the last maxLen runes of s.
func TruncateTailRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[len(r)-maxLen:])
}

// EventLog manages the monotonically sequenced ring buffer for a single run.
type EventLog[E any] struct {
	events    []E
	nextSeq   int64
	maxEvents int
	eventSeq  func(E) int64
	setSeq    func(*E, int64)
}

// Append assigns the next sequence number to ev and appends it to the ring buffer.
func (l *EventLog[E]) Append(ev E) E {
	l.nextSeq++
	l.setSeq(&ev, l.nextSeq)
	if len(l.events) >= l.maxEvents {
		copy(l.events, l.events[1:])
		l.events = l.events[:len(l.events)-1]
	}
	l.events = append(l.events, ev)
	return ev
}

// ReplaceLastOrAppend replaces the last buffered event in place (reusing its sequence number)
// when match returns true; otherwise it appends ev with a new sequence number.
func (l *EventLog[E]) ReplaceLastOrAppend(ev E, match func(last E) bool) E {
	if n := len(l.events); n > 0 && match(l.events[n-1]) {
		l.setSeq(&ev, l.eventSeq(l.events[n-1]))
		l.events[n-1] = ev
		return ev
	}
	return l.Append(ev)
}

// Len returns the number of events currently retained in the ring buffer.
func (l *EventLog[E]) Len() int { return len(l.events) }

// Spec configures how RunStore reads summaries, orders runs, and clones run details.
type Spec[S, E, R any] struct {
	MaxRuns     int
	MaxEvents   int
	Summary     func(*R) S
	IsRunning   func(S) bool
	StartedAt   func(S) int64
	EventSeq    func(E) int64
	SetEventSeq func(*E, int64)
	CloneRun    func(R, []E) R
}

type entry[E, R any] struct {
	run R
	log EventLog[E]
}

// RunStore holds recent runs of type R with summary S and event stream E.
type RunStore[S, E, R any] struct {
	spec  Spec[S, E, R]
	mu    sync.Mutex
	runs  map[string]*entry[E, R]
	order []string
}

// New creates a RunStore with the given Spec (defaulting MaxRuns=50, MaxEvents=500).
func New[S, E, R any](spec Spec[S, E, R]) *RunStore[S, E, R] {
	if spec.MaxRuns <= 0 {
		spec.MaxRuns = DefaultMaxRuns
	}
	if spec.MaxEvents <= 0 {
		spec.MaxEvents = DefaultMaxEvents
	}
	return &RunStore[S, E, R]{
		spec: spec,
		runs: make(map[string]*entry[E, R]),
	}
}

// Mutate looks up or creates the run for id, applies fn, evicts old runs, and returns the updated summary.
func (s *RunStore[S, E, R]) Mutate(id string, create func() (R, bool), fn func(run *R, log *EventLog[E])) (S, bool) {
	var zero S
	if s == nil || !ValidID(id) {
		return zero, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.runs[id]
	if !ok {
		r, allow := create()
		if !allow {
			return zero, false
		}
		e = &entry[E, R]{
			run: r,
			log: EventLog[E]{
				maxEvents: s.spec.MaxEvents,
				eventSeq:  s.spec.EventSeq,
				setSeq:    s.spec.SetEventSeq,
			},
		}
		s.runs[id] = e
		s.order = append(s.order, id)
	}
	fn(&e.run, &e.log)
	sum := s.spec.Summary(&e.run)
	s.evictLocked()
	return sum, true
}

func (s *RunStore[S, E, R]) evictLocked() {
	for len(s.order) > s.spec.MaxRuns {
		victim := -1
		for i, id := range s.order {
			if e := s.runs[id]; e != nil && !s.spec.IsRunning(s.spec.Summary(&e.run)) {
				victim = i
				break
			}
		}
		if victim < 0 {
			victim = 0
		}
		id := s.order[victim]
		s.order = slices.Delete(s.order, victim, victim+1)
		delete(s.runs, id)
	}
}

// List returns run summaries ordered with running entries first, then StartedAt descending.
func (s *RunStore[S, E, R]) List() []S {
	if s == nil {
		return []S{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]S, 0, len(s.order))
	for _, id := range s.order {
		if e := s.runs[id]; e != nil {
			out = append(out, s.spec.Summary(&e.run))
		}
	}
	slices.SortStableFunc(out, func(a, b S) int {
		ar, br := s.spec.IsRunning(a), s.spec.IsRunning(b)
		if ar != br {
			if ar {
				return -1
			}
			return 1
		}
		at, bt := s.spec.StartedAt(a), s.spec.StartedAt(b)
		switch {
		case at > bt:
			return -1
		case at < bt:
			return 1
		default:
			return 0
		}
	})
	return out
}

// Get returns a cloned snapshot of the run with all buffered events.
func (s *RunStore[S, E, R]) Get(id string) (R, bool) {
	var zero R
	if s == nil || !ValidID(id) {
		return zero, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.runs[id]
	if !ok {
		return zero, false
	}
	return s.spec.CloneRun(e.run, cloneEvents(e.log.events)), true
}

// GetAfter returns events with seq > afterSeq, or all buffered events with reset=true
// when the ring buffer has evicted past afterSeq or sequence numbers reset.
func (s *RunStore[S, E, R]) GetAfter(id string, afterSeq int64) (R, bool, bool) {
	var zero R
	if s == nil || !ValidID(id) {
		return zero, false, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.runs[id]
	if !ok {
		return zero, false, false
	}
	if afterSeq > e.log.nextSeq || (len(e.log.events) > 0 && afterSeq < s.spec.EventSeq(e.log.events[0])-1) {
		return s.spec.CloneRun(e.run, cloneEvents(e.log.events)), true, true
	}
	filtered := make([]E, 0)
	for _, ev := range e.log.events {
		if s.spec.EventSeq(ev) > afterSeq {
			filtered = append(filtered, ev)
		}
	}
	return s.spec.CloneRun(e.run, filtered), false, true
}

func cloneEvents[E any](src []E) []E {
	if len(src) == 0 {
		return []E{}
	}
	out := make([]E, len(src))
	copy(out, src)
	return out
}
