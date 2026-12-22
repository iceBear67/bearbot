package api

import (
	"encoding/json"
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
