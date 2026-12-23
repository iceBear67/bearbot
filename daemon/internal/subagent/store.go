// Package subagent 维护由 bearbot-subagent 扩展上报的后台子代理运行状态（DESIGN 7.12 / 18）。
package subagent

import (
	"regexp"
	"slices"
	"sync"
	"time"
)

const (
	maxRuns   = 50
	maxEvents = 500
	// 文本字段上限与 telemetry/live.go 的 truncateRunes 惯例保持一致：按 rune 截断，保证中文等 UTF-8 字符不被截坏。
	taskMaxLen          = 8000
	textMaxLen          = 16000
	summaryMaxLen       = 16000
	errorMaxLen         = 4000
	argsSummaryMaxLen   = 300
	resultPreviewMaxLen = 500
	metaFieldMaxLen     = 200
	pathFieldMaxLen     = 1000
	// IDPattern 限制 runId 只含安全字符，避免 URL 路径与 WS topic 注入。
	IDPattern = `^[A-Za-z0-9._-]{1,100}$`
)

var (
	validID    = regexp.MustCompile(IDPattern)
	validKinds = map[string]bool{
		"started": true, "resumed": true, "thinking": true, "text": true, "tool_start": true,
		"tool_end": true, "completed": true, "failed": true, "timed_out": true, "stopped": true,
	}
)

// ValidID 判断 runId 是否合法。
func ValidID(id string) bool { return validID.MatchString(id) }

// Event 是扩展上报的单条事件（嵌套字段与 extensions/bearbot-subagent/src/report.ts 对齐）。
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
	// nextSeq 是独立于事件数组长度的递增计数器；环形缓冲截断事件或合并流式事件都不会回退它。
	nextSeq int64
}

// Store 保存当前进程内最近的子代理运行，按运行数上限淘汰最旧已结束记录。
type Store struct {
	mu    sync.Mutex
	runs  map[string]*Run
	order []string
}

func NewStore() *Store {
	return &Store{runs: make(map[string]*Run)}
}

// Apply 合并一条扩展事件并返回更新后的摘要与带序号的事件副本；未知或非法事件返回 false。
func (s *Store) Apply(ev Event) (Summary, Event, bool) {
	if s == nil || !ValidID(ev.RunID) {
		return Summary{}, Event{}, false
	}
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	if !validKinds[ev.Kind] {
		return Summary{}, Event{}, false
	}
	ev = truncateEvent(ev)
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[ev.RunID]
	if !ok {
		if ev.Kind != "started" && ev.Kind != "resumed" && ev.Kind != "stopped" {
			return Summary{}, Event{}, false
		}
		run = &Run{Summary: Summary{ID: ev.RunID, StartedAt: ev.TS, Status: "running"}}
		s.runs[ev.RunID] = run
		s.order = append(s.order, ev.RunID)
	}
	run.LastEventAt = ev.TS
	if ev.SessionFile != "" {
		run.SessionFile = ev.SessionFile
	}
	if ev.ArtifactPath != "" {
		run.ArtifactPath = ev.ArtifactPath
	}
	if ev.ResumeCount > 0 {
		run.ResumeCount = ev.ResumeCount
	}
	if ev.TimeoutMs > 0 {
		run.TimeoutMs = ev.TimeoutMs
	}
	if ev.WorkflowID != "" {
		run.WorkflowID = ev.WorkflowID
	}
	if ev.WorkflowPhase != "" {
		run.WorkflowPhase = ev.WorkflowPhase
	}
	var applied Event
	switch ev.Kind {
	case "started":
		run.Agent = ev.Agent
		run.Task = ev.Task
		run.Origin = ev.Origin
		run.Provider = ev.Provider
		run.Model = ev.Model
		run.ThinkingLevel = ev.ThinkingLevel
		run.Status = "running"
		run.Resumable = false
		applied = run.appendEvent(ev)
	case "resumed":
		run.applyMeta(ev)
		run.Status = "running"
		run.EndedAt = 0
		run.CurrentTool = ""
		run.Result = ""
		run.Error = ""
		run.Resumable = false
		if run.ResumeCount == 0 {
			run.ResumeCount++
		}
		applied = run.appendEvent(ev)
	case "thinking", "text":
		// 扩展发送的是当前助手消息的累积正文；相邻同类事件合并存储，保留最终完整内容。
		if n := len(run.Events); n > 0 && run.Events[n-1].Kind == ev.Kind {
			ev.Seq = run.Events[n-1].Seq
			run.Events[n-1] = ev
			applied = ev
		} else {
			applied = run.appendEvent(ev)
		}
	case "tool_start":
		run.CurrentTool = ev.ToolName
		applied = run.appendEvent(ev)
	case "tool_end":
		if run.CurrentTool == ev.ToolName {
			run.CurrentTool = ""
		}
		applied = run.appendEvent(ev)
	case "completed", "failed", "timed_out", "stopped":
		run.applyMeta(ev)
		run.Status = ev.Kind
		run.EndedAt = ev.TS
		run.CurrentTool = ""
		run.Resumable = ev.Kind != "completed"
		if ev.Kind == "completed" && ev.Summary != "" {
			run.Result = ev.Summary
		}
		if ev.Error != "" {
			run.Error = ev.Error
		}
		applied = run.appendEvent(ev)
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
	run.EventCount = len(run.Events)
	s.evictLocked()
	return run.SummaryCopy(), applied, true
}

func truncateRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func truncateEvent(ev Event) Event {
	ev.Agent = truncateRunes(ev.Agent, metaFieldMaxLen)
	ev.Task = truncateRunes(ev.Task, taskMaxLen)
	ev.Origin = truncateRunes(ev.Origin, metaFieldMaxLen)
	ev.Provider = truncateRunes(ev.Provider, metaFieldMaxLen)
	ev.Model = truncateRunes(ev.Model, metaFieldMaxLen)
	ev.ThinkingLevel = truncateRunes(ev.ThinkingLevel, metaFieldMaxLen)
	ev.Text = truncateRunes(ev.Text, textMaxLen)
	ev.ToolCallID = truncateRunes(ev.ToolCallID, metaFieldMaxLen)
	ev.ToolName = truncateRunes(ev.ToolName, metaFieldMaxLen)
	ev.ArgsSummary = truncateRunes(ev.ArgsSummary, argsSummaryMaxLen)
	ev.ResultPreview = truncateRunes(ev.ResultPreview, resultPreviewMaxLen)
	ev.Summary = truncateRunes(ev.Summary, summaryMaxLen)
	ev.Error = truncateRunes(ev.Error, errorMaxLen)
	ev.SessionFile = truncateRunes(ev.SessionFile, pathFieldMaxLen)
	ev.ArtifactPath = truncateRunes(ev.ArtifactPath, pathFieldMaxLen)
	ev.WorkflowID = truncateRunes(ev.WorkflowID, metaFieldMaxLen)
	ev.WorkflowPhase = truncateRunes(ev.WorkflowPhase, metaFieldMaxLen)
	return ev
}

func (r *Run) applyMeta(ev Event) {
	if ev.Agent != "" {
		r.Agent = ev.Agent
	}
	if ev.Task != "" {
		r.Task = ev.Task
	}
	if ev.Origin != "" {
		r.Origin = ev.Origin
	}
	if ev.Provider != "" {
		r.Provider = ev.Provider
	}
	if ev.Model != "" {
		r.Model = ev.Model
	}
	if ev.ThinkingLevel != "" {
		r.ThinkingLevel = ev.ThinkingLevel
	}
}

func (r *Run) appendEvent(ev Event) Event {
	r.nextSeq++
	ev.Seq = r.nextSeq
	if len(r.Events) >= maxEvents {
		copy(r.Events, r.Events[1:])
		r.Events = r.Events[:len(r.Events)-1]
	}
	r.Events = append(r.Events, ev)
	return ev
}

func (r *Run) SummaryCopy() Summary { return r.Summary }

func (s *Store) evictLocked() {
	for len(s.order) > maxRuns {
		victim := -1
		for i, id := range s.order {
			run := s.runs[id]
			if run != nil && run.Status != "running" {
				victim = i
				break
			}
		}
		if victim < 0 {
			victim = 0
		}
		id := s.order[victim]
		s.order = slices.Delete(s.order, victim, victim+1)
		delete(s.runs, id)
	}
}

// List 返回摘要列表：运行中的在前，其余按开始时间倒序。
func (s *Store) List() []Summary {
	if s == nil {
		return []Summary{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Summary, 0, len(s.order))
	for _, id := range s.order {
		if run := s.runs[id]; run != nil {
			out = append(out, run.SummaryCopy())
		}
	}
	slices.SortStableFunc(out, func(a, b Summary) int {
		ar, br := a.Status == "running", b.Status == "running"
		if ar != br {
			if ar {
				return -1
			}
			return 1
		}
		switch {
		case a.StartedAt > b.StartedAt:
			return -1
		case a.StartedAt < b.StartedAt:
			return 1
		default:
			return 0
		}
	})
	return out
}

// Get 返回完整事件流副本。
func (s *Store) Get(id string) (Run, bool) {
	if s == nil || !ValidID(id) {
		return Run{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return Run{}, false
	}
	cp := *run
	cp.Events = append([]Event(nil), run.Events...)
	if cp.Events == nil {
		cp.Events = []Event{}
	}
	return cp, true
}

// GetAfter 返回 seq 大于 afterSeq 的增量事件流；当缓冲发生淘汰或序号重置时返回全量事件并标记 reset=true。
func (s *Store) GetAfter(id string, afterSeq int64) (Run, bool, bool) {
	if s == nil || !ValidID(id) {
		return Run{}, false, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return Run{}, false, false
	}
	cp := *run
	if afterSeq > run.nextSeq || (len(run.Events) > 0 && afterSeq < run.Events[0].Seq-1) {
		cp.Events = append([]Event(nil), run.Events...)
		if cp.Events == nil {
			cp.Events = []Event{}
		}
		return cp, true, true
	}
	cp.Events = make([]Event, 0)
	for _, ev := range run.Events {
		if ev.Seq > afterSeq {
			cp.Events = append(cp.Events, ev)
		}
	}
	return cp, false, true
}
