package api

import (
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/pirpc"
)

const (
	recoveryLiveThinkingMaxLen = 4000
	recoveryLiveTextMaxLen     = 16000
	recoveryLiveUserMaxLen     = 8000
	recoveryLiveSummaryMaxLen  = 300
	recoveryLiveResultMaxLen   = 500
	recoveryLiveRingTextMaxLen = 500
	recoveryLiveEventRingSize  = 100
	recoveryLiveTurnToolsCap   = 50
	recoveryLiveThrottleMs     = 120
)

type RecoveryActiveTool struct {
	ToolCallID  string `json:"toolCallId"`
	ToolName    string `json:"toolName"`
	ArgsSummary string `json:"argsSummary"`
	StartedAt   int64  `json:"startedAt"`
}

type RecoveryTurnTool struct {
	ToolCallID    string `json:"toolCallId"`
	ToolName      string `json:"toolName"`
	ArgsSummary   string `json:"argsSummary"`
	StartedAt     int64  `json:"startedAt"`
	DurationMs    *int64 `json:"durationMs,omitempty"`
	IsError       *bool  `json:"isError,omitempty"`
	ResultPreview string `json:"resultPreview,omitempty"`
	Done          bool   `json:"done"`
}

type RecoveryLiveEvent struct {
	Seq           int64  `json:"seq,omitempty"`
	TS            int64  `json:"ts"`
	Kind          string `json:"kind"` // state | tool_start | tool_end | thinking | text_delta | message
	Phase         string `json:"phase,omitempty"`
	ThreadID      string `json:"threadId,omitempty"`
	Provider      string `json:"provider,omitempty"`
	ModelID       string `json:"modelId,omitempty"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
	ToolCallID    string `json:"toolCallId,omitempty"`
	ToolName      string `json:"toolName,omitempty"`
	ArgsSummary   string `json:"argsSummary,omitempty"`
	ResultPreview string `json:"resultPreview,omitempty"`
	DurationMs    *int64 `json:"durationMs,omitempty"`
	IsError       *bool  `json:"isError,omitempty"`
	Text          string `json:"text,omitempty"`
	Role          string `json:"role,omitempty"`
}

type RecoveryLiveSnapshot struct {
	Phase           string              `json:"phase"`
	Provider        string              `json:"provider"`
	ModelID         string              `json:"modelId"`
	ThinkingLevel   string              `json:"thinkingLevel"`
	ActiveTool      *RecoveryActiveTool `json:"activeTool,omitempty"`
	TurnTools       []RecoveryTurnTool  `json:"turnTools"`
	ThinkingPreview string              `json:"thinkingPreview"`
	ResponsePreview string              `json:"responsePreview"`
	ActiveUserText  string              `json:"activeUserText"`
	ActiveThreadID  string              `json:"activeThreadId"`
	UpdatedAt       int64               `json:"updatedAt"`
	Events          []RecoveryLiveEvent `json:"events"`
}

type recoveryLiveState struct {
	mu      sync.Mutex
	snap    RecoveryLiveSnapshot
	nextSeq int64
}

func newRecoveryLiveState() *recoveryLiveState {
	return &recoveryLiveState{
		snap: RecoveryLiveSnapshot{
			Phase:  "idle",
			Events: make([]RecoveryLiveEvent, 0, recoveryLiveEventRingSize),
		},
	}
}

func appendCapped[T any](s []T, capLimit int, item T) []T {
	if len(s) >= capLimit {
		copy(s, s[1:])
		s[len(s)-1] = item
		return s
	}
	return append(s, item)
}

func truncateRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func truncateTailRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[len(r)-maxLen:])
}

func (l *recoveryLiveState) clearTurnLocked() {
	l.snap.ActiveTool = nil
	l.snap.TurnTools = nil
	l.snap.ThinkingPreview = ""
	l.snap.ResponsePreview = ""
}

func (l *recoveryLiveState) Apply(ev RecoveryLiveEvent) RecoveryLiveEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	l.nextSeq++
	ev.Seq = l.nextSeq
	l.snap.UpdatedAt = ev.TS

	if ev.Provider != "" {
		l.snap.Provider = ev.Provider
	}
	if ev.ModelID != "" {
		l.snap.ModelID = ev.ModelID
	}
	if ev.ThinkingLevel != "" {
		l.snap.ThinkingLevel = ev.ThinkingLevel
	}
	if ev.Phase != "" {
		l.snap.Phase = ev.Phase
	}
	if ev.ThreadID != "" {
		l.snap.ActiveThreadID = ev.ThreadID
	}

	switch ev.Kind {
	case "tool_start":
		l.snap.Phase = "tool_running"
		argsSummary := truncateRunes(ev.ArgsSummary, recoveryLiveSummaryMaxLen)
		l.snap.ActiveTool = &RecoveryActiveTool{
			ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
			ArgsSummary: argsSummary, StartedAt: ev.TS,
		}
		updated := false
		if ev.ToolCallID != "" {
			for i := range l.snap.TurnTools {
				if l.snap.TurnTools[i].ToolCallID == ev.ToolCallID {
					l.snap.TurnTools[i] = RecoveryTurnTool{
						ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
						ArgsSummary: argsSummary, StartedAt: ev.TS,
					}
					updated = true
					break
				}
			}
		}
		if !updated {
			l.snap.TurnTools = appendCapped(l.snap.TurnTools, recoveryLiveTurnToolsCap, RecoveryTurnTool{
				ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
				ArgsSummary: argsSummary, StartedAt: ev.TS,
			})
		}
	case "tool_end":
		if l.snap.ActiveTool != nil && (ev.ToolCallID == "" || l.snap.ActiveTool.ToolCallID == ev.ToolCallID) {
			l.snap.ActiveTool = nil
		}
		ev.ResultPreview = truncateRunes(ev.ResultPreview, recoveryLiveResultMaxLen)
		matched := false
		for i := len(l.snap.TurnTools) - 1; i >= 0; i-- {
			t := &l.snap.TurnTools[i]
			if (ev.ToolCallID != "" && t.ToolCallID == ev.ToolCallID) || (ev.ToolCallID == "" && !t.Done && t.ToolName == ev.ToolName) {
				t.DurationMs, t.IsError, t.ResultPreview, t.Done = ev.DurationMs, ev.IsError, ev.ResultPreview, true
				matched = true
				break
			}
		}
		if !matched && ev.ToolName != "" {
			l.snap.TurnTools = appendCapped(l.snap.TurnTools, recoveryLiveTurnToolsCap, RecoveryTurnTool{
				ToolCallID: ev.ToolCallID, ToolName: ev.ToolName, StartedAt: ev.TS,
				DurationMs: ev.DurationMs, IsError: ev.IsError, ResultPreview: ev.ResultPreview, Done: true,
			})
		}
		if ev.Phase == "" {
			l.snap.Phase = "thinking"
		}
	case "thinking":
		l.snap.Phase = "thinking"
		ev.Text = truncateRunes(ev.Text, recoveryLiveThinkingMaxLen)
		l.snap.ThinkingPreview = ev.Text
	case "text_delta":
		l.snap.Phase = "responding"
		ev.Text = truncateRunes(ev.Text, recoveryLiveTextMaxLen)
		l.snap.ResponsePreview = ev.Text
	case "message":
		if ev.Role == "user" {
			ev.Text = truncateRunes(ev.Text, recoveryLiveUserMaxLen)
			l.snap.ActiveUserText = ev.Text
			l.clearTurnLocked()
		} else if ev.Role == "assistant" {
			ev.Text = truncateRunes(ev.Text, recoveryLiveTextMaxLen)
			l.snap.ResponsePreview = ev.Text
		}
	case "state":
		if l.snap.Phase == "idle" {
			l.clearTurnLocked()
			l.snap.ActiveUserText = ""
			l.snap.ActiveThreadID = ""
		} else if l.snap.Phase == "thinking" {
			l.snap.ThinkingPreview = ""
			l.snap.ResponsePreview = ""
		}
	}

	ringEv := ev
	ringEv.Text = truncateRunes(ringEv.Text, recoveryLiveRingTextMaxLen)
	if (ringEv.Kind == "thinking" || ringEv.Kind == "text_delta") &&
		len(l.snap.Events) > 0 &&
		l.snap.Events[len(l.snap.Events)-1].Kind == ringEv.Kind &&
		l.snap.Events[len(l.snap.Events)-1].ThreadID == ringEv.ThreadID {
		l.snap.Events[len(l.snap.Events)-1] = ringEv
	} else {
		l.snap.Events = appendCapped(l.snap.Events, recoveryLiveEventRingSize, ringEv)
	}
	return ev
}

func (l *recoveryLiveState) Snapshot() RecoveryLiveSnapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	cp := l.snap
	cp.TurnTools = slices.Clone(l.snap.TurnTools)
	cp.Events = slices.Clone(l.snap.Events)
	if l.snap.ActiveTool != nil {
		a := *l.snap.ActiveTool
		cp.ActiveTool = &a
	}
	if cp.TurnTools == nil {
		cp.TurnTools = []RecoveryTurnTool{}
	}
	if cp.Events == nil {
		cp.Events = []RecoveryLiveEvent{}
	}
	return cp
}

type recoveryLiveEntry struct {
	state       *recoveryLiveState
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
		*buf = truncateTailRunes(*buf, maxLen)
	}
	if *lastMs > 0 && ts-*lastMs < recoveryLiveThrottleMs {
		return "", false
	}
	*lastMs = ts
	return truncateTailRunes(*buf, maxLen), true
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
			state:      newRecoveryLiveState(),
			toolStarts: make(map[string]int64),
		}
		t.entries[incidentID] = e
	}
	return e
}

func (t *RecoveryLiveTracker) Snapshot(incidentID string) *RecoveryLiveSnapshot {
	t.mu.Lock()
	e := t.entries[incidentID]
	t.mu.Unlock()
	if e == nil {
		return nil
	}
	snap := e.state.Snapshot()
	return &snap
}

func (t *RecoveryLiveTracker) HandleEvent(incidentID string, ev pirpc.Event) (RecoveryLiveEvent, bool) {
	ts := ev.At.UnixMilli()
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.entryLocked(incidentID)

	var out RecoveryLiveEvent
	switch ev.Type {
	case "recovery_start", "agent_start":
		e.resetBuffers(true)
		out = RecoveryLiveEvent{TS: ts, Kind: "state", Phase: "thinking", ThreadID: incidentID}

	case "recovery_stop", "agent_settled":
		e.resetBuffers(true)
		out = RecoveryLiveEvent{TS: ts, Kind: "state", Phase: "idle", ThreadID: incidentID}

	case "message_start":
		var payload struct {
			Message piLiveMessage `json:"message"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return RecoveryLiveEvent{}, false
		}
		switch payload.Message.Role {
		case "user":
			e.resetBuffers(false)
			out = RecoveryLiveEvent{
				TS:       ts,
				Kind:     "message",
				Role:     "user",
				ThreadID: incidentID,
				Text:     truncateRunes(extractPiText(payload.Message.Content), recoveryLiveUserMaxLen),
			}
		case "assistant":
			e.resetBuffers(false)
			out = RecoveryLiveEvent{
				TS:       ts,
				Kind:     "state",
				Phase:    "thinking",
				ThreadID: incidentID,
				Provider: payload.Message.Provider,
				ModelID:  payload.Message.Model,
			}
		default:
			return RecoveryLiveEvent{}, false
		}

	case "message_update":
		var payload struct {
			AssistantMessageEvent struct {
				Type  string `json:"type"`
				Delta string `json:"delta"`
			} `json:"assistantMessageEvent"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil {
			return RecoveryLiveEvent{}, false
		}
		sub := payload.AssistantMessageEvent
		switch sub.Type {
		case "thinking_delta":
			text, ok := appendThrottledDelta(&e.thinkingBuf, &e.lastThinkMs, sub.Delta, recoveryLiveThinkingMaxLen, ts)
			if !ok {
				return RecoveryLiveEvent{}, false
			}
			out = RecoveryLiveEvent{TS: ts, Kind: "thinking", Phase: "thinking", ThreadID: incidentID, Text: text}
		case "text_delta":
			text, ok := appendThrottledDelta(&e.responseBuf, &e.lastTextMs, sub.Delta, recoveryLiveTextMaxLen, ts)
			if !ok {
				return RecoveryLiveEvent{}, false
			}
			out = RecoveryLiveEvent{TS: ts, Kind: "text_delta", Phase: "responding", ThreadID: incidentID, Text: text}
		default:
			return RecoveryLiveEvent{}, false
		}

	case "message_end":
		var payload struct {
			Message piLiveMessage `json:"message"`
		}
		if json.Unmarshal(ev.Raw, &payload) != nil || payload.Message.Role != "assistant" {
			return RecoveryLiveEvent{}, false
		}
		e.lastThinkMs = 0
		e.lastTextMs = 0
		out = RecoveryLiveEvent{
			TS:       ts,
			Kind:     "message",
			Role:     "assistant",
			ThreadID: incidentID,
			Text:     truncateRunes(extractPiText(payload.Message.Content), recoveryLiveTextMaxLen),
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
			return RecoveryLiveEvent{}, false
		}
		e.toolStarts[payload.ToolCallID] = ts
		out = RecoveryLiveEvent{
			TS:          ts,
			Kind:        "tool_start",
			Phase:       "tool_running",
			ThreadID:    incidentID,
			ToolCallID:  payload.ToolCallID,
			ToolName:    payload.ToolName,
			ArgsSummary: truncateRunes(strings.TrimSpace(string(payload.Args)), recoveryLiveSummaryMaxLen),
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
			return RecoveryLiveEvent{}, false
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
		out = RecoveryLiveEvent{
			TS:            ts,
			Kind:          "tool_end",
			Phase:         nextPhase,
			ThreadID:      incidentID,
			ToolCallID:    payload.ToolCallID,
			ToolName:      payload.ToolName,
			DurationMs:    &dur,
			IsError:       &isErr,
			ResultPreview: truncateRunes(summarizePiResult(payload.Result), recoveryLiveResultMaxLen),
		}

	default:
		return RecoveryLiveEvent{}, false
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
