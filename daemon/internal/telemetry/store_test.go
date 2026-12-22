package telemetry

import (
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

	turns, usages, err := store.ThreadMetrics("telegram:1", 20)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 10 || len(usages) != 2 {
		t.Fatalf("thread metrics: turns=%d usages=%d", len(turns), len(usages))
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
