package runstore

import (
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

type testSummary struct {
	ID        string
	Running   bool
	StartedAt int64
}

type testEvent struct {
	Seq  int64
	Kind string
	Text string
}

type testRun struct {
	testSummary
	Events []testEvent
}

func newTestStore(maxRuns, maxEvents int) *RunStore[testSummary, testEvent, testRun] {
	return New(Spec[testSummary, testEvent, testRun]{
		MaxRuns:     maxRuns,
		MaxEvents:   maxEvents,
		Summary:     func(r *testRun) testSummary { return r.testSummary },
		IsRunning:   func(s testSummary) bool { return s.Running },
		StartedAt:   func(s testSummary) int64 { return s.StartedAt },
		EventSeq:    func(e testEvent) int64 { return e.Seq },
		SetEventSeq: func(e *testEvent, seq int64) { e.Seq = seq },
		CloneRun: func(r testRun, evs []testEvent) testRun {
			r.Events = evs
			return r
		},
	})
}

func TestListOrderingAndEviction(t *testing.T) {
	st := newTestStore(3, 4)

	addRun := func(id string, running bool, startedAt int64) {
		t.Helper()
		_, ok := st.Mutate(id, func() (testRun, bool) {
			return testRun{testSummary: testSummary{ID: id, Running: running, StartedAt: startedAt}}, true
		}, func(r *testRun, log *EventLog[testEvent]) {
			r.Running = running
			log.Append(testEvent{Kind: "start", Text: id})
		})
		if !ok {
			t.Fatalf("Mutate(%s) returned false", id)
		}
	}

	addRun("done-old", false, 100)
	addRun("run-early", true, 200)
	addRun("done-new", false, 300)

	got := st.List()
	ids := []string{got[0].ID, got[1].ID, got[2].ID}
	if !slices.Equal(ids, []string{"run-early", "done-new", "done-old"}) {
		t.Fatalf("List order = %v, want [run-early done-new done-old]", ids)
	}

	addRun("run-late", true, 400)
	got = st.List()
	ids = []string{got[0].ID, got[1].ID, got[2].ID}
	if !slices.Equal(ids, []string{"run-late", "run-early", "done-new"}) {
		t.Fatalf("after 1st eviction = %v, want [run-late run-early done-new]", ids)
	}

	addRun("run-newest", true, 500)
	got = st.List()
	ids = []string{got[0].ID, got[1].ID, got[2].ID}
	if !slices.Equal(ids, []string{"run-newest", "run-late", "run-early"}) {
		t.Fatalf("after 2nd eviction = %v, want [run-newest run-late run-early]", ids)
	}

	addRun("run-fourth", true, 600)
	got = st.List()
	ids = []string{got[0].ID, got[1].ID, got[2].ID}
	if !slices.Equal(ids, []string{"run-fourth", "run-newest", "run-late"}) {
		t.Fatalf("after all-running eviction = %v, want [run-fourth run-newest run-late]", ids)
	}
}

func TestEventLogReplaceAndGetAfterRingReset(t *testing.T) {
	st := newTestStore(10, 3)
	st.Mutate("r1", func() (testRun, bool) {
		return testRun{testSummary: testSummary{ID: "r1", Running: true, StartedAt: 1}}, true
	}, func(_ *testRun, log *EventLog[testEvent]) {
		e1 := log.Append(testEvent{Kind: "delta", Text: "a"})
		e2 := log.ReplaceLastOrAppend(testEvent{Kind: "delta", Text: "ab"}, func(last testEvent) bool {
			return last.Kind == "delta"
		})
		if e1.Seq != 1 || e2.Seq != 1 || log.Len() != 1 {
			t.Fatalf("replace in place failed: e1=%+v e2=%+v len=%d", e1, e2, log.Len())
		}
		e3 := log.ReplaceLastOrAppend(testEvent{Kind: "tool", Text: "x"}, func(last testEvent) bool {
			return last.Kind == "tool"
		})
		if e3.Seq != 2 || log.Len() != 2 {
			t.Fatalf("append on mismatch failed: e3=%+v len=%d", e3, log.Len())
		}
		log.Append(testEvent{Kind: "m", Text: "3"})
		log.Append(testEvent{Kind: "m", Text: "4"})
		log.Append(testEvent{Kind: "m", Text: "5"})
	})

	inc, reset, ok := st.GetAfter("r1", 3)
	if !ok || reset || len(inc.Events) != 2 || inc.Events[0].Seq != 4 || inc.Events[1].Seq != 5 {
		t.Fatalf("GetAfter(3) = %+v reset=%v ok=%v", inc.Events, reset, ok)
	}

	evicted, reset, ok := st.GetAfter("r1", 1)
	if !ok || !reset || len(evicted.Events) != 3 || evicted.Events[0].Seq != 3 {
		t.Fatalf("GetAfter(1) = %+v reset=%v ok=%v", evicted.Events, reset, ok)
	}

	ahead, reset, ok := st.GetAfter("r1", 99)
	if !ok || !reset || len(ahead.Events) != 3 {
		t.Fatalf("GetAfter(99) = %+v reset=%v ok=%v", ahead.Events, reset, ok)
	}
}

func TestValidIDAndUTF8RuneTruncation(t *testing.T) {
	for _, id := range []string{"a", "wf-1_2.3", strings.Repeat("x", 100)} {
		if !ValidID(id) {
			t.Errorf("ValidID(%q) = false, want true", id)
		}
	}
	for _, id := range []string{"", strings.Repeat("x", 101), "../bad", "a/b", "a b", "a:b", "中文"} {
		if ValidID(id) {
			t.Errorf("ValidID(%q) = true, want false", id)
		}
	}

	multi := "你好世界🚀🎉测试"
	if got := TruncateRunes(multi, 4); got != "你好世界" || !utf8.ValidString(got) {
		t.Fatalf("TruncateRunes(4) = %q", got)
	}
	if got := TruncateRunes(multi, 20); got != multi {
		t.Fatalf("TruncateRunes(20) = %q", got)
	}
	if got := TruncateTailRunes(multi, 4); got != "🚀🎉测试" || !utf8.ValidString(got) {
		t.Fatalf("TruncateTailRunes(4) = %q", got)
	}
	if got := TruncateTailRunes(multi, 20); got != multi {
		t.Fatalf("TruncateTailRunes(20) = %q", got)
	}
}

func TestNilReceiverSafety(t *testing.T) {
	var st *RunStore[testSummary, testEvent, testRun]
	if _, ok := st.Mutate("id", func() (testRun, bool) { return testRun{}, true }, func(*testRun, *EventLog[testEvent]) {}); ok {
		t.Fatal("nil Mutate returned true")
	}
	if list := st.List(); list == nil || len(list) != 0 {
		t.Fatalf("nil List = %#v, want empty non-nil slice", list)
	}
	if _, ok := st.Get("id"); ok {
		t.Fatal("nil Get returned true")
	}
	if _, _, ok := st.GetAfter("id", 0); ok {
		t.Fatal("nil GetAfter returned true")
	}
}

func TestGetIsolationDefaultsAndConcurrentAccess(t *testing.T) {
	// Default limits when MaxRuns <= 0 and MaxEvents <= 0.
	st := newTestStore(0, -5)

	if _, ok := st.Get("missing"); ok {
		t.Fatal("Get(missing) returned true")
	}
	if _, ok := st.Get("../invalid"); ok {
		t.Fatal("Get(invalid) returned true")
	}

	for i := range DefaultMaxRuns + 3 {
		id := fmt.Sprintf("run-%03d", i)
		st.Mutate(id, func() (testRun, bool) {
			return testRun{testSummary: testSummary{ID: id, Running: false, StartedAt: int64(i + 1)}}, true
		}, func(_ *testRun, log *EventLog[testEvent]) {
			log.Append(testEvent{Kind: "start", Text: id})
		})
	}
	if got := len(st.List()); got != DefaultMaxRuns {
		t.Fatalf("default MaxRuns cap = %d, want %d", got, DefaultMaxRuns)
	}

	// DefaultMaxEvents cap + Get hit + cloned slice isolation.
	targetID := fmt.Sprintf("run-%03d", DefaultMaxRuns+2)
	st.Mutate(targetID, func() (testRun, bool) { return testRun{}, false }, func(_ *testRun, log *EventLog[testEvent]) {
		for i := range DefaultMaxEvents + 4 {
			log.Append(testEvent{Kind: "tick", Text: fmt.Sprintf("ev-%d", i)})
		}
	})
	gotRun, ok := st.Get(targetID)
	if !ok || len(gotRun.Events) != DefaultMaxEvents {
		t.Fatalf("Get(%s) ok=%v len=%d, want true/%d", targetID, ok, len(gotRun.Events), DefaultMaxEvents)
	}
	origFirst := gotRun.Events[0].Text
	gotRun.Events[0].Text = "mutated"
	gotRun.Events = append(gotRun.Events, testEvent{Seq: 9999, Kind: "extra"})
	freshRun, ok := st.Get(targetID)
	if !ok || len(freshRun.Events) != DefaultMaxEvents || freshRun.Events[0].Text != origFirst {
		t.Fatalf("Get returned non-isolated slice: len=%d first=%q want %d/%q", len(freshRun.Events), freshRun.Events[0].Text, DefaultMaxEvents, origFirst)
	}

	// Concurrent Mutate / List / Get / GetAfter stress under -race.
	conc := newTestStore(16, 32)
	const workers = 8
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := range workers {
		go func(w int) {
			defer wg.Done()
			id := fmt.Sprintf("c-%d", w)
			for i := range 40 {
				conc.Mutate(id, func() (testRun, bool) {
					return testRun{testSummary: testSummary{ID: id, Running: true, StartedAt: int64(w + 1)}}, true
				}, func(r *testRun, log *EventLog[testEvent]) {
					r.Running = i < 39
					log.Append(testEvent{Kind: "m", Text: fmt.Sprintf("%d", i)})
				})
				_ = conc.List()
				_, _ = conc.Get(id)
				_, _, _ = conc.GetAfter(id, int64(i/2))
			}
		}(w)
	}
	wg.Wait()
	if got := len(conc.List()); got != workers {
		t.Fatalf("concurrent list len = %d, want %d", got, workers)
	}
}
