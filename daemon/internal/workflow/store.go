// Package workflow 维护由 bearbot-workflow 扩展上报的后台工作流运行状态（DESIGN 7.13 / 18）。
package workflow

import (
	"regexp"
	"slices"
	"sync"
	"time"
)

const (
	maxRuns           = 50
	maxEvents         = 500
	metaFieldMaxLen   = 200
	pathFieldMaxLen   = 1000
	scriptMaxLen      = 65536
	phaseOutputMaxLen = 4000
	resultMaxLen      = 16000
	errorMaxLen       = 4000
	messageMaxLen     = 2000
	IDPattern         = `^[A-Za-z0-9._-]{1,100}$`
)

var (
	validID    = regexp.MustCompile(IDPattern)
	validKinds = map[string]bool{
		"started": true, "resumed": true,
		"phase_started": true, "phase_completed": true, "phase_failed": true,
		"subagent_linked": true, "log": true,
		"completed": true, "failed": true, "timed_out": true, "cancelled": true,
	}
)

// ValidID 判断 workflowId 是否合法。
func ValidID(id string) bool { return validID.MatchString(id) }

// Event 是扩展上报的单条工作流事件（与 extensions/bearbot-workflow/src/report.ts 保持一致）。
type Event struct {
	WorkflowID     string `json:"workflowId"`
	TS             int64  `json:"ts"`
	Kind           string `json:"kind"`
	Name           string `json:"name,omitempty"`
	Origin         string `json:"origin,omitempty"`
	Model          string `json:"model,omitempty"`
	Script         string `json:"script,omitempty"`
	Phase          string `json:"phase,omitempty"`
	PhaseKey       string `json:"phaseKey,omitempty"`
	PhaseIndex     int    `json:"phaseIndex,omitempty"`
	PhaseStatus    string `json:"phaseStatus,omitempty"`
	PhaseOutput    string `json:"phaseOutput,omitempty"`
	RunID          string `json:"runId,omitempty"`
	Agent          string `json:"agent,omitempty"`
	Label          string `json:"label,omitempty"`
	SubagentStatus string `json:"subagentStatus,omitempty"`
	ArtifactPath   string `json:"artifactPath,omitempty"`
	Message        string `json:"message,omitempty"`
	Level          string `json:"level,omitempty"`
	Result         string `json:"result,omitempty"`
	Error          string `json:"error,omitempty"`
	ResumeCount    int    `json:"resumeCount,omitempty"`
	Resumable      bool   `json:"resumable,omitempty"`
	TimeoutMs      int64  `json:"timeoutMs,omitempty"`
	MaxSubagents   int    `json:"maxSubagents,omitempty"`
	SubagentCount  int    `json:"subagentCount,omitempty"`
	Turns          int    `json:"turns,omitempty"`
	ToolCalls      int    `json:"toolCalls,omitempty"`
	TotalTokens    int64  `json:"totalTokens,omitempty"`
	Seq            int64  `json:"seq,omitempty"`
}

// SubagentRef 是阶段内关联的子代理摘要。
type SubagentRef struct {
	RunID        string `json:"runId"`
	Agent        string `json:"agent"`
	Label        string `json:"label,omitempty"`
	Status       string `json:"status"`
	ArtifactPath string `json:"artifactPath,omitempty"`
	Error        string `json:"error,omitempty"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// Phase 是工作流内的单个阶段状态。
type Phase struct {
	Key       string        `json:"key"`
	Name      string        `json:"name"`
	Index     int           `json:"index"`
	Status    string        `json:"status"`
	StartedAt int64         `json:"startedAt"`
	EndedAt   int64         `json:"endedAt,omitempty"`
	Output    string        `json:"output,omitempty"`
	Error     string        `json:"error,omitempty"`
	Subagents []SubagentRef `json:"subagents"`
}

// Summary 是列表接口与 WebSocket 列表广播使用的轻量工作流摘要。
type Summary struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Origin          string `json:"origin"`
	Model           string `json:"model,omitempty"`
	Status          string `json:"status"` // running | completed | failed | timed_out | cancelled
	StartedAt       int64  `json:"startedAt"`
	EndedAt         int64  `json:"endedAt,omitempty"`
	LastEventAt     int64  `json:"lastEventAt"`
	CurrentPhase    string `json:"currentPhase,omitempty"`
	PhaseCount      int    `json:"phaseCount"`
	CompletedPhases int    `json:"completedPhases"`
	SubagentCount   int    `json:"subagentCount"`
	MaxSubagents    int    `json:"maxSubagents,omitempty"`
	Turns           int    `json:"turns"`
	ToolCalls       int    `json:"toolCalls"`
	TotalTokens     int64  `json:"totalTokens"`
	Result          string `json:"result,omitempty"`
	Error           string `json:"error,omitempty"`
	ArtifactPath    string `json:"artifactPath,omitempty"`
	ResumeCount     int    `json:"resumeCount,omitempty"`
	Resumable       bool   `json:"resumable,omitempty"`
	TimeoutMs       int64  `json:"timeoutMs,omitempty"`
	EventCount      int    `json:"eventCount"`
}

// Run 是带阶段列表、脚本与完整事件流的详情。
type Run struct {
	Summary
	Script  string  `json:"script,omitempty"`
	Phases  []Phase `json:"phases"`
	Events  []Event `json:"events"`
	nextSeq int64
}

// Store 保存当前进程内最近的工作流运行。
type Store struct {
	mu    sync.Mutex
	runs  map[string]*Run
	order []string
}

func NewStore() *Store {
	return &Store{runs: make(map[string]*Run)}
}

// Apply 合并一条工作流事件并返回更新后的摘要；非法事件返回 false。
func (s *Store) Apply(ev Event) (Summary, bool) {
	if s == nil || !ValidID(ev.WorkflowID) {
		return Summary{}, false
	}
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	if !validKinds[ev.Kind] {
		return Summary{}, false
	}
	ev = truncateEvent(ev)
	s.mu.Lock()
	defer s.mu.Unlock()

	run, ok := s.runs[ev.WorkflowID]
	if !ok {
		if ev.Kind != "started" && ev.Kind != "resumed" && ev.Kind != "cancelled" {
			return Summary{}, false
		}
		run = &Run{
			Summary: Summary{ID: ev.WorkflowID, StartedAt: ev.TS, Status: "running"},
			Phases:  []Phase{},
		}
		s.runs[ev.WorkflowID] = run
		s.order = append(s.order, ev.WorkflowID)
	}
	run.LastEventAt = ev.TS
	if ev.Name != "" {
		run.Name = ev.Name
	}
	if ev.Origin != "" {
		run.Origin = ev.Origin
	}
	if ev.Model != "" {
		run.Model = ev.Model
	}
	if ev.Script != "" {
		run.Script = ev.Script
	}
	if ev.ArtifactPath != "" && ev.Kind != "subagent_linked" {
		run.ArtifactPath = ev.ArtifactPath
	}
	if ev.ResumeCount > 0 {
		run.ResumeCount = ev.ResumeCount
	}
	if ev.TimeoutMs > 0 {
		run.TimeoutMs = ev.TimeoutMs
	}
	if ev.MaxSubagents > 0 {
		run.MaxSubagents = ev.MaxSubagents
	}

	switch ev.Kind {
	case "started":
		run.Status = "running"
		run.EndedAt = 0
		run.Result = ""
		run.Error = ""
		run.Resumable = false
		run.CurrentPhase = ""
		run.Phases = []Phase{}
	case "resumed":
		run.Status = "running"
		run.EndedAt = 0
		run.Result = ""
		run.Error = ""
		run.Resumable = false
		run.CurrentPhase = ""
		run.Phases = []Phase{}
		if run.ResumeCount == 0 {
			run.ResumeCount++
		}
	case "phase_started":
		ph := run.upsertPhase(ev)
		ph.Status = "running"
		if ph.StartedAt == 0 {
			ph.StartedAt = ev.TS
		}
		ph.EndedAt = 0
		ph.Error = ""
		run.CurrentPhase = ph.Name
	case "phase_completed":
		ph := run.upsertPhase(ev)
		ph.Status = "completed"
		if ph.StartedAt == 0 {
			ph.StartedAt = ev.TS
		}
		ph.EndedAt = ev.TS
		if ev.PhaseOutput != "" {
			ph.Output = ev.PhaseOutput
		}
		if run.CurrentPhase == ph.Name {
			run.CurrentPhase = ""
		}
	case "phase_failed":
		ph := run.upsertPhase(ev)
		if ev.PhaseStatus != "" {
			ph.Status = ev.PhaseStatus
		} else {
			ph.Status = "failed"
		}
		if ph.StartedAt == 0 {
			ph.StartedAt = ev.TS
		}
		ph.EndedAt = ev.TS
		if ev.Error != "" {
			ph.Error = ev.Error
		}
		if run.CurrentPhase == ph.Name {
			run.CurrentPhase = ""
		}
	case "subagent_linked":
		ph := run.upsertPhase(ev)
		if ev.RunID != "" {
			upsertSubagentRef(ph, ev)
		}
	case "completed", "failed", "timed_out", "cancelled":
		run.Status = ev.Kind
		run.EndedAt = ev.TS
		run.CurrentPhase = ""
		run.Resumable = ev.Kind != "completed"
		if ev.Kind == "completed" && ev.Result != "" {
			run.Result = ev.Result
		}
		if ev.Error != "" {
			run.Error = ev.Error
		}
	}

	if ev.SubagentCount > 0 {
		run.SubagentCount = ev.SubagentCount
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
	run.recomputePhaseCounts()
	run.appendEvent(ev)
	run.EventCount = len(run.Events)
	s.evictLocked()
	return run.Summary, true
}

func (r *Run) upsertPhase(ev Event) *Phase {
	key := ev.PhaseKey
	if key == "" {
		key = ev.Phase
	}
	if key == "" {
		key = "phase"
	}
	name := ev.Phase
	if name == "" {
		name = key
	}
	for i := range r.Phases {
		if r.Phases[i].Key == key {
			return &r.Phases[i]
		}
	}
	r.Phases = append(r.Phases, Phase{
		Key:       key,
		Name:      name,
		Index:     ev.PhaseIndex,
		Status:    "running",
		StartedAt: ev.TS,
		Subagents: []SubagentRef{},
	})
	return &r.Phases[len(r.Phases)-1]
}

func upsertSubagentRef(ph *Phase, ev Event) {
	for i := range ph.Subagents {
		if ph.Subagents[i].RunID == ev.RunID {
			if ev.Agent != "" {
				ph.Subagents[i].Agent = ev.Agent
			}
			if ev.Label != "" {
				ph.Subagents[i].Label = ev.Label
			}
			if ev.SubagentStatus != "" {
				ph.Subagents[i].Status = ev.SubagentStatus
			}
			if ev.ArtifactPath != "" {
				ph.Subagents[i].ArtifactPath = ev.ArtifactPath
			}
			if ev.Error != "" {
				ph.Subagents[i].Error = ev.Error
			}
			ph.Subagents[i].UpdatedAt = ev.TS
			return
		}
	}
	status := ev.SubagentStatus
	if status == "" {
		status = "running"
	}
	ph.Subagents = append(ph.Subagents, SubagentRef{
		RunID:        ev.RunID,
		Agent:        ev.Agent,
		Label:        ev.Label,
		Status:       status,
		ArtifactPath: ev.ArtifactPath,
		Error:        ev.Error,
		UpdatedAt:    ev.TS,
	})
}

func (r *Run) recomputePhaseCounts() {
	r.PhaseCount = len(r.Phases)
	done := 0
	for _, p := range r.Phases {
		if p.Status == "completed" {
			done++
		}
	}
	r.CompletedPhases = done
}

func (r *Run) appendEvent(ev Event) {
	r.nextSeq++
	ev.Seq = r.nextSeq
	if len(r.Events) >= maxEvents {
		copy(r.Events, r.Events[1:])
		r.Events = r.Events[:len(r.Events)-1]
	}
	r.Events = append(r.Events, ev)
}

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

func truncateRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func truncateEvent(ev Event) Event {
	ev.Name = truncateRunes(ev.Name, metaFieldMaxLen)
	ev.Origin = truncateRunes(ev.Origin, metaFieldMaxLen)
	ev.Model = truncateRunes(ev.Model, metaFieldMaxLen)
	ev.Script = truncateRunes(ev.Script, scriptMaxLen)
	ev.Phase = truncateRunes(ev.Phase, metaFieldMaxLen)
	ev.PhaseKey = truncateRunes(ev.PhaseKey, metaFieldMaxLen)
	ev.PhaseStatus = truncateRunes(ev.PhaseStatus, metaFieldMaxLen)
	ev.PhaseOutput = truncateRunes(ev.PhaseOutput, phaseOutputMaxLen)
	ev.RunID = truncateRunes(ev.RunID, metaFieldMaxLen)
	ev.Agent = truncateRunes(ev.Agent, metaFieldMaxLen)
	ev.Label = truncateRunes(ev.Label, metaFieldMaxLen)
	ev.SubagentStatus = truncateRunes(ev.SubagentStatus, metaFieldMaxLen)
	ev.ArtifactPath = truncateRunes(ev.ArtifactPath, pathFieldMaxLen)
	ev.Message = truncateRunes(ev.Message, messageMaxLen)
	ev.Result = truncateRunes(ev.Result, resultMaxLen)
	ev.Error = truncateRunes(ev.Error, errorMaxLen)
	return ev
}

func clonePhases(phases []Phase) []Phase {
	out := make([]Phase, len(phases))
	for i, p := range phases {
		cp := p
		cp.Subagents = append([]SubagentRef(nil), p.Subagents...)
		if cp.Subagents == nil {
			cp.Subagents = []SubagentRef{}
		}
		out[i] = cp
	}
	return out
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
			out = append(out, run.Summary)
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

// Get 返回完整阶段明细与事件流副本。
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
	cp.Phases = clonePhases(run.Phases)
	cp.Events = append([]Event(nil), run.Events...)
	if cp.Events == nil {
		cp.Events = []Event{}
	}
	return cp, true
}

// GetAfter 返回 seq 大于 afterSeq 的增量事件流；发生溢出或序号重置时返回全量并标记 reset=true。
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
	cp.Phases = clonePhases(run.Phases)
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
