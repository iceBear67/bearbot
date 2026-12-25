package api

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/pirpc"
)

func TestRecoveryLiveTrackerLifecycleAndStreaming(t *testing.T) {
	tr := NewRecoveryLiveTracker()
	const incID = "inc-20261222221500"
	base := time.UnixMilli(1700000000000)

	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "recovery_start", At: base}); !ok || ev.Phase != "thinking" || ev.Kind != "state" {
		t.Fatalf("recovery_start = %+v, %v", ev, ok)
	}

	userRaw := json.RawMessage(`{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"修复启动失败"}]}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_start", Raw: userRaw, At: base.Add(10 * time.Millisecond)}); !ok || ev.Kind != "message" || ev.Role != "user" || ev.Text != "修复启动失败" {
		t.Fatalf("user message_start = %+v, %v", ev, ok)
	}

	think1 := json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"检查日志"}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: think1, At: base.Add(20 * time.Millisecond)}); !ok || ev.Kind != "thinking" || ev.Text != "检查日志" {
		t.Fatalf("thinking 1 = %+v, %v", ev, ok)
	}

	// Within throttle window (120ms): buffered without emitting.
	think2 := json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"和配置"}}`)
	if _, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: think2, At: base.Add(50 * time.Millisecond)}); ok {
		t.Fatal("expected throttled thinking event")
	}

	// After throttle window: emitted with accumulated text.
	think3 := json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"完成"}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: think3, At: base.Add(200 * time.Millisecond)}); !ok || ev.Text != "检查日志和配置完成" {
		t.Fatalf("thinking 3 = %+v, %v", ev, ok)
	}

	toolStart := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"tc-1","toolName":"grep","args":{"pattern":"error"}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: toolStart, At: base.Add(250 * time.Millisecond)}); !ok || ev.Kind != "tool_start" || ev.Phase != "tool_running" || ev.ToolName != "grep" {
		t.Fatalf("tool_start = %+v, %v", ev, ok)
	}

	toolEnd := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"tc-1","toolName":"grep","isError":false,"result":{"content":[{"type":"text","text":"matched 1 line"}]}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: toolEnd, At: base.Add(400 * time.Millisecond)}); !ok || ev.Kind != "tool_end" || ev.Phase != "thinking" || ev.DurationMs == nil || *ev.DurationMs != 150 || ev.ResultPreview != "matched 1 line" {
		t.Fatalf("tool_end = %+v, %v", ev, ok)
	}

	snap := tr.Snapshot(incID)
	if snap == nil || snap.Phase != "thinking" || len(snap.TurnTools) != 1 || !snap.TurnTools[0].Done {
		t.Fatalf("snapshot mid-run = %+v", snap)
	}

	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "recovery_stop", At: base.Add(500 * time.Millisecond)}); !ok || ev.Phase != "idle" {
		t.Fatalf("recovery_stop = %+v, %v", ev, ok)
	}
	snap = tr.Snapshot(incID)
	if snap == nil || snap.Phase != "idle" || len(snap.TurnTools) != 0 || snap.ThinkingPreview != "" {
		t.Fatalf("snapshot after stop = %+v", snap)
	}
}

func TestRecoveryLiveTrackerTextDeltaAssistantConcurrentToolsAndHelpers(t *testing.T) {
	tr := NewRecoveryLiveTracker()
	const incID = "inc-20261224010101"
	base := time.UnixMilli(1700000100000)

	// Unknown incident returns nil snapshot.
	if snap := tr.Snapshot("inc-unknown"); snap != nil {
		t.Fatalf("unknown snapshot = %+v, want nil", snap)
	}

	// Assistant message_start sets provider/model and phase=thinking.
	asstStart := json.RawMessage(`{"type":"message_start","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet"}}`)
	ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_start", Raw: asstStart, At: base})
	if !ok || ev.Kind != "state" || ev.Phase != "thinking" || ev.Provider != "anthropic" || ev.ModelID != "claude-sonnet" {
		t.Fatalf("assistant message_start = %+v, ok=%v", ev, ok)
	}

	// text_delta throttling and truncation (> recoveryLiveTextMaxLen).
	td1 := json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hello "}}`)
	if ev, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: td1, At: base.Add(10 * time.Millisecond)}); !ok || ev.Kind != "text_delta" || ev.Phase != "responding" || ev.Text != "hello " {
		t.Fatalf("text_delta 1 = %+v, ok=%v", ev, ok)
	}
	td2 := json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"throttled"}}`)
	if _, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: td2, At: base.Add(50 * time.Millisecond)}); ok {
		t.Fatal("expected text_delta within 120ms to be throttled")
	}
	hugeDelta, _ := json.Marshal(map[string]any{
		"type": "message_update",
		"assistantMessageEvent": map[string]any{
			"type":  "text_delta",
			"delta": strings.Repeat("文", recoveryLiveTextMaxLen+100) + "TAIL",
		},
	})
	ev, ok = tr.HandleEvent(incID, pirpc.Event{Type: "message_update", Raw: hugeDelta, At: base.Add(200 * time.Millisecond)})
	if !ok || len([]rune(ev.Text)) != recoveryLiveTextMaxLen || !strings.HasSuffix(ev.Text, "TAIL") {
		t.Fatalf("truncated text_delta len=%d suffix=%q ok=%v", len([]rune(ev.Text)), ev.Text[max(0, len(ev.Text)-10):], ok)
	}

	// Assistant message_end emits final text.
	asstEnd := json.RawMessage(`{"type":"message_end","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet","content":"final answer"}}`)
	ev, ok = tr.HandleEvent(incID, pirpc.Event{Type: "message_end", Raw: asstEnd, At: base.Add(250 * time.Millisecond)})
	if !ok || ev.Kind != "message" || ev.Role != "assistant" || ev.Text != "final answer" {
		t.Fatalf("assistant message_end = %+v, ok=%v", ev, ok)
	}
	// Non-assistant message_end is ignored.
	userEnd := json.RawMessage(`{"type":"message_end","message":{"role":"user","content":"u"}}`)
	if _, ok := tr.HandleEvent(incID, pirpc.Event{Type: "message_end", Raw: userEnd, At: base.Add(260 * time.Millisecond)}); ok {
		t.Fatal("user message_end should be ignored")
	}

	// Concurrent tool calls: phase stays tool_running until all active tools finish.
	t1Start := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"read","args":{"path":"a"}}`)
	t2Start := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c2","toolName":"bash","args":{"cmd":"ls"}}`)
	tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: t1Start, At: base.Add(300 * time.Millisecond)})
	tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: t2Start, At: base.Add(310 * time.Millisecond)})

	t1End := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c1","toolName":"read","durationMs":77,"isError":true,"result":{"raw":1}}`)
	ev, ok = tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: t1End, At: base.Add(400 * time.Millisecond)})
	if !ok || ev.Phase != "tool_running" || ev.DurationMs == nil || *ev.DurationMs != 77 || ev.IsError == nil || !*ev.IsError {
		t.Fatalf("first of two concurrent tools ended = %+v, ok=%v", ev, ok)
	}
	t2End := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c2","toolName":"bash","isError":false,"result":"ok"}`)
	ev, ok = tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: t2End, At: base.Add(510 * time.Millisecond)})
	if !ok || ev.Phase != "thinking" || ev.DurationMs == nil || *ev.DurationMs != 200 {
		t.Fatalf("second concurrent tool ended = %+v, ok=%v", ev, ok)
	}

	// Malformed JSON and unknown event types return false cleanly.
	for _, bad := range []pirpc.Event{
		{Type: "message_start", Raw: json.RawMessage(`{bad`)},
		{Type: "message_start", Raw: json.RawMessage(`{"message":{"role":"system"}}`)},
		{Type: "message_update", Raw: json.RawMessage(`{bad`)},
		{Type: "message_update", Raw: json.RawMessage(`{"assistantMessageEvent":{"type":"other","delta":"x"}}`)},
		{Type: "message_end", Raw: json.RawMessage(`{bad`)},
		{Type: "tool_execution_start", Raw: json.RawMessage(`{bad`)},
		{Type: "tool_execution_end", Raw: json.RawMessage(`{bad`)},
		{Type: "unknown_event", Raw: json.RawMessage(`{}`)},
	} {
		if _, ok := tr.HandleEvent(incID, bad); ok {
			t.Errorf("expected false for %s %s", bad.Type, bad.Raw)
		}
	}
}

func TestRecoveryLiveTrackerCapsToolMatchingAndConcurrency(t *testing.T) {
	t.Run("event ring and turn tools FIFO eviction at caps", func(t *testing.T) {
		tr := NewRecoveryLiveTracker()
		const incID = "inc-20261225010101"
		base := time.UnixMilli(1700000200000)

		const totalTools = recoveryLiveTurnToolsCap + 5 // 55 tools -> 110 events (> 100 ring cap)
		for i := range totalTools {
			id := fmt.Sprintf("tc-%d", i)
			startRaw := json.RawMessage(fmt.Sprintf(`{"type":"tool_execution_start","toolCallId":%q,"toolName":"grep","args":{"i":%d}}`, id, i))
			endRaw := json.RawMessage(fmt.Sprintf(`{"type":"tool_execution_end","toolCallId":%q,"toolName":"grep","isError":false,"result":"ok-%d"}`, id, i))
			if _, ok := tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: startRaw, At: base.Add(time.Duration(i*2) * time.Millisecond)}); !ok {
				t.Fatalf("tool start %d ignored", i)
			}
			if _, ok := tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: endRaw, At: base.Add(time.Duration(i*2+1) * time.Millisecond)}); !ok {
				t.Fatalf("tool end %d ignored", i)
			}
		}

		snap := tr.Snapshot(incID)
		if snap == nil {
			t.Fatal("nil snapshot")
		}
		if len(snap.Events) != recoveryLiveEventRingSize {
			t.Fatalf("events len = %d, want %d", len(snap.Events), recoveryLiveEventRingSize)
		}
		wantFirstSeq := int64(totalTools*2 - recoveryLiveEventRingSize + 1)
		wantLastSeq := int64(totalTools * 2)
		if snap.Events[0].Seq != wantFirstSeq || snap.Events[len(snap.Events)-1].Seq != wantLastSeq {
			t.Fatalf("event seq range = [%d..%d], want [%d..%d]", snap.Events[0].Seq, snap.Events[len(snap.Events)-1].Seq, wantFirstSeq, wantLastSeq)
		}
		if len(snap.TurnTools) != recoveryLiveTurnToolsCap {
			t.Fatalf("turnTools len = %d, want %d", len(snap.TurnTools), recoveryLiveTurnToolsCap)
		}
		wantFirstTool := fmt.Sprintf("tc-%d", totalTools-recoveryLiveTurnToolsCap)
		wantLastTool := fmt.Sprintf("tc-%d", totalTools-1)
		if snap.TurnTools[0].ToolCallID != wantFirstTool || snap.TurnTools[len(snap.TurnTools)-1].ToolCallID != wantLastTool {
			t.Fatalf("turnTools range = [%s..%s], want [%s..%s]", snap.TurnTools[0].ToolCallID, snap.TurnTools[len(snap.TurnTools)-1].ToolCallID, wantFirstTool, wantLastTool)
		}
	})

	t.Run("duplicate ToolCallID updates in place and empty ToolCallID matches by ToolName", func(t *testing.T) {
		tr := NewRecoveryLiveTracker()
		const incID = "inc-20261225010102"
		base := time.UnixMilli(1700000300000)

		start1 := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"dup-1","toolName":"read","args":{"path":"a.go"}}`)
		start2 := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"dup-1","toolName":"read","args":{"path":"b.go"}}`)
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: start1, At: base})
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: start2, At: base.Add(50 * time.Millisecond)})

		snap := tr.Snapshot(incID)
		if len(snap.TurnTools) != 1 || snap.TurnTools[0].ToolCallID != "dup-1" || !strings.Contains(snap.TurnTools[0].ArgsSummary, "b.go") || snap.TurnTools[0].StartedAt != base.Add(50*time.Millisecond).UnixMilli() {
			t.Fatalf("duplicate ToolCallID TurnTools = %+v", snap.TurnTools)
		}

		// Finish dup-1 cleanly.
		endDup := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"dup-1","toolName":"read","isError":false,"result":"done"}`)
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: endDup, At: base.Add(80 * time.Millisecond)})

		// Empty ToolCallID start + end falls back to matching the latest undone entry by ToolName.
		emptyStart := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"","toolName":"bash","args":{"cmd":"ls"}}`)
		emptyEnd := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"","toolName":"bash","isError":false,"result":{"content":[{"type":"text","text":"file1"}]}}`)
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_start", Raw: emptyStart, At: base.Add(100 * time.Millisecond)})
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: emptyEnd, At: base.Add(140 * time.Millisecond)})

		snap = tr.Snapshot(incID)
		if snap.ActiveTool != nil {
			t.Fatalf("ActiveTool = %+v, want nil", snap.ActiveTool)
		}
		if len(snap.TurnTools) != 2 {
			t.Fatalf("TurnTools len = %d, want 2: %+v", len(snap.TurnTools), snap.TurnTools)
		}
		got := snap.TurnTools[1]
		if got.ToolCallID != "" || got.ToolName != "bash" || !got.Done || got.ResultPreview != "file1" || got.DurationMs == nil || *got.DurationMs != 40 {
			t.Fatalf("empty ToolCallID matched tool = %+v", got)
		}

		// Unmatched tool_execution_end with ToolName appends a completed entry.
		orphanEnd := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"","toolName":"stat","isError":true,"result":"missing"}`)
		tr.HandleEvent(incID, pirpc.Event{Type: "tool_execution_end", Raw: orphanEnd, At: base.Add(160 * time.Millisecond)})
		snap = tr.Snapshot(incID)
		if len(snap.TurnTools) != 3 || !snap.TurnTools[2].Done || snap.TurnTools[2].ToolName != "stat" || snap.TurnTools[2].IsError == nil || !*snap.TurnTools[2].IsError {
			t.Fatalf("unmatched tool_end TurnTools = %+v", snap.TurnTools)
		}
	})

	t.Run("concurrent HandleEvent and Snapshot", func(t *testing.T) {
		tr := NewRecoveryLiveTracker()
		const incID = "inc-20261225010103"
		base := time.UnixMilli(1700000400000)

		var wg sync.WaitGroup
		for w := range 4 {
			wg.Add(1)
			go func(worker int) {
				defer wg.Done()
				for i := range 40 {
					ts := base.Add(time.Duration(worker*1000+i*10) * time.Millisecond)
					id := fmt.Sprintf("w%d-t%d", worker, i)
					tr.HandleEvent(incID, pirpc.Event{
						Type: "tool_execution_start",
						Raw:  json.RawMessage(fmt.Sprintf(`{"type":"tool_execution_start","toolCallId":%q,"toolName":"grep","args":{"w":%d}}`, id, worker)),
						At:   ts,
					})
					tr.HandleEvent(incID, pirpc.Event{
						Type: "message_update",
						Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"step"}}`),
						At:   ts.Add(time.Millisecond),
					})
					tr.HandleEvent(incID, pirpc.Event{
						Type: "tool_execution_end",
						Raw:  json.RawMessage(fmt.Sprintf(`{"type":"tool_execution_end","toolCallId":%q,"toolName":"grep","isError":false,"result":"ok"}`, id)),
						At:   ts.Add(2 * time.Millisecond),
					})
				}
			}(w)
		}
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 80 {
					if snap := tr.Snapshot(incID); snap != nil {
						if len(snap.Events) > recoveryLiveEventRingSize || len(snap.TurnTools) > recoveryLiveTurnToolsCap {
							t.Errorf("cap exceeded: events=%d tools=%d", len(snap.Events), len(snap.TurnTools))
						}
					}
				}
			}()
		}
		wg.Wait()

		snap := tr.Snapshot(incID)
		if snap == nil || len(snap.Events) != recoveryLiveEventRingSize || len(snap.TurnTools) != recoveryLiveTurnToolsCap {
			t.Fatalf("final concurrent snapshot = %+v", snap)
		}
	})
}
