// Package subagent 维护由 bearbot-subagent 扩展上报的后台子代理运行状态（DESIGN 7.12 / 18）。
package subagent

import (
	"time"

	"bearbot/daemon/internal/runstore"
)

const (
	maxRuns             = runstore.DefaultMaxRuns
	maxEvents           = runstore.DefaultMaxEvents
	taskMaxLen          = 8000
	textMaxLen          = 16000
	summaryMaxLen       = 16000
	errorMaxLen         = 4000
	argsSummaryMaxLen   = 300
	resultPreviewMaxLen = 500
	metaFieldMaxLen     = 200
	pathFieldMaxLen     = 1000
	// IDPattern 限制 runId 只含安全字符，避免 URL 路径与 WS topic 注入。
	IDPattern = runstore.IDPattern
)

var validKinds = map[string]bool{
	"started": true, "resumed": true, "thinking": true, "text": true, "tool_start": true,
	"tool_end": true, "completed": true, "failed": true, "timed_out": true, "stopped": true,
}

// ValidID 判断 runId 是否合法。
func ValidID(id string) bool { return runstore.ValidID(id) }

// Event 是扩展上报的单条事件（嵌套字段与 extensions/bearbot-subagent/src/report.ts 一致）。
type Event struct {
	RunID         string `json:"runId"`
	TS            int64  `json:"ts"`
	Kind          string `json:"kind"` // started | resumed | thinking | text | tool_start | tool_end | completed | failed | timed_out | stopped
	Agent         string `json:"agent,omitempty"`
	Task          string `json:"task,omitempty"`
	Origin        string `json:"origin,omitempty"`
	Provider      string `json:"provider,omitempty"`
	Model         string `json:"model,omitempty"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
	Text          string `json:"text,omitempty"`
	ToolCallID    string `json:"toolCallId,omitempty"`
	ToolName      string `json:"toolName,omitempty"`
	ArgsSummary   string `json:"argsSummary,omitempty"`
	ResultPreview string `json:"resultPreview,omitempty"`
	DurationMs    int64  `json:"durationMs,omitempty"`
	IsError       *bool  `json:"isError,omitempty"`
	Turns         int    `json:"turns,omitempty"`
	ToolCalls     int    `json:"toolCalls,omitempty"`
	TotalTokens   int64  `json:"totalTokens,omitempty"`
	Summary       string `json:"summary,omitempty"`
	Error         string `json:"error,omitempty"`
	SessionFile   string `json:"sessionFile,omitempty"`
	ArtifactPath  string `json:"artifactPath,omitempty"`
	ResumeCount   int    `json:"resumeCount,omitempty"`
	Resumable     bool   `json:"resumable,omitempty"`
	TimeoutMs     int64  `json:"timeoutMs,omitempty"`
	WorkflowID    string `json:"workflowId,omitempty"`
	WorkflowPhase string `json:"workflowPhase,omitempty"`
	Seq           int64  `json:"seq,omitempty"`
}

// Summary 是列表接口与 WS 列表广播使用的轻量运行摘要。
type Summary struct {
	ID            string `json:"id"`
	Agent         string `json:"agent"`
	Task          string `json:"task"`
	Origin        string `json:"origin"`
	Status        string `json:"status"` // running | completed | failed | timed_out | stopped
	Provider      string `json:"provider"`
	Model         string `json:"model"`
	ThinkingLevel string `json:"thinkingLevel"`
	StartedAt     int64  `json:"startedAt"`
	EndedAt       int64  `json:"endedAt,omitempty"`
	LastEventAt   int64  `json:"lastEventAt"`
	Turns         int    `json:"turns"`
	ToolCalls     int    `json:"toolCalls"`
	TotalTokens   int64  `json:"totalTokens"`
	CurrentTool   string `json:"currentTool,omitempty"`
	Result        string `json:"summary,omitempty"`
	Error         string `json:"error,omitempty"`
	SessionFile   string `json:"sessionFile,omitempty"`
	ArtifactPath  string `json:"artifactPath,omitempty"`
	ResumeCount   int    `json:"resumeCount,omitempty"`
	Resumable     bool   `json:"resumable,omitempty"`
	TimeoutMs     int64  `json:"timeoutMs,omitempty"`
	WorkflowID    string `json:"workflowId,omitempty"`
	WorkflowPhase string `json:"workflowPhase,omitempty"`
	EventCount    int    `json:"eventCount"`
}

// Run 是带完整事件流的详情。
type Run struct {
	Summary
	Events []Event `json:"events"`
}

// Store 保存当前进程内最近的子代理运行，按运行数上限淘汰最旧已结束记录。
type Store struct {
	rs *runstore.RunStore[Summary, Event, Run]
}

func NewStore() *Store {
	return &Store{
		rs: runstore.New(runstore.Spec[Summary, Event, Run]{
			MaxRuns:     maxRuns,
			MaxEvents:   maxEvents,
			Summary:     func(r *Run) Summary { return r.Summary },
			IsRunning:   func(s Summary) bool { return s.Status == "running" },
			StartedAt:   func(s Summary) int64 { return s.StartedAt },
			EventSeq:    func(e Event) int64 { return e.Seq },
			SetEventSeq: func(e *Event, seq int64) { e.Seq = seq },
			CloneRun: func(r Run, evs []Event) Run {
				r.Events = evs
				return r
			},
		}),
	}
}

// Apply 合并一条扩展事件并返回更新后的摘要与带序号的事件副本；未知或非法事件返回 false。
func (s *Store) Apply(ev Event) (Summary, Event, bool) {
	if s == nil || !ValidID(ev.RunID) || !validKinds[ev.Kind] {
		return Summary{}, Event{}, false
	}
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	ev = truncateEvent(ev)
	var applied Event
	sum, ok := s.rs.Mutate(
		ev.RunID,
		func() (Run, bool) {
			if ev.Kind != "started" && ev.Kind != "resumed" && ev.Kind != "stopped" {
				return Run{}, false
			}
			return Run{Summary: Summary{ID: ev.RunID, StartedAt: ev.TS, Status: "running"}}, true
		},
		func(run *Run, log *runstore.EventLog[Event]) {
			run.LastEventAt = ev.TS
			setNonEmpty(&run.SessionFile, ev.SessionFile)
			setNonEmpty(&run.ArtifactPath, ev.ArtifactPath)
			setNonEmpty(&run.WorkflowID, ev.WorkflowID)
			setNonEmpty(&run.WorkflowPhase, ev.WorkflowPhase)
			if ev.ResumeCount > 0 {
				run.ResumeCount = ev.ResumeCount
			}
			if ev.TimeoutMs > 0 {
				run.TimeoutMs = ev.TimeoutMs
			}
			switch ev.Kind {
			case "started":
				run.Agent, run.Task, run.Origin = ev.Agent, ev.Task, ev.Origin
				run.Provider, run.Model, run.ThinkingLevel = ev.Provider, ev.Model, ev.ThinkingLevel
				run.Status, run.Resumable = "running", false
				applied = log.Append(ev)
			case "resumed":
				run.applyMeta(ev)
				run.Status, run.EndedAt, run.CurrentTool, run.Result, run.Error, run.Resumable = "running", 0, "", "", "", false
				if run.ResumeCount == 0 {
					run.ResumeCount++
				}
				applied = log.Append(ev)
			case "thinking", "text":
				applied = log.ReplaceLastOrAppend(ev, func(last Event) bool { return last.Kind == ev.Kind })
			case "tool_start":
				run.CurrentTool = ev.ToolName
				applied = log.Append(ev)
			case "tool_end":
				if run.CurrentTool == ev.ToolName {
					run.CurrentTool = ""
				}
				applied = log.Append(ev)
			case "completed", "failed", "timed_out", "stopped":
				run.applyMeta(ev)
				run.Status, run.EndedAt, run.CurrentTool, run.Resumable = ev.Kind, ev.TS, "", true
				if ev.Kind == "completed" && ev.Summary != "" {
					run.Result = ev.Summary
				}
				setNonEmpty(&run.Error, ev.Error)
				applied = log.Append(ev)
			}
			if ev.Turns > 0 {
				run.Turns = ev.Turns
			}
			if ev.ToolCalls > 0 {
				run.ToolCalls = ev.ToolCalls
			}
			if ev.TotalTokens > 0 {
				run.TotalTokens = ev.TotalTokens
			}
			run.EventCount = log.Len()
		},
	)
	if !ok {
		return Summary{}, Event{}, false
	}
	return sum, applied, true
}

func setNonEmpty(dst *string, val string) {
	if val != "" {
		*dst = val
	}
}

func truncateEvent(ev Event) Event {
	ev.Agent = runstore.TruncateRunes(ev.Agent, metaFieldMaxLen)
	ev.Task = runstore.TruncateRunes(ev.Task, taskMaxLen)
	ev.Origin = runstore.TruncateRunes(ev.Origin, metaFieldMaxLen)
	ev.Provider = runstore.TruncateRunes(ev.Provider, metaFieldMaxLen)
	ev.Model = runstore.TruncateRunes(ev.Model, metaFieldMaxLen)
	ev.ThinkingLevel = runstore.TruncateRunes(ev.ThinkingLevel, metaFieldMaxLen)
	ev.Text = runstore.TruncateRunes(ev.Text, textMaxLen)
	ev.ToolCallID = runstore.TruncateRunes(ev.ToolCallID, metaFieldMaxLen)
	ev.ToolName = runstore.TruncateRunes(ev.ToolName, metaFieldMaxLen)
	ev.ArgsSummary = runstore.TruncateRunes(ev.ArgsSummary, argsSummaryMaxLen)
	ev.ResultPreview = runstore.TruncateRunes(ev.ResultPreview, resultPreviewMaxLen)
	ev.Summary = runstore.TruncateRunes(ev.Summary, summaryMaxLen)
	ev.Error = runstore.TruncateRunes(ev.Error, errorMaxLen)
	ev.SessionFile = runstore.TruncateRunes(ev.SessionFile, pathFieldMaxLen)
	ev.ArtifactPath = runstore.TruncateRunes(ev.ArtifactPath, pathFieldMaxLen)
	ev.WorkflowID = runstore.TruncateRunes(ev.WorkflowID, metaFieldMaxLen)
	ev.WorkflowPhase = runstore.TruncateRunes(ev.WorkflowPhase, metaFieldMaxLen)
	return ev
}

func (r *Run) applyMeta(ev Event) {
	setNonEmpty(&r.Agent, ev.Agent)
	setNonEmpty(&r.Task, ev.Task)
	setNonEmpty(&r.Origin, ev.Origin)
	setNonEmpty(&r.Provider, ev.Provider)
	setNonEmpty(&r.Model, ev.Model)
	setNonEmpty(&r.ThinkingLevel, ev.ThinkingLevel)
}

// List 返回摘要列表：运行中的在前，其余按开始时间倒序。
func (s *Store) List() []Summary {
	if s == nil {
		return []Summary{}
	}
	return s.rs.List()
}

// Get 返回完整事件流副本。
func (s *Store) Get(id string) (Run, bool) {
	if s == nil {
		return Run{}, false
	}
	return s.rs.Get(id)
}

// GetAfter 返回 seq 大于 afterSeq 的增量事件流；当缓冲发生淘汰或序号重置时返回全量事件并标记 reset=true。
func (s *Store) GetAfter(id string, afterSeq int64) (Run, bool, bool) {
	if s == nil {
		return Run{}, false, false
	}
	return s.rs.GetAfter(id, afterSeq)
}
