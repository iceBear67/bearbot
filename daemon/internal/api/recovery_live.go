package api

import (
	"encoding/json"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/pirpc"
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
	case "recovery_start":
		e.thinkingBuf = ""
		e.responseBuf = ""
		e.lastThinkMs = 0
		e.lastTextMs = 0
		clear(e.toolStarts)
		out = telemetry.LiveEvent{TS: ts, Kind: "state", Phase: "thinking", ThreadID: incidentID}

	case "recovery_stop", "agent_settled":
		e.thinkingBuf = ""
		e.responseBuf = ""
		e.lastThinkMs = 0
		e.lastTextMs = 0
		clear(e.toolStarts)
		out = telemetry.LiveEvent{TS: ts, Kind: "state", Phase: "idle", ThreadID: incidentID}

	case "agent_start":
		e.thinkingBuf = ""
		e.responseBuf = ""
		e.lastThinkMs = 0
		e.lastTextMs = 0
		clear(e.toolStarts)
		out = telemetry.LiveEvent{TS: ts, Kind: "state", Phase: "thinking", ThreadID: incidentID}

	case "message_start":
		var payload struct {
			Message struct {
				Role     string          `json:"role"`
				Content  json.RawMessage `json:"content"`
				Provider string          `json:"provider"`
				Model    string          `json:"model"`
			} `json:"message"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return telemetry.LiveEvent{}, false
		}
		switch payload.Message.Role {
		case "user":
			e.thinkingBuf = ""
			e.responseBuf = ""
			e.lastThinkMs = 0
			e.lastTextMs = 0
			out = telemetry.LiveEvent{
				TS:       ts,
				Kind:     "message",
				Role:     "user",
				ThreadID: incidentID,
				Text:     truncateRunesAPI(extractPiText(payload.Message.Content), recoveryLiveUserMaxLen),
			}
		case "assistant":
			e.thinkingBuf = ""
			e.responseBuf = ""
			e.lastThinkMs = 0
			e.lastTextMs = 0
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
			if sub.Delta == "" {
				return telemetry.LiveEvent{}, false
			}
			e.thinkingBuf += sub.Delta
			if len([]rune(e.thinkingBuf)) > recoveryLiveThinkingMaxLen*2 {
				r := []rune(e.thinkingBuf)
				e.thinkingBuf = string(r[len(r)-recoveryLiveThinkingMaxLen:])
			}
			if e.lastThinkMs > 0 && ts-e.lastThinkMs < recoveryLiveThrottleMs {
				return telemetry.LiveEvent{}, false
			}
			e.lastThinkMs = ts
			out = telemetry.LiveEvent{
				TS:       ts,
				Kind:     "thinking",
				Phase:    "thinking",
				ThreadID: incidentID,
				Text:     truncateTailRunesAPI(e.thinkingBuf, recoveryLiveThinkingMaxLen),
			}
		case "text_delta":
			if sub.Delta == "" {
				return telemetry.LiveEvent{}, false
			}
			e.responseBuf += sub.Delta
			if len([]rune(e.responseBuf)) > recoveryLiveTextMaxLen*2 {
				r := []rune(e.responseBuf)
				e.responseBuf = string(r[len(r)-recoveryLiveTextMaxLen:])
			}
			if e.lastTextMs > 0 && ts-e.lastTextMs < recoveryLiveThrottleMs {
				return telemetry.LiveEvent{}, false
			}
			e.lastTextMs = ts
			out = telemetry.LiveEvent{
				TS:       ts,
				Kind:     "text_delta",
				Phase:    "responding",
				ThreadID: incidentID,
				Text:     truncateTailRunesAPI(e.responseBuf, recoveryLiveTextMaxLen),
			}
		default:
			return telemetry.LiveEvent{}, false
		}

	case "message_end":
		var payload struct {
			Message struct {
				Role     string          `json:"role"`
				Content  json.RawMessage `json:"content"`
				Provider string          `json:"provider"`
				Model    string          `json:"model"`
			} `json:"message"`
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
			Text:     truncateRunesAPI(extractPiText(payload.Message.Content), recoveryLiveTextMaxLen),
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
			ArgsSummary: truncateRunesAPI(strings.TrimSpace(string(payload.Args)), recoveryLiveSummaryMaxLen),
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
			ResultPreview: truncateRunesAPI(summarizePiResult(payload.Result), recoveryLiveResultMaxLen),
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

func truncateRunesAPI(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func truncateTailRunesAPI(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[len(r)-maxLen:])
}
