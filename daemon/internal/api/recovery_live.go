package api

import (
	"encoding/json"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/runstore"
	"bearbot/daemon/internal/telemetry"
)

const (
	recoveryLiveThinkingMaxLen = 4000
	recoveryLiveTextMaxLen     = 16000
	recoveryLiveUserMaxLen     = 8000
	recoveryLiveSummaryMaxLen  = 300
	recoveryLiveResultMaxLen   = 500
	recoveryLiveThrottleMs     = 120
)

type recoveryLiveEntry struct {
	state       *telemetry.LiveState
	thinkingBuf string
	responseBuf string
	lastThinkMs int64
	lastTextMs  int64
	toolStarts  map[string]int64
}

func (e *recoveryLiveEntry) resetBuffers(clearTools bool) {
	e.thinkingBuf = ""
	e.responseBuf = ""
	e.lastThinkMs = 0
	e.lastTextMs = 0
	if clearTools {
		clear(e.toolStarts)
	}
}

func appendThrottledDelta(buf *string, lastMs *int64, delta string, maxLen int, ts int64) (string, bool) {
	if delta == "" {
		return "", false
	}
	*buf += delta
	if len([]rune(*buf)) > maxLen*2 {
		*buf = runstore.TruncateTailRunes(*buf, maxLen)
	}
	if *lastMs > 0 && ts-*lastMs < recoveryLiveThrottleMs {
		return "", false
	}
	*lastMs = ts
	return runstore.TruncateTailRunes(*buf, maxLen), true
}

type piLiveMessage struct {
	Role     string          `json:"role"`
	Content  json.RawMessage `json:"content"`
	Provider string          `json:"provider"`
	Model    string          `json:"model"`
}

type RecoveryLiveTracker struct {
	mu      sync.Mutex
	entries map[string]*recoveryLiveEntry
}

func NewRecoveryLiveTracker() *RecoveryLiveTracker {
	return &RecoveryLiveTracker{entries: make(map[string]*recoveryLiveEntry)}
}

func (t *RecoveryLiveTracker) entryLocked(incidentID string) *recoveryLiveEntry {
	e := t.entries[incidentID]
	if e == nil {
		e = &recoveryLiveEntry{
			state:      telemetry.NewLiveState(),
			toolStarts: make(map[string]int64),
		}
		t.entries[incidentID] = e
	}
	return e
}

func (t *RecoveryLiveTracker) Snapshot(incidentID string) *telemetry.LiveSnapshot {
	t.mu.Lock()
	e := t.entries[incidentID]
	t.mu.Unlock()
	if e == nil {
		return nil
	}
	snap := e.state.Snapshot()
	return &snap
}

func (t *RecoveryLiveTracker) HandleEvent(incidentID string, ev pirpc.Event) (telemetry.LiveEvent, bool) {
	ts := ev.At.UnixMilli()
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.entryLocked(incidentID)

	var out telemetry.LiveEvent
	switch ev.Type {
	case "recovery_start", "agent_start":
		e.resetBuffers(true)
		out = telemetry.LiveEvent{TS: ts, Kind: "state", Phase: "thinking", ThreadID: incidentID}

	case "recovery_stop", "agent_settled":
		e.resetBuffers(true)
		out = telemetry.LiveEvent{TS: ts, Kind: "state", Phase: "idle", ThreadID: incidentID}

	case "message_start":
		var payload struct {
			Message piLiveMessage `json:"message"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return telemetry.LiveEvent{}, false
		}
		switch payload.Message.Role {
		case "user":
			e.resetBuffers(false)
			out = telemetry.LiveEvent{
				TS:       ts,
				Kind:     "message",
				Role:     "user",
				ThreadID: incidentID,
				Text:     runstore.TruncateRunes(extractPiText(payload.Message.Content), recoveryLiveUserMaxLen),
			}
		case "assistant":
			e.resetBuffers(false)
			out = telemetry.LiveEvent{
				TS:       ts,
				Kind:     "state",
				Phase:    "thinking",
				ThreadID: incidentID,
				Provider: payload.Message.Provider,
				ModelID:  payload.Message.Model,
			}
		default:
			return telemetry.LiveEvent{}, false
		}

	case "message_update":
		var payload struct {
			AssistantMessageEvent struct {
				Type  string `json:"type"`
				Delta string `json:"delta"`
			} `json:"assistantMessageEvent"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return telemetry.LiveEvent{}, false
		}
		sub := payload.AssistantMessageEvent
		switch sub.Type {
		case "thinking_delta":
			text, ok := appendThrottledDelta(&e.thinkingBuf, &e.lastThinkMs, sub.Delta, recoveryLiveThinkingMaxLen, ts)
			if !ok {
				return telemetry.LiveEvent{}, false
			}
			out = telemetry.LiveEvent{TS: ts, Kind: "thinking", Phase: "thinking", ThreadID: incidentID, Text: text}
		case "text_delta":
			text, ok := appendThrottledDelta(&e.responseBuf, &e.lastTextMs, sub.Delta, recoveryLiveTextMaxLen, ts)
			if !ok {
				return telemetry.LiveEvent{}, false
			}
			out = telemetry.LiveEvent{TS: ts, Kind: "text_delta", Phase: "responding", ThreadID: incidentID, Text: text}
		default:
			return telemetry.LiveEvent{}, false
		}

	case "message_end":
		var payload struct {
			Message piLiveMessage `json:"message"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil || payload.Message.Role != "assistant" {
			return telemetry.LiveEvent{}, false
		}
		e.lastThinkMs = 0
		e.lastTextMs = 0
		out = telemetry.LiveEvent{
			TS:       ts,
			Kind:     "message",
			Role:     "assistant",
			ThreadID: incidentID,
			Text:     runstore.TruncateRunes(extractPiText(payload.Message.Content), recoveryLiveTextMaxLen),
			Provider: payload.Message.Provider,
			ModelID:  payload.Message.Model,
		}

	case "tool_execution_start":
		var payload struct {
			ToolCallID string          `json:"toolCallId"`
			ToolName   string          `json:"toolName"`
			Args       json.RawMessage `json:"args"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return telemetry.LiveEvent{}, false
		}
		e.toolStarts[payload.ToolCallID] = ts
		out = telemetry.LiveEvent{
			TS:          ts,
			Kind:        "tool_start",
			Phase:       "tool_running",
			ThreadID:    incidentID,
			ToolCallID:  payload.ToolCallID,
			ToolName:    payload.ToolName,
			ArgsSummary: runstore.TruncateRunes(strings.TrimSpace(string(payload.Args)), recoveryLiveSummaryMaxLen),
		}

	case "tool_execution_end":
		var payload struct {
			ToolCallID string          `json:"toolCallId"`
			ToolName   string          `json:"toolName"`
			DurationMs *int64          `json:"durationMs"`
			IsError    bool            `json:"isError"`
			Result     json.RawMessage `json:"result"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return telemetry.LiveEvent{}, false
		}
		var dur int64
		if payload.DurationMs != nil {
			dur = *payload.DurationMs
		} else if started, ok := e.toolStarts[payload.ToolCallID]; ok && ts >= started {
			dur = ts - started
		}
		delete(e.toolStarts, payload.ToolCallID)
		nextPhase := "thinking"
		if len(e.toolStarts) > 0 {
			nextPhase = "tool_running"
		}
		isErr := payload.IsError
		out = telemetry.LiveEvent{
			TS:            ts,
			Kind:          "tool_end",
			Phase:         nextPhase,
			ThreadID:      incidentID,
			ToolCallID:    payload.ToolCallID,
			ToolName:      payload.ToolName,
			DurationMs:    &dur,
			IsError:       &isErr,
			ResultPreview: runstore.TruncateRunes(summarizePiResult(payload.Result), recoveryLiveResultMaxLen),
		}

	default:
		return telemetry.LiveEvent{}, false
	}

	return e.state.Apply(out), true
}

func extractPiText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var b strings.Builder
	for _, p := range parts {
		if p.Type == "text" && p.Text != "" {
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(p.Text)
		}
	}
	return b.String()
}

func summarizePiResult(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var obj struct {
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &obj) == nil && len(obj.Content) > 0 {
		if text := extractPiText(obj.Content); text != "" {
			return text
		}
	}
	return strings.TrimSpace(string(raw))
}
