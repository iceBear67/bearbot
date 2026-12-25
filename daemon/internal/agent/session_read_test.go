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

func appendFile(t *testing.T, path, content string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(content)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		t.Fatal(err)
	}
}

func mustReadPage(t *testing.T, dir, sid string, q SessionEventsQuery) SessionEventsPage {
	t.Helper()
	p, err := readSessionJSONLPage(dir, sid, q)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func requireEventIDs(t *testing.T, p SessionEventsPage, want string) {
	t.Helper()
	if got := strings.Join(extractEventIDs(t, p.Events), ","); got != want {
		t.Fatalf("events = %s, want %s", got, want)
	}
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
	p1 := mustReadPage(t, dir, sid, SessionEventsQuery{Limit: 4})
	if !p1.Reset || !p1.HasMore || p1.StartOffset <= 0 || p1.NextOffset <= p1.StartOffset {
		t.Fatalf("unexpected tail page metadata: %+v", p1)
	}
	requireEventIDs(t, p1, "e7,e8,e9,e10")

	// 2. Incremental sync with no new lines
	pNoop := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 10, After: int64Ptr(p1.NextOffset)})
	if pNoop.Reset || len(pNoop.Events) != 0 || pNoop.NextOffset != p1.NextOffset {
		t.Fatalf("noop incremental = %+v, want empty non-reset at offset %d", pNoop, p1.NextOffset)
	}

	// 3. Append 2 complete lines + 1 incomplete trailing line
	appendFile(t, filePath, `{"id":"e11","type":"message"}`+"\n"+`{"id":"e12","type":"message"}`+"\n"+`{"id":"e13","partial`)
	pInc1 := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 10, After: int64Ptr(p1.NextOffset)})
	if pInc1.Reset {
		t.Fatalf("unexpected reset on incremental append: %+v", pInc1)
	}
	requireEventIDs(t, pInc1, "e11,e12")

	// Complete the partial trailing line
	appendFile(t, filePath, `":"ok"}`+"\n")
	pInc2 := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 10, After: int64Ptr(pInc1.NextOffset)})
	if pInc2.Reset {
		t.Fatalf("unexpected reset after completing partial line: %+v", pInc2)
	}
	requireEventIDs(t, pInc2, "e13")

	// 4. Backward pagination with before until BOF
	pPrev1 := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 4, Before: int64Ptr(p1.StartOffset)})
	if pPrev1.Reset || !pPrev1.HasMore || pPrev1.StartOffset <= 0 {
		t.Fatalf("prev1 metadata = %+v", pPrev1)
	}
	requireEventIDs(t, pPrev1, "e3,e4,e5,e6")

	pPrev2 := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 4, Before: int64Ptr(pPrev1.StartOffset)})
	if pPrev2.Reset || pPrev2.HasMore || pPrev2.StartOffset != 0 {
		t.Fatalf("prev2 metadata = %+v, want startOffset=0 hasMore=false", pPrev2)
	}
	requireEventIDs(t, pPrev2, "e1,e2")
}

func TestReadSessionJSONLPageByteWindowAndOversizedLines(t *testing.T) {
	dir := t.TempDir()

	// 1. Multiple ~20 KiB lines with 64 KiB MaxBytes: window cuts across line 2,
	//    returning complete lines 3..5, and before=startOffset seamlessly loads lines 1..2.
	sid1 := "bearbot-20261222-win1"
	pad20K := strings.Repeat("a", 20*1024)
	var b strings.Builder
	for i := 1; i <= 5; i++ {
		fmt.Fprintf(&b, `{"id":"k%d","text":"%s"}`+"\n", i, pad20K)
	}
	if err := os.WriteFile(filepath.Join(dir, sid1+".jsonl"), []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	pTail := mustReadPage(t, dir, sid1, SessionEventsQuery{Limit: 20, MaxBytes: 64 * 1024})
	if !pTail.Reset || !pTail.HasMore || pTail.StartOffset <= 0 {
		t.Fatalf("64KiB tail metadata = %+v", pTail)
	}
	requireEventIDs(t, pTail, "k3,k4,k5")

	pEarlier := mustReadPage(t, dir, sid1, SessionEventsQuery{SessionID: sid1, Limit: 20, MaxBytes: 64 * 1024, Before: int64Ptr(pTail.StartOffset)})
	if pEarlier.Reset || pEarlier.HasMore || pEarlier.StartOffset != 0 {
		t.Fatalf("64KiB earlier metadata = %+v", pEarlier)
	}
	requireEventIDs(t, pEarlier, "k1,k2")

	// 2. Oversized line (>MaxBytes, <=SessionEventsMaxLineBytes) does NOT stop pagination:
	//    tail returns trailing small line, first before returns the oversized line with HasMore=true,
	//    and second before continues seamlessly to earlier lines all the way to BOF.
	sid2 := "bearbot-20261222-big"
	f2 := filepath.Join(dir, sid2+".jsonl")
	bigLine := fmt.Sprintf(`{"id":"b2","text":"%s"}`+"\n", strings.Repeat("b", 100*1024))
	bigContent := `{"id":"b1","text":"small"}` + "\n" + bigLine + `{"id":"b3","text":"after-big"}` + "\n"
	if err := os.WriteFile(f2, []byte(bigContent), 0o644); err != nil {
		t.Fatal(err)
	}

	pBigTail := mustReadPage(t, dir, sid2, SessionEventsQuery{Limit: 20, MaxBytes: 64 * 1024})
	if !pBigTail.Reset || !pBigTail.HasMore || pBigTail.StartOffset <= 0 {
		t.Fatalf("oversized middle tail = %+v", pBigTail)
	}
	requireEventIDs(t, pBigTail, "b3")

	pBigMid := mustReadPage(t, dir, sid2, SessionEventsQuery{SessionID: sid2, Limit: 20, MaxBytes: 64 * 1024, Before: int64Ptr(pBigTail.StartOffset)})
	if pBigMid.Reset || !pBigMid.HasMore || pBigMid.StartOffset <= 0 {
		t.Fatalf("oversized middle page = %+v", pBigMid)
	}
	requireEventIDs(t, pBigMid, "b2")

	pBigHead := mustReadPage(t, dir, sid2, SessionEventsQuery{SessionID: sid2, Limit: 20, MaxBytes: 64 * 1024, Before: int64Ptr(pBigMid.StartOffset)})
	if pBigHead.Reset || pBigHead.HasMore || pBigHead.StartOffset != 0 {
		t.Fatalf("oversized head page = %+v", pBigHead)
	}
	requireEventIDs(t, pBigHead, "b1")

	// 3. Oversized trailing line at EOF returns that line with HasMore=true and picks up subsequent appends.
	sid2b := "bearbot-20261222-big-eof"
	f2b := filepath.Join(dir, sid2b+".jsonl")
	bigEOFContent := `{"id":"e1","text":"small"}` + "\n" + bigLine
	if err := os.WriteFile(f2b, []byte(bigEOFContent), 0o644); err != nil {
		t.Fatal(err)
	}

	pBigEOF := mustReadPage(t, dir, sid2b, SessionEventsQuery{Limit: 20, MaxBytes: 64 * 1024})
	if !pBigEOF.Reset || !pBigEOF.HasMore || pBigEOF.StartOffset <= 0 || pBigEOF.NextOffset != int64(len(bigEOFContent)) {
		t.Fatalf("oversized trailing line = %+v", pBigEOF)
	}
	requireEventIDs(t, pBigEOF, "b2")

	pBigEOFPrev := mustReadPage(t, dir, sid2b, SessionEventsQuery{SessionID: sid2b, Limit: 20, MaxBytes: 64 * 1024, Before: int64Ptr(pBigEOF.StartOffset)})
	if pBigEOFPrev.Reset || pBigEOFPrev.HasMore || pBigEOFPrev.StartOffset != 0 {
		t.Fatalf("oversized trailing prev = %+v", pBigEOFPrev)
	}
	requireEventIDs(t, pBigEOFPrev, "e1")

	appendFile(t, f2b, `{"id":"e3","text":"after-big"}`+"\n")
	pAfterBig := mustReadPage(t, dir, sid2b, SessionEventsQuery{SessionID: sid2b, Limit: 20, MaxBytes: 64 * 1024, After: int64Ptr(pBigEOF.NextOffset)})
	if pAfterBig.Reset {
		t.Fatalf("unexpected reset after oversized line: %+v", pAfterBig)
	}
	requireEventIDs(t, pAfterBig, "e3")

	// 4. Oversized invalid JSON line (>MaxBytes) is skipped rather than cutting off earlier valid lines.
	sidInvalid := "bearbot-20261222-invalid-big"
	invalidContent := `{"id":"v1"}` + "\n" + strings.Repeat("x", 100*1024) + "\n" + `{"id":"v2"}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, sidInvalid+".jsonl"), []byte(invalidContent), 0o644); err != nil {
		t.Fatal(err)
	}
	pInvTail := mustReadPage(t, dir, sidInvalid, SessionEventsQuery{Limit: 20, MaxBytes: 64 * 1024})
	requireEventIDs(t, pInvTail, "v2")
	if !pInvTail.HasMore {
		t.Fatalf("invalid big tail expected HasMore=true: %+v", pInvTail)
	}
	pInvPrev := mustReadPage(t, dir, sidInvalid, SessionEventsQuery{SessionID: sidInvalid, Limit: 20, MaxBytes: 64 * 1024, Before: int64Ptr(pInvTail.StartOffset)})
	if pInvPrev.Reset || pInvPrev.HasMore || pInvPrev.StartOffset != 0 {
		t.Fatalf("invalid big prev = %+v", pInvPrev)
	}
	requireEventIDs(t, pInvPrev, "v1")

	// 5. Oversized incomplete trailing line at EOF rewinds NextOffset to its start while still loading earlier lines.
	sidPartialBig := "bearbot-20261222-partial-big"
	fPartialBig := filepath.Join(dir, sidPartialBig+".jsonl")
	prefix := `{"id":"p1"}` + "\n"
	partialLine := `{"id":"p2","text":"` + strings.Repeat("z", 100*1024)
	if err := os.WriteFile(fPartialBig, []byte(prefix+partialLine), 0o644); err != nil {
		t.Fatal(err)
	}
	pPartial := mustReadPage(t, dir, sidPartialBig, SessionEventsQuery{Limit: 20, MaxBytes: 64 * 1024})
	if !pPartial.Reset || pPartial.HasMore || pPartial.NextOffset != int64(len(prefix)) {
		t.Fatalf("oversized partial = %+v, want nextOffset=%d", pPartial, len(prefix))
	}
	requireEventIDs(t, pPartial, "p1")
	appendFile(t, fPartialBig, `"}`+"\n")
	pPartialDone := mustReadPage(t, dir, sidPartialBig, SessionEventsQuery{SessionID: sidPartialBig, Limit: 20, MaxBytes: 256 * 1024, After: int64Ptr(pPartial.NextOffset)})
	if pPartialDone.Reset {
		t.Fatalf("unexpected reset completing oversized partial: %+v", pPartialDone)
	}
	requireEventIDs(t, pPartialDone, "p2")

	// 6. Incremental after with >MaxBytes delta triggers reset capped to SessionEventsDefaultLimit
	sid3 := "bearbot-20261222-inc-overflow"
	var b3 strings.Builder
	pad3K := strings.Repeat("c", 3*1024)
	for i := 1; i <= 50; i++ {
		fmt.Fprintf(&b3, `{"id":"c%d","text":"%s"}`+"\n", i, pad3K)
	}
	if err := os.WriteFile(filepath.Join(dir, sid3+".jsonl"), []byte(b3.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	pIncOverflow := mustReadPage(t, dir, sid3, SessionEventsQuery{SessionID: sid3, Limit: 80, MaxBytes: 64 * 1024, After: int64Ptr(0)})
	if !pIncOverflow.Reset || !pIncOverflow.HasMore || len(pIncOverflow.Events) > SessionEventsDefaultLimit || len(pIncOverflow.Events) == 0 {
		t.Fatalf("incremental byte overflow = %+v", pIncOverflow)
	}
}

func TestReadSessionJSONLPageResetsAndPartialTail(t *testing.T) {
	dir := t.TempDir()
	sid1, sid2 := "bearbot-20261222-s1", "bearbot-20261222-s2"
	f1, f2 := filepath.Join(dir, sid1+".jsonl"), filepath.Join(dir, sid2+".jsonl")

	content := strings.Join([]string{
		`{"id":"m1","text":"first"}`,
		`{"id":"m2","text":"second"}`,
		`{"id":"m3","text":"third"}`,
		`{"id":"m4","text":"fourth"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(f1, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	p := mustReadPage(t, dir, sid1, SessionEventsQuery{Limit: 3})

	// Overflow on incremental after (more than limit new lines) triggers reset to tail
	pOverflow := mustReadPage(t, dir, sid1, SessionEventsQuery{SessionID: sid1, Limit: 2, After: int64Ptr(0)})
	if !pOverflow.Reset || !pOverflow.HasMore {
		t.Fatalf("overflow expected reset=true hasMore=true: %+v", pOverflow)
	}
	requireEventIDs(t, pOverflow, "m3,m4")

	// Offset not aligned to newline triggers reset
	if pMis := mustReadPage(t, dir, sid1, SessionEventsQuery{SessionID: sid1, Limit: 2, After: int64Ptr(5)}); !pMis.Reset {
		t.Fatalf("misaligned offset expected reset=true: %+v", pMis)
	}

	// Session ID switch triggers reset to new session
	if err := os.WriteFile(f2, []byte(`{"id":"n1","type":"session"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pSwitch := mustReadPage(t, dir, sid2, SessionEventsQuery{SessionID: sid1, Limit: 10, After: int64Ptr(p.NextOffset)})
	if !pSwitch.Reset || pSwitch.SessionID != sid2 || pSwitch.HasMore {
		t.Fatalf("session switch metadata = %+v", pSwitch)
	}
	requireEventIDs(t, pSwitch, "n1")

	// Missing session file yet with after=0 for same session does not reset
	pEmpty := mustReadPage(t, dir, "bearbot-new-empty", SessionEventsQuery{SessionID: "bearbot-new-empty", Limit: 10, After: int64Ptr(0)})
	if pEmpty.Reset || len(pEmpty.Events) != 0 || pEmpty.NextOffset != 0 {
		t.Fatalf("empty same-session after=0 = %+v", pEmpty)
	}

	// File truncated smaller than cursor triggers reset
	if err := os.WriteFile(f1, []byte(`{"id":"trunc1","type":"message"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pTrunc := mustReadPage(t, dir, sid1, SessionEventsQuery{SessionID: sid1, Limit: 10, After: int64Ptr(p.NextOffset)})
	if !pTrunc.Reset || pTrunc.HasMore {
		t.Fatalf("truncated file metadata = %+v", pTrunc)
	}
	requireEventIDs(t, pTrunc, "trunc1")

	// Tail load with incomplete trailing line keeps nextOffset before the partial line
	sid3 := "bearbot-20261222-s3"
	f3 := filepath.Join(dir, sid3+".jsonl")
	if err := os.WriteFile(f3, []byte(`{"id":"t1"}`+"\n"+`{"id":"t2","incomplete`), 0o644); err != nil {
		t.Fatal(err)
	}
	pTailPartial := mustReadPage(t, dir, sid3, SessionEventsQuery{Limit: 10})
	requireEventIDs(t, pTailPartial, "t1")
	if pTailPartial.NextOffset != int64(len(`{"id":"t1"}`+"\n")) {
		t.Fatalf("tail partial nextOffset = %d, want %d", pTailPartial.NextOffset, len(`{"id":"t1"}`+"\n"))
	}
	appendFile(t, f3, `":true}`+"\n")
	pTailAfter := mustReadPage(t, dir, sid3, SessionEventsQuery{SessionID: sid3, Limit: 10, After: int64Ptr(pTailPartial.NextOffset)})
	if pTailAfter.Reset {
		t.Fatalf("unexpected reset reading completed tail line: %+v", pTailAfter)
	}
	requireEventIDs(t, pTailAfter, "t2")
}

func TestReadSessionJSONLPageBeforeEdgesAndPathTraversal(t *testing.T) {
	dir := t.TempDir()
	sid := "bearbot-20261224-edges"
	content := `{"id":"e1","text":"one"}` + "\n" + `{"id":"e2","text":"two"}` + "\n" + `{"id":"e3","text":"three"}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, sid+".jsonl"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	// Before == 0 returns empty non-reset page at offset 0.
	pZero := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 5, Before: int64Ptr(0)})
	if pZero.Reset || pZero.HasMore || pZero.StartOffset != 0 || pZero.NextOffset != 0 || len(pZero.Events) != 0 {
		t.Fatalf("Before == 0 = %+v", pZero)
	}

	// Before < 0 triggers reset to tail.
	pNeg := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 2, Before: int64Ptr(-10)})
	if !pNeg.Reset || !pNeg.HasMore {
		t.Fatalf("Before < 0 = %+v, want reset", pNeg)
	}
	requireEventIDs(t, pNeg, "e2,e3")

	// Before > fileSize triggers reset to tail.
	pOver := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 2, Before: int64Ptr(int64(len(content)) + 100)})
	if !pOver.Reset || !pOver.HasMore {
		t.Fatalf("Before > size = %+v, want reset", pOver)
	}
	requireEventIDs(t, pOver, "e2,e3")

	// Misaligned Before (not immediately after '\n') triggers reset to tail.
	pMis := mustReadPage(t, dir, sid, SessionEventsQuery{SessionID: sid, Limit: 2, Before: int64Ptr(5)})
	if !pMis.Reset {
		t.Fatalf("misaligned Before = %+v, want reset", pMis)
	}
	requireEventIDs(t, pMis, "e2,e3")

	// findSessionJSONL rejects path traversal / separator characters.
	for _, badSID := range []string{"", "../secret", "a/b", `a\b`, "a\x00b", "foo..bar"} {
		got, err := findSessionJSONL(dir, badSID)
		if err != nil || got != "" {
			t.Errorf("findSessionJSONL(%q) = %q, %v; want empty, nil", badSID, got, err)
		}
	}
}
