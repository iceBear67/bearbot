package telemetry

import (
	"slices"
	"sync"
	"time"

	"bearbot/daemon/internal/runstore"
)

const (
	liveEventRingSize     = 100
	liveTurnToolsCap      = 50
	thinkingPreviewMaxLen = 4000
	responsePreviewMaxLen = 16000
	userTextMaxLen        = 8000
	ringEventTextMaxLen   = 500
)

type ContextUsage struct {
	Tokens        *int64   `json:"tokens"`
	ContextWindow int64    `json:"contextWindow"`
	Percent       *float64 `json:"percent"`
}

type ActiveTool struct {
	ToolCallID  string `json:"toolCallId"`
	ToolName    string `json:"toolName"`
	ArgsSummary string `json:"argsSummary"`
	StartedAt   int64  `json:"startedAt"`
}

type TurnTool struct {
	ToolCallID    string `json:"toolCallId"`
	ToolName      string `json:"toolName"`
	ArgsSummary   string `json:"argsSummary"`
	StartedAt     int64  `json:"startedAt"`
	DurationMs    *int64 `json:"durationMs,omitempty"`
	IsError       *bool  `json:"isError,omitempty"`
	ResultPreview string `json:"resultPreview,omitempty"`
	Done          bool   `json:"done"`
}

type LiveEvent struct {
	Seq           int64         `json:"seq,omitempty"`
	TS            int64         `json:"ts"`
	Kind          string        `json:"kind"` // state | tool_start | tool_end | thinking | text_delta | message | context
	Phase         string        `json:"phase,omitempty"`
	ThreadID      string        `json:"threadId,omitempty"`
	Provider      string        `json:"provider,omitempty"`
	ModelID       string        `json:"modelId,omitempty"`
	ThinkingLevel string        `json:"thinkingLevel,omitempty"`
	ToolCallID    string        `json:"toolCallId,omitempty"`
	ToolName      string        `json:"toolName,omitempty"`
	ArgsSummary   string        `json:"argsSummary,omitempty"`
	ResultPreview string        `json:"resultPreview,omitempty"`
	DurationMs    *int64        `json:"durationMs,omitempty"`
	IsError       *bool         `json:"isError,omitempty"`
	Text          string        `json:"text,omitempty"`
	Role          string        `json:"role,omitempty"`
	Context       *ContextUsage `json:"context,omitempty"`
}

type LiveSnapshot struct {
	Phase           string        `json:"phase"`
	Provider        string        `json:"provider"`
	ModelID         string        `json:"modelId"`
	ThinkingLevel   string        `json:"thinkingLevel"`
	Context         *ContextUsage `json:"context,omitempty"`
	ActiveTool      *ActiveTool   `json:"activeTool,omitempty"`
	TurnTools       []TurnTool    `json:"turnTools"`
	ThinkingPreview string        `json:"thinkingPreview"`
	ResponsePreview string        `json:"responsePreview"`
	ActiveUserText  string        `json:"activeUserText"`
	ActiveThreadID  string        `json:"activeThreadId"`
	UpdatedAt       int64         `json:"updatedAt"`
	Events          []LiveEvent   `json:"events"`
}

type LiveState struct {
	mu      sync.Mutex
	snap    LiveSnapshot
	nextSeq int64
}

func NewLiveState() *LiveState {
	return &LiveState{
		snap: LiveSnapshot{
			Phase:  "idle",
			Events: make([]LiveEvent, 0, liveEventRingSize),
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

func (l *LiveState) clearTurnLocked() {
	l.snap.ActiveTool = nil
	l.snap.TurnTools = nil
	l.snap.ThinkingPreview = ""
	l.snap.ResponsePreview = ""
}

func (l *LiveState) Apply(ev LiveEvent) LiveEvent {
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
	if ev.Context != nil {
		cp := *ev.Context
		l.snap.Context = &cp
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
		argsSummary := runstore.TruncateRunes(ev.ArgsSummary, 300)
		l.snap.ActiveTool = &ActiveTool{
			ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
			ArgsSummary: argsSummary, StartedAt: ev.TS,
		}
		updated := false
		if ev.ToolCallID != "" {
			for i := range l.snap.TurnTools {
				if l.snap.TurnTools[i].ToolCallID == ev.ToolCallID {
					l.snap.TurnTools[i] = TurnTool{
						ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
						ArgsSummary: argsSummary, StartedAt: ev.TS,
					}
					updated = true
					break
				}
			}
		}
		if !updated {
			l.snap.TurnTools = appendCapped(l.snap.TurnTools, liveTurnToolsCap, TurnTool{
				ToolCallID: ev.ToolCallID, ToolName: ev.ToolName,
				ArgsSummary: argsSummary, StartedAt: ev.TS,
			})
		}
	case "tool_end":
		if l.snap.ActiveTool != nil && (ev.ToolCallID == "" || l.snap.ActiveTool.ToolCallID == ev.ToolCallID) {
			l.snap.ActiveTool = nil
		}
		ev.ResultPreview = runstore.TruncateRunes(ev.ResultPreview, 500)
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
			l.snap.TurnTools = appendCapped(l.snap.TurnTools, liveTurnToolsCap, TurnTool{
				ToolCallID: ev.ToolCallID, ToolName: ev.ToolName, StartedAt: ev.TS,
				DurationMs: ev.DurationMs, IsError: ev.IsError, ResultPreview: ev.ResultPreview, Done: true,
			})
		}
		if ev.Phase == "" {
			l.snap.Phase = "thinking"
		}
	case "thinking":
		l.snap.Phase = "thinking"
		ev.Text = runstore.TruncateRunes(ev.Text, thinkingPreviewMaxLen)
		l.snap.ThinkingPreview = ev.Text
	case "text_delta":
		l.snap.Phase = "responding"
		ev.Text = runstore.TruncateRunes(ev.Text, responsePreviewMaxLen)
		l.snap.ResponsePreview = ev.Text
	case "message":
		if ev.Role == "user" {
			ev.Text = runstore.TruncateRunes(ev.Text, userTextMaxLen)
			l.snap.ActiveUserText = ev.Text
			l.clearTurnLocked()
		} else if ev.Role == "assistant" {
			ev.Text = runstore.TruncateRunes(ev.Text, responsePreviewMaxLen)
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
	ringEv.Text = runstore.TruncateRunes(ringEv.Text, ringEventTextMaxLen)
	if (ringEv.Kind == "thinking" || ringEv.Kind == "text_delta") &&
		len(l.snap.Events) > 0 &&
		l.snap.Events[len(l.snap.Events)-1].Kind == ringEv.Kind &&
		l.snap.Events[len(l.snap.Events)-1].ThreadID == ringEv.ThreadID {
		l.snap.Events[len(l.snap.Events)-1] = ringEv
	} else {
		l.snap.Events = appendCapped(l.snap.Events, liveEventRingSize, ringEv)
	}
	return ev
}

func (l *LiveState) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.snap.Phase = "idle"
	l.clearTurnLocked()
	l.snap.ActiveUserText = ""
	l.snap.ActiveThreadID = ""
	l.snap.UpdatedAt = time.Now().UnixMilli()
}

func (l *LiveState) Snapshot() LiveSnapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	cp := l.snap
	cp.TurnTools = slices.Clone(l.snap.TurnTools)
	cp.Events = slices.Clone(l.snap.Events)
	if l.snap.Context != nil {
		c := *l.snap.Context
		cp.Context = &c
	}
	if l.snap.ActiveTool != nil {
		a := *l.snap.ActiveTool
		cp.ActiveTool = &a
	}
	if cp.TurnTools == nil {
		cp.TurnTools = []TurnTool{}
	}
	if cp.Events == nil {
		cp.Events = []LiveEvent{}
	}
	return cp
}
