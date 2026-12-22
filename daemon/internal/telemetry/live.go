package telemetry

import (
	"slices"
	"sync"
	"time"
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
	mu              sync.Mutex
	phase           string
	provider        string
	modelID         string
	thinkingLevel   string
	context         *ContextUsage
	activeTool      *ActiveTool
	turnTools       []TurnTool
	thinkingPreview string
	responsePreview string
	activeUserText  string
	activeThreadID  string
	updatedAt       int64
	nextSeq         int64
	events          []LiveEvent
}

func NewLiveState() *LiveState {
	return &LiveState{
		phase:  "idle",
		events: make([]LiveEvent, 0, liveEventRingSize),
	}
}

func truncateRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func (l *LiveState) Apply(ev LiveEvent) LiveEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	l.nextSeq++
	ev.Seq = l.nextSeq
	l.updatedAt = ev.TS

	if ev.Provider != "" {
		l.provider = ev.Provider
	}
	if ev.ModelID != "" {
		l.modelID = ev.ModelID
	}
	if ev.ThinkingLevel != "" {
		l.thinkingLevel = ev.ThinkingLevel
	}
	if ev.Context != nil {
		cp := *ev.Context
		l.context = &cp
	}
	if ev.Phase != "" {
		l.phase = ev.Phase
	}
	if ev.ThreadID != "" {
		l.activeThreadID = ev.ThreadID
	}

	switch ev.Kind {
	case "tool_start":
		l.phase = "tool_running"
		argsSummary := truncateRunes(ev.ArgsSummary, 300)
		l.activeTool = &ActiveTool{
			ToolCallID:  ev.ToolCallID,
			ToolName:    ev.ToolName,
			ArgsSummary: argsSummary,
			StartedAt:   ev.TS,
		}
		updated := false
		if ev.ToolCallID != "" {
			for i := range l.turnTools {
				if l.turnTools[i].ToolCallID == ev.ToolCallID {
					l.turnTools[i].ToolName = ev.ToolName
					l.turnTools[i].ArgsSummary = argsSummary
					l.turnTools[i].StartedAt = ev.TS
					l.turnTools[i].Done = false
					updated = true
					break
				}
			}
		}
		if !updated {
			if len(l.turnTools) >= liveTurnToolsCap {
				copy(l.turnTools, l.turnTools[1:])
				l.turnTools = l.turnTools[:len(l.turnTools)-1]
			}
			l.turnTools = append(l.turnTools, TurnTool{
				ToolCallID:  ev.ToolCallID,
				ToolName:    ev.ToolName,
				ArgsSummary: argsSummary,
				StartedAt:   ev.TS,
			})
		}
	case "tool_end":
		if l.activeTool != nil && (ev.ToolCallID == "" || l.activeTool.ToolCallID == ev.ToolCallID) {
			l.activeTool = nil
		}
		resPreview := truncateRunes(ev.ResultPreview, 500)
		ev.ResultPreview = resPreview
		matched := false
		for i := len(l.turnTools) - 1; i >= 0; i-- {
			if (ev.ToolCallID != "" && l.turnTools[i].ToolCallID == ev.ToolCallID) || (ev.ToolCallID == "" && !l.turnTools[i].Done && l.turnTools[i].ToolName == ev.ToolName) {
				l.turnTools[i].DurationMs = ev.DurationMs
				l.turnTools[i].IsError = ev.IsError
				l.turnTools[i].ResultPreview = resPreview
				l.turnTools[i].Done = true
				matched = true
				break
			}
		}
		if !matched && ev.ToolName != "" {
			if len(l.turnTools) >= liveTurnToolsCap {
				copy(l.turnTools, l.turnTools[1:])
				l.turnTools = l.turnTools[:len(l.turnTools)-1]
			}
			l.turnTools = append(l.turnTools, TurnTool{
				ToolCallID:    ev.ToolCallID,
				ToolName:      ev.ToolName,
				StartedAt:     ev.TS,
				DurationMs:    ev.DurationMs,
				IsError:       ev.IsError,
				ResultPreview: resPreview,
				Done:          true,
			})
		}
		if ev.Phase == "" {
			l.phase = "thinking"
		}
	case "thinking":
		l.phase = "thinking"
		ev.Text = truncateRunes(ev.Text, thinkingPreviewMaxLen)
		l.thinkingPreview = ev.Text
	case "text_delta":
		l.phase = "responding"
		ev.Text = truncateRunes(ev.Text, responsePreviewMaxLen)
		l.responsePreview = ev.Text
	case "message":
		if ev.Role == "user" {
			ev.Text = truncateRunes(ev.Text, userTextMaxLen)
			l.activeUserText = ev.Text
			l.thinkingPreview = ""
			l.responsePreview = ""
			l.activeTool = nil
			l.turnTools = nil
		} else if ev.Role == "assistant" {
			ev.Text = truncateRunes(ev.Text, responsePreviewMaxLen)
			l.responsePreview = ev.Text
		}
	case "state":
		if l.phase == "idle" {
			l.activeTool = nil
			l.turnTools = nil
			l.thinkingPreview = ""
			l.responsePreview = ""
			l.activeUserText = ""
			l.activeThreadID = ""
		} else if l.phase == "thinking" {
			l.thinkingPreview = ""
			l.responsePreview = ""
		}
	}

	ringEv := ev
	ringEv.Text = truncateRunes(ringEv.Text, ringEventTextMaxLen)
	if (ringEv.Kind == "thinking" || ringEv.Kind == "text_delta") &&
		len(l.events) > 0 &&
		l.events[len(l.events)-1].Kind == ringEv.Kind &&
		l.events[len(l.events)-1].ThreadID == ringEv.ThreadID {
		l.events[len(l.events)-1] = ringEv
	} else if len(l.events) >= liveEventRingSize {
		copy(l.events, l.events[1:])
		l.events[len(l.events)-1] = ringEv
	} else {
		l.events = append(l.events, ringEv)
	}
	return ev
}

func (l *LiveState) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.phase = "idle"
	l.activeTool = nil
	l.turnTools = nil
	l.thinkingPreview = ""
	l.responsePreview = ""
	l.activeUserText = ""
	l.activeThreadID = ""
	l.updatedAt = time.Now().UnixMilli()
}

func (l *LiveState) Snapshot() LiveSnapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	snap := LiveSnapshot{
		Phase:           l.phase,
		Provider:        l.provider,
		ModelID:         l.modelID,
		ThinkingLevel:   l.thinkingLevel,
		TurnTools:       slices.Clone(l.turnTools),
		ThinkingPreview: l.thinkingPreview,
		ResponsePreview: l.responsePreview,
		ActiveUserText:  l.activeUserText,
		ActiveThreadID:  l.activeThreadID,
		UpdatedAt:       l.updatedAt,
		Events:          slices.Clone(l.events),
	}
	if l.context != nil {
		cp := *l.context
		snap.Context = &cp
	}
	if l.activeTool != nil {
		cp := *l.activeTool
		snap.ActiveTool = &cp
	}
	if snap.TurnTools == nil {
		snap.TurnTools = []TurnTool{}
	}
	if snap.Events == nil {
		snap.Events = []LiveEvent{}
	}
	return snap
}
