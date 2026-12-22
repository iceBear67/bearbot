package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func int64Ptr(v int64) *int64 { return &v }

func extractEventIDs(t *testing.T, events []json.RawMessage) []string {
	t.Helper()
	ids := make([]string, 0, len(events))
	for _, raw := range events {
		var obj struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &obj); err != nil {
			t.Fatalf("unmarshal event %q: %v", string(raw), err)
		}
		ids = append(ids, obj.ID)
	}
	return ids
}

func TestReadSessionJSONLPagePaginationAndIncremental(t *testing.T) {
	dir := t.TempDir()
	sid := "bearbot-20261222-test1"
	filePath := filepath.Join(dir, "2026-12-22T00-00-00_"+sid+".jsonl")

	var b strings.Builder
	for i := 1; i <= 10; i++ {
		fmt.Fprintf(&b, `{"id":"e%d","type":"message"}`+"\n", i)
	}
	if err := os.WriteFile(filePath, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Tail load: last 4 events (e7..e10)
	p1, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{Limit: 4})
	if err != nil {
		t.Fatal(err)
	}
	if !p1.Reset || !p1.HasMore || p1.StartOffset <= 0 || p1.NextOffset <= p1.StartOffset {
		t.Fatalf("unexpected tail page metadata: %+v", p1)
	}
	if got := strings.Join(extractEventIDs(t, p1.Events), ","); got != "e7,e8,e9,e10" {
		t.Fatalf("tail events = %s, want e7,e8,e9,e10", got)
	}

	// 2. Incremental sync with no new lines
	pNoop, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{
		SessionID: sid,
		Limit:     10,
		After:     int64Ptr(p1.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pNoop.Reset || len(pNoop.Events) != 0 || pNoop.NextOffset != p1.NextOffset {
		t.Fatalf("noop incremental = %+v, want empty non-reset at offset %d", pNoop, p1.NextOffset)
	}

	// 3. Append 2 complete lines + 1 incomplete trailing line
	f, err := os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"id":"e11","type":"message"}` + "\n" + `{"id":"e12","type":"message"}` + "\n" + `{"id":"e13","partial`); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()

	pInc1, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{
		SessionID: sid,
		Limit:     10,
		After:     int64Ptr(p1.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pInc1.Reset {
		t.Fatalf("unexpected reset on incremental append: %+v", pInc1)
	}
	if got := strings.Join(extractEventIDs(t, pInc1.Events), ","); got != "e11,e12" {
		t.Fatalf("inc1 events = %s, want e11,e12", got)
	}

	// Complete the partial trailing line
	f, err = os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`":"ok"}` + "\n"); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()

	pInc2, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{
		SessionID: sid,
		Limit:     10,
		After:     int64Ptr(pInc1.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pInc2.Reset {
		t.Fatalf("unexpected reset after completing partial line: %+v", pInc2)
	}
	if got := strings.Join(extractEventIDs(t, pInc2.Events), ","); got != "e13" {
		t.Fatalf("inc2 events = %s, want e13", got)
	}

	// 4. Backward pagination with before until BOF
	pPrev1, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{
		SessionID: sid,
		Limit:     4,
		Before:    int64Ptr(p1.StartOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pPrev1.Reset || !pPrev1.HasMore || pPrev1.StartOffset <= 0 {
		t.Fatalf("prev1 metadata = %+v", pPrev1)
	}
	if got := strings.Join(extractEventIDs(t, pPrev1.Events), ","); got != "e3,e4,e5,e6" {
		t.Fatalf("prev1 events = %s, want e3,e4,e5,e6", got)
	}

	pPrev2, err := readSessionJSONLPage(dir, sid, SessionEventsQuery{
		SessionID: sid,
		Limit:     4,
		Before:    int64Ptr(pPrev1.StartOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pPrev2.Reset || pPrev2.HasMore || pPrev2.StartOffset != 0 {
		t.Fatalf("prev2 metadata = %+v, want startOffset=0 hasMore=false", pPrev2)
	}
	if got := strings.Join(extractEventIDs(t, pPrev2.Events), ","); got != "e1,e2" {
		t.Fatalf("prev2 events = %s, want e1,e2", got)
	}
}

func TestReadSessionJSONLPageResetsAndMultiChunkLine(t *testing.T) {
	dir := t.TempDir()
	sid1 := "bearbot-20261222-s1"
	sid2 := "bearbot-20261222-s2"
	f1 := filepath.Join(dir, sid1+".jsonl")
	f2 := filepath.Join(dir, sid2+".jsonl")

	// Include a >140 KiB line spanning multiple 64 KiB backward read chunks.
	bigPayload := strings.Repeat("x", 140*1024)
	content := strings.Join([]string{
		`{"id":"m1","text":"first"}`,
		fmt.Sprintf(`{"id":"m2","text":"%s"}`, bigPayload),
		`{"id":"m3","text":"third"}`,
		`{"id":"m4","text":"fourth"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(f1, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	// Read last 3 lines across chunk boundaries
	p, err := readSessionJSONLPage(dir, sid1, SessionEventsQuery{Limit: 3})
	if err != nil {
		t.Fatal(err)
	}
	if !p.Reset || !p.HasMore || p.StartOffset <= 0 {
		t.Fatalf("multi-chunk tail metadata = %+v", p)
	}
	if got := strings.Join(extractEventIDs(t, p.Events), ","); got != "m2,m3,m4" {
		t.Fatalf("multi-chunk tail = %s, want m2,m3,m4", got)
	}
	pHead, err := readSessionJSONLPage(dir, sid1, SessionEventsQuery{
		SessionID: sid1,
		Limit:     3,
		Before:    int64Ptr(p.StartOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pHead.Reset || pHead.HasMore || pHead.StartOffset != 0 {
		t.Fatalf("multi-chunk head metadata = %+v", pHead)
	}
	if got := strings.Join(extractEventIDs(t, pHead.Events), ","); got != "m1" {
		t.Fatalf("multi-chunk head = %s, want m1", got)
	}

	// Overflow on incremental after (more than limit new lines) triggers reset to tail
	pOverflow, err := readSessionJSONLPage(dir, sid1, SessionEventsQuery{
		SessionID: sid1,
		Limit:     2,
		After:     int64Ptr(0),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !pOverflow.Reset || !pOverflow.HasMore {
		t.Fatalf("overflow expected reset=true hasMore=true: %+v", pOverflow)
	}
	if got := strings.Join(extractEventIDs(t, pOverflow.Events), ","); got != "m3,m4" {
		t.Fatalf("overflow events = %s, want m3,m4", got)
	}

	// Offset not aligned to newline triggers reset
	pMisaligned, err := readSessionJSONLPage(dir, sid1, SessionEventsQuery{
		SessionID: sid1,
		Limit:     2,
		After:     int64Ptr(5),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !pMisaligned.Reset {
		t.Fatalf("misaligned offset expected reset=true: %+v", pMisaligned)
	}

	// Session ID switch triggers reset to new session
	if err := os.WriteFile(f2, []byte(`{"id":"n1","type":"session"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pSwitch, err := readSessionJSONLPage(dir, sid2, SessionEventsQuery{
		SessionID: sid1,
		Limit:     10,
		After:     int64Ptr(p.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !pSwitch.Reset || pSwitch.SessionID != sid2 || pSwitch.HasMore {
		t.Fatalf("session switch metadata = %+v", pSwitch)
	}
	if got := strings.Join(extractEventIDs(t, pSwitch.Events), ","); got != "n1" {
		t.Fatalf("session switch events = %s, want n1", got)
	}

	// Missing session file yet with after=0 for same session does not reset
	pEmpty, err := readSessionJSONLPage(dir, "bearbot-new-empty", SessionEventsQuery{
		SessionID: "bearbot-new-empty",
		Limit:     10,
		After:     int64Ptr(0),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pEmpty.Reset || len(pEmpty.Events) != 0 || pEmpty.NextOffset != 0 {
		t.Fatalf("empty same-session after=0 = %+v", pEmpty)
	}

	// File truncated smaller than cursor triggers reset
	if err := os.WriteFile(f1, []byte(`{"id":"trunc1","type":"message"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pTrunc, err := readSessionJSONLPage(dir, sid1, SessionEventsQuery{
		SessionID: sid1,
		Limit:     10,
		After:     int64Ptr(p.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !pTrunc.Reset || pTrunc.HasMore {
		t.Fatalf("truncated file metadata = %+v", pTrunc)
	}
	if got := strings.Join(extractEventIDs(t, pTrunc.Events), ","); got != "trunc1" {
		t.Fatalf("truncated file events = %s, want trunc1", got)
	}

	// Tail load with incomplete trailing line keeps nextOffset before the partial line
	sid3 := "bearbot-20261222-s3"
	f3 := filepath.Join(dir, sid3+".jsonl")
	if err := os.WriteFile(f3, []byte(`{"id":"t1"}`+"\n"+`{"id":"t2","incomplete`), 0o644); err != nil {
		t.Fatal(err)
	}
	pTailPartial, err := readSessionJSONLPage(dir, sid3, SessionEventsQuery{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(extractEventIDs(t, pTailPartial.Events), ","); got != "t1" {
		t.Fatalf("tail partial events = %s, want t1", got)
	}
	if pTailPartial.NextOffset != int64(len(`{"id":"t1"}`+"\n")) {
		t.Fatalf("tail partial nextOffset = %d, want %d", pTailPartial.NextOffset, len(`{"id":"t1"}`+"\n"))
	}
	f, err := os.OpenFile(f3, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`":true}` + "\n"); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()
	pTailAfter, err := readSessionJSONLPage(dir, sid3, SessionEventsQuery{
		SessionID: sid3,
		Limit:     10,
		After:     int64Ptr(pTailPartial.NextOffset),
	})
	if err != nil {
		t.Fatal(err)
	}
	if pTailAfter.Reset {
		t.Fatalf("unexpected reset reading completed tail line: %+v", pTailAfter)
	}
	if got := strings.Join(extractEventIDs(t, pTailAfter.Events), ","); got != "t2" {
		t.Fatalf("after completed tail line = %s, want t2", got)
	}
}
