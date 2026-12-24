package telemetry

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestStoreSummaryAndCleanup(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "telemetry.db")
	store, err := OpenStore(dbPath, true)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	now := time.Now()
	today := now.Local().Format("2006-01-02")
	yesterday := now.Local().AddDate(0, 0, -1).Format("2006-01-02")

	if err := store.RecordUsage(UsageEvent{
		TS: now.UnixMilli(), DateLocal: today, Provider: "anthropic", Model: "claude-sonnet",
		ThinkingLevel: "medium", InputTokens: 1000, OutputTokens: 500, CacheReadTokens: 200, CacheWriteTokens: 100,
		CostUSD: 0.015, ThreadID: "telegram:1",
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordUsage(UsageEvent{
		TS: now.AddDate(0, 0, -1).UnixMilli(), DateLocal: yesterday, Provider: "anthropic", Model: "claude-sonnet",
		ThinkingLevel: "off", InputTokens: 400, OutputTokens: 100, CacheReadTokens: 0, CacheWriteTokens: 0,
		CostUSD: 0.005, ThreadID: "telegram:1",
	}); err != nil {
		t.Fatal(err)
	}
	// Old event (> 90 days) should be pruned by Cleanup.
	oldTime := now.AddDate(0, 0, -100)
	if err := store.RecordUsage(UsageEvent{
		TS: oldTime.UnixMilli(), DateLocal: oldTime.Local().Format("2006-01-02"), Provider: "anthropic", Model: "old",
		InputTokens: 9999, OutputTokens: 9999, CostUSD: 9.9, ThreadID: "old",
	}); err != nil {
		t.Fatal(err)
	}

	for i := 1; i <= 10; i++ {
		if err := store.RecordTurn(TurnMetric{
			TS: now.Add(time.Duration(i) * time.Second).UnixMilli(), ThreadID: "telegram:1", ChannelID: "telegram:1",
			TotalMs: int64(i * 100), ModelMs: int64(i * 60), ToolMs: int64(i * 20),
			QueueWaitMs: int64(i * 5), ClassifierMs: int64(i * 3), SettleMs: int64(i * 2), SendMs: int64(i * 10),
			ToolCalls: 2, Status: "completed",
		}); err != nil {
			t.Fatal(err)
		}
	}

	if err := store.Cleanup(now); err != nil {
		t.Fatal(err)
	}

	sum, err := store.Summary(now)
	if err != nil {
		t.Fatal(err)
	}
	if sum.Today.TotalTokens != 1800 || sum.Today.Messages != 1 {
		t.Fatalf("today = %+v", sum.Today)
	}
	if sum.Total.TotalTokens != 2300 || sum.Total.Messages != 2 {
		t.Fatalf("total = %+v", sum.Total)
	}
	if len(sum.Daily) != 14 {
		t.Fatalf("daily len = %d, want 14", len(sum.Daily))
	}
	if sum.Daily[len(sum.Daily)-1].Date != today || sum.Daily[len(sum.Daily)-1].TotalTokens != 1800 {
		t.Fatalf("last daily = %+v", sum.Daily[len(sum.Daily)-1])
	}
	if sum.Latencies.SampleCount != 10 || len(sum.Latencies.Phases) != 7 {
		t.Fatalf("latencies = %+v", sum.Latencies)
	}
	if sum.Latencies.Phases[0].P50Ms != 500 || sum.Latencies.Phases[0].P90Ms != 900 {
		t.Fatalf("total latency phase = %+v", sum.Latencies.Phases[0])
	}
	if len(sum.RecentTurns) != 10 || sum.RecentTurns[0].TotalMs != 100 || sum.RecentTurns[9].TotalMs != 1000 {
		t.Fatalf("recentTurns = %+v", sum.RecentTurns)
	}

	turns, usages, err := store.ThreadMetrics("telegram:1", 20)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 10 || len(usages) != 2 {
		t.Fatalf("thread metrics: turns=%d usages=%d", len(turns), len(usages))
	}
}

func TestStoreSummaryRange(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "telemetry-range.db")
	store, err := OpenStore(dbPath, true)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	loc := time.Now().Location()
	base := time.Date(2026, 6, 15, 12, 0, 0, 0, loc)
	day0 := base.AddDate(0, 0, -5)
	day1 := base.AddDate(0, 0, -2)
	day2 := base

	for _, ev := range []UsageEvent{
		{TS: day0.UnixMilli(), DateLocal: day0.Format("2006-01-02"), Provider: "anthropic", Model: "claude", InputTokens: 100, OutputTokens: 50, CostUSD: 0.002, ThreadID: "t1"},
		{TS: day1.UnixMilli(), DateLocal: day1.Format("2006-01-02"), Provider: "anthropic", Model: "claude", InputTokens: 500, OutputTokens: 200, CacheReadTokens: 100, CostUSD: 0.01, ThreadID: "t1"},
		{TS: day2.UnixMilli(), DateLocal: day2.Format("2006-01-02"), Provider: "anthropic", Model: "claude", InputTokens: 1000, OutputTokens: 500, CostUSD: 0.02, ThreadID: "t1"},
	} {
		if err := store.RecordUsage(ev); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.RecordTurn(TurnMetric{TS: day1.UnixMilli(), ThreadID: "t1", ChannelID: "t1", TotalMs: 400, ModelMs: 300, Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordTurn(TurnMetric{TS: day2.UnixMilli(), ThreadID: "t1", ChannelID: "t1", TotalMs: 900, ModelMs: 700, Status: "completed"}); err != nil {
		t.Fatal(err)
	}

	// Single historical date: Selected = day1, Daily = 14 days ending day1, Latencies filtered to day1
	single, err := store.SummaryRange(base, day1.Format("2006-01-02"), "")
	if err != nil {
		t.Fatal(err)
	}
	if single.Range.Start != day1.Format("2006-01-02") || single.Range.End != day1.Format("2006-01-02") || single.Range.Days != 1 {
		t.Fatalf("single range = %+v", single.Range)
	}
	if single.Selected.TotalTokens != 800 || single.Selected.Messages != 1 {
		t.Fatalf("single selected = %+v", single.Selected)
	}
	if len(single.Daily) != 14 || single.Daily[len(single.Daily)-1].Date != day1.Format("2006-01-02") {
		t.Fatalf("single daily len=%d last=%+v", len(single.Daily), single.Daily[len(single.Daily)-1])
	}
	if single.Latencies.SampleCount != 1 || single.Latencies.Phases[0].P50Ms != 400 {
		t.Fatalf("single latencies = %+v", single.Latencies)
	}

	// Multi-day range [day0 .. day1]: 4 days inclusive
	ranged, err := store.SummaryRange(base, day0.Format("2006-01-02"), day1.Format("2006-01-02"))
	if err != nil {
		t.Fatal(err)
	}
	if ranged.Range.Days != 4 || len(ranged.Daily) != 4 {
		t.Fatalf("range days=%d daily=%d", ranged.Range.Days, len(ranged.Daily))
	}
	if ranged.Selected.TotalTokens != 950 || ranged.Selected.Messages != 2 {
		t.Fatalf("range selected = %+v", ranged.Selected)
	}
	if ranged.Daily[0].Date != day0.Format("2006-01-02") || ranged.Daily[3].Date != day1.Format("2006-01-02") {
		t.Fatalf("range daily endpoints = %s .. %s", ranged.Daily[0].Date, ranged.Daily[3].Date)
	}
	if ranged.Latencies.SampleCount != 1 {
		t.Fatalf("range latencies = %+v", ranged.Latencies)
	}

	// Invalid format and inverted bounds fail with ErrInvalidDateRange
	if _, err := store.SummaryRange(base, "2026-6-1", ""); !errors.Is(err, ErrInvalidDateRange) {
		t.Fatalf("bad format err = %v, want ErrInvalidDateRange", err)
	}
	if _, err := store.SummaryRange(base, day2.Format("2006-01-02"), day0.Format("2006-01-02")); !errors.Is(err, ErrInvalidDateRange) {
		t.Fatalf("inverted range err = %v, want ErrInvalidDateRange", err)
	}
}

func TestLiveStateRingAndTransitions(t *testing.T) {
	live := NewLiveState()
	tokens := int64(12000)
	pct := 6.0
	live.Apply(LiveEvent{
		Kind: "context", Provider: "anthropic", ModelID: "claude", ThinkingLevel: "high",
		Context: &ContextUsage{Tokens: &tokens, ContextWindow: 200000, Percent: &pct},
	})
	live.Apply(LiveEvent{Kind: "tool_start", ToolCallID: "tc1", ToolName: "bash", ArgsSummary: "ls -la", ThreadID: "console:main"})
	snap := live.Snapshot()
	if snap.Phase != "tool_running" || snap.ActiveTool == nil || snap.ActiveTool.ToolName != "bash" || snap.ActiveThreadID != "console:main" {
		t.Fatalf("snap after tool_start = %+v", snap)
	}
	dur := int64(42)
	live.Apply(LiveEvent{Kind: "tool_end", ToolCallID: "tc1", ToolName: "bash", DurationMs: &dur})
	live.Apply(LiveEvent{Kind: "state", Phase: "idle"})
	snap = live.Snapshot()
	if snap.Phase != "idle" || snap.ActiveTool != nil || len(snap.Events) != 4 {
		t.Fatalf("snap after idle = %+v", snap)
	}
	for range 120 {
		live.Apply(LiveEvent{Kind: "thinking", Text: "step"})
	}
	snap = live.Snapshot()
	if got := len(snap.Events); got != 5 {
		t.Fatalf("coalesced thinking events len = %d, want 5", got)
	}
	live.Apply(LiveEvent{Kind: "thinking", Text: "step final"})
	live.Apply(LiveEvent{Kind: "text_delta", Text: "hi"})
	live.Apply(LiveEvent{Kind: "text_delta", Text: "hi there"})
	snap = live.Snapshot()
	if got := len(snap.Events); got != 6 {
		t.Fatalf("coalesced thinking + text_delta len = %d, want 6", got)
	}
	if snap.Events[4].Kind != "thinking" || snap.Events[4].Text != "step final" {
		t.Fatalf("last thinking event = %+v", snap.Events[4])
	}
	if snap.Events[5].Kind != "text_delta" || snap.Events[5].Text != "hi there" {
		t.Fatalf("last text_delta event = %+v", snap.Events[5])
	}
	for i := range 120 {
		live.Apply(LiveEvent{Kind: "tool_start", ToolCallID: "tc-ring", ToolName: "bash", ArgsSummary: string(rune('a' + (i % 26)))})
	}
	if got := len(live.Snapshot().Events); got != liveEventRingSize {
		t.Fatalf("ring size = %d, want %d", got, liveEventRingSize)
	}
}

func TestLiveStateStreamingAndTurnTools(t *testing.T) {
	live := NewLiveState()
	live.Apply(LiveEvent{Kind: "message", Role: "user", Text: "hello bearbot", ThreadID: "telegram:42"})
	snap := live.Snapshot()
	if snap.ActiveUserText != "hello bearbot" || snap.ActiveThreadID != "telegram:42" {
		t.Fatalf("snap after user message = %+v", snap)
	}

	live.Apply(LiveEvent{Kind: "thinking", Text: "inspecting workspace"})
	live.Apply(LiveEvent{Kind: "tool_start", ToolCallID: "call-1", ToolName: "read", ArgsSummary: `{"path":"README.md"}`})
	dur := int64(35)
	isErr := false
	live.Apply(LiveEvent{Kind: "tool_end", ToolCallID: "call-1", ToolName: "read", DurationMs: &dur, IsError: &isErr, ResultPreview: "# Bearbot"})
	live.Apply(LiveEvent{Kind: "state", Phase: "thinking"})
	snap = live.Snapshot()
	if snap.ThinkingPreview != "" || snap.ResponsePreview != "" || snap.ActiveUserText != "hello bearbot" || len(snap.TurnTools) != 1 {
		t.Fatalf("snap after next assistant state(thinking) = %+v", snap)
	}
	live.Apply(LiveEvent{Kind: "thinking", Text: "summarizing findings"})
	live.Apply(LiveEvent{Kind: "text_delta", Text: "Here is the summary."})

	snap = live.Snapshot()
	if snap.Phase != "responding" || snap.ThinkingPreview != "summarizing findings" || snap.ResponsePreview != "Here is the summary." {
		t.Fatalf("snap during streaming = %+v", snap)
	}
	if len(snap.TurnTools) != 1 || !snap.TurnTools[0].Done || snap.TurnTools[0].ResultPreview != "# Bearbot" || snap.TurnTools[0].DurationMs == nil || *snap.TurnTools[0].DurationMs != 35 {
		t.Fatalf("turnTools = %+v", snap.TurnTools)
	}

	live.Apply(LiveEvent{Kind: "state", Phase: "idle"})
	snap = live.Snapshot()
	if snap.Phase != "idle" || snap.ActiveUserText != "" || snap.ResponsePreview != "" || snap.ThinkingPreview != "" || len(snap.TurnTools) != 0 {
		t.Fatalf("snap after idle cleanup = %+v", snap)
	}
}

func TestStoreRangeCapTurnCleanupAndPostClose(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "telemetry-edges.db")
	store, err := OpenStore(dbPath, true)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	// > 366 days range rejected with ErrInvalidDateRange.
	if _, err := store.SummaryRange(now, "2024-01-01", "2026-01-01"); !errors.Is(err, ErrInvalidDateRange) {
		t.Fatalf(">366d SummaryRange err = %v, want ErrInvalidDateRange", err)
	}

	// Cleanup deletes expired turn_metrics (> 90 days) while keeping recent ones.
	oldTS := now.AddDate(0, 0, -100).UnixMilli()
	if err := store.RecordTurn(TurnMetric{TS: oldTS, ThreadID: "t-clean", ChannelID: "t-clean", TotalMs: 111, Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordTurn(TurnMetric{TS: now.UnixMilli(), ThreadID: "t-clean", ChannelID: "t-clean", TotalMs: 222, Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	if err := store.Cleanup(now); err != nil {
		t.Fatal(err)
	}
	turns, _, err := store.ThreadMetrics("t-clean", 10)
	if err != nil || len(turns) != 1 || turns[0].TotalMs != 222 {
		t.Fatalf("turns after cleanup = %+v, %v; want only recent turn (222ms)", turns, err)
	}

	// Close + double Close.
	if err := store.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	// All post-Close operations return errors.
	if err := store.RecordUsage(UsageEvent{Provider: "p", Model: "m"}); err == nil {
		t.Fatal("RecordUsage after Close succeeded")
	}
	if err := store.RecordTurn(TurnMetric{ThreadID: "t"}); err == nil {
		t.Fatal("RecordTurn after Close succeeded")
	}
	if _, err := store.Summary(now); err == nil {
		t.Fatal("Summary after Close succeeded")
	}
	if _, err := store.SummaryRange(now, "", ""); err == nil {
		t.Fatal("SummaryRange after Close succeeded")
	}
	if _, _, err := store.ThreadMetrics("t-clean", 10); err == nil {
		t.Fatal("ThreadMetrics after Close succeeded")
	}
	// Cleanup is a safe no-op after Close.
	if err := store.Cleanup(now); err != nil {
		t.Fatalf("Cleanup after Close = %v, want nil", err)
	}
}

func TestLiveStateResetUnmatchedToolEndAndToolsCap(t *testing.T) {
	live := NewLiveState()
	live.Apply(LiveEvent{Kind: "message", Role: "user", Text: "prompt", ThreadID: "tg:1"})
	live.Apply(LiveEvent{Kind: "thinking", Text: "thinking"})
	live.Apply(LiveEvent{Kind: "text_delta", Text: "answering"})
	live.Apply(LiveEvent{Kind: "tool_start", ToolCallID: "t0", ToolName: "bash"})

	// Reset clears active turn fields and sets phase to idle.
	live.Reset()
	snap := live.Snapshot()
	if snap.Phase != "idle" || snap.ActiveTool != nil || len(snap.TurnTools) != 0 ||
		snap.ThinkingPreview != "" || snap.ResponsePreview != "" || snap.ActiveUserText != "" || snap.ActiveThreadID != "" {
		t.Fatalf("snapshot after Reset = %+v", snap)
	}

	// Unmatched tool_end appends a completed TurnTool entry and transitions phase to thinking.
	dur := int64(55)
	isErr := true
	live.Apply(LiveEvent{Kind: "tool_end", ToolCallID: "orphan-1", ToolName: "read", DurationMs: &dur, IsError: &isErr, ResultPreview: "ENOENT"})
	snap = live.Snapshot()
	if snap.Phase != "thinking" || len(snap.TurnTools) != 1 || !snap.TurnTools[0].Done || snap.TurnTools[0].ToolCallID != "orphan-1" {
		t.Fatalf("after unmatched tool_end = %+v", snap)
	}

	// TurnTools cap at liveTurnToolsCap (50): 60 distinct calls retain newest 50.
	live.Reset()
	for i := range 60 {
		live.Apply(LiveEvent{Kind: "tool_start", ToolCallID: fmt.Sprintf("tc-%02d", i), ToolName: "bash"})
	}
	snap = live.Snapshot()
	if len(snap.TurnTools) != liveTurnToolsCap {
		t.Fatalf("TurnTools len = %d, want %d", len(snap.TurnTools), liveTurnToolsCap)
	}
	if snap.TurnTools[0].ToolCallID != "tc-10" || snap.TurnTools[liveTurnToolsCap-1].ToolCallID != "tc-59" {
		t.Fatalf("TurnTools bounds = [%s .. %s], want [tc-10 .. tc-59]", snap.TurnTools[0].ToolCallID, snap.TurnTools[liveTurnToolsCap-1].ToolCallID)
	}
}
