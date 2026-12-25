// Package workflow 维护由 bearbot-workflow 扩展上报的后台工作流运行状态（DESIGN 7.13 / 18）。
package workflow

import (
	"time"

	"bearbot/daemon/internal/runstore"
)

const (
	maxRuns           = runstore.DefaultMaxRuns
	maxEvents         = runstore.DefaultMaxEvents
	metaFieldMaxLen   = 200
	pathFieldMaxLen   = 1000
	scriptMaxLen      = 65536
	phaseOutputMaxLen = 4000
	resultMaxLen      = 16000
	errorMaxLen       = 4000
	messageMaxLen     = 2000
	IDPattern         = runstore.IDPattern
)

var validKinds = map[string]bool{
	"started": true, "resumed": true,
	"phase_started": true, "phase_completed": true, "phase_failed": true,
	"subagent_linked": true, "log": true,
	"completed": true, "failed": true, "timed_out": true, "cancelled": true,
}

// ValidID 判断 workflowId 是否合法。
func ValidID(id string) bool { return runstore.ValidID(id) }

// Event 是扩展上报的单条工作流事件（与 extensions/bearbot-workflow/src/report.ts 一致）。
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
	Script string  `json:"script,omitempty"`
	Phases []Phase `json:"phases"`
	Events []Event `json:"events"`
}

// Store 保存当前进程内最近的工作流运行。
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
				r.Phases = clonePhases(r.Phases)
				r.Events = evs
				return r
			},
		}),
	}
}

// Apply 合并一条工作流事件并返回更新后的摘要；非法事件返回 false。
func (s *Store) Apply(ev Event) (Summary, bool) {
	if s == nil || !ValidID(ev.WorkflowID) || !validKinds[ev.Kind] {
		return Summary{}, false
	}
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	ev = truncateEvent(ev)
	return s.rs.Mutate(
		ev.WorkflowID,
		func() (Run, bool) {
			if ev.Kind != "started" && ev.Kind != "resumed" && ev.Kind != "cancelled" {
				return Run{}, false
			}
			return Run{
				Summary: Summary{ID: ev.WorkflowID, StartedAt: ev.TS, Status: "running"},
				Phases:  []Phase{},
			}, true
		},
		func(run *Run, log *runstore.EventLog[Event]) {
			run.LastEventAt = ev.TS
			setNonEmpty(&run.Name, ev.Name)
			setNonEmpty(&run.Origin, ev.Origin)
			setNonEmpty(&run.Model, ev.Model)
			setNonEmpty(&run.Script, ev.Script)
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
			case "started", "resumed":
				run.Status, run.EndedAt, run.Result, run.Error, run.Resumable, run.CurrentPhase = "running", 0, "", "", false, ""
				run.Phases = []Phase{}
				if ev.Kind == "resumed" && run.ResumeCount == 0 {
					run.ResumeCount++
				}
			case "phase_started":
				ph := run.upsertPhase(ev)
				ph.Status, ph.EndedAt, ph.Error = "running", 0, ""
				if ph.StartedAt == 0 {
					ph.StartedAt = ev.TS
				}
				run.CurrentPhase = ph.Name
			case "phase_completed", "phase_failed":
				ph := run.upsertPhase(ev)
				if ev.Kind == "phase_completed" {
					ph.Status = "completed"
					setNonEmpty(&ph.Output, ev.PhaseOutput)
				} else {
					ph.Status = "failed"
					setNonEmpty(&ph.Status, ev.PhaseStatus)
					setNonEmpty(&ph.Error, ev.Error)
				}
				if ph.StartedAt == 0 {
					ph.StartedAt = ev.TS
				}
				ph.EndedAt = ev.TS
				if run.CurrentPhase == ph.Name {
					run.CurrentPhase = ""
				}
			case "subagent_linked":
				ph := run.upsertPhase(ev)
				if ev.RunID != "" {
					upsertSubagentRef(ph, ev)
				}
			case "completed", "failed", "timed_out", "cancelled":
				run.Status, run.EndedAt, run.CurrentPhase = ev.Kind, ev.TS, ""
				run.Resumable = ev.Kind != "completed"
				if ev.Kind == "completed" {
					setNonEmpty(&run.Result, ev.Result)
				}
				setNonEmpty(&run.Error, ev.Error)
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
			log.Append(ev)
			run.EventCount = log.Len()
		},
	)
}

func setNonEmpty(dst *string, val string) {
	if val != "" {
		*dst = val
	}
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
			setNonEmpty(&ph.Subagents[i].Agent, ev.Agent)
			setNonEmpty(&ph.Subagents[i].Label, ev.Label)
			setNonEmpty(&ph.Subagents[i].Status, ev.SubagentStatus)
			setNonEmpty(&ph.Subagents[i].ArtifactPath, ev.ArtifactPath)
			setNonEmpty(&ph.Subagents[i].Error, ev.Error)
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

func truncateEvent(ev Event) Event {
	ev.Name = runstore.TruncateRunes(ev.Name, metaFieldMaxLen)
	ev.Origin = runstore.TruncateRunes(ev.Origin, metaFieldMaxLen)
	ev.Model = runstore.TruncateRunes(ev.Model, metaFieldMaxLen)
	ev.Script = runstore.TruncateRunes(ev.Script, scriptMaxLen)
	ev.Phase = runstore.TruncateRunes(ev.Phase, metaFieldMaxLen)
	ev.PhaseKey = runstore.TruncateRunes(ev.PhaseKey, metaFieldMaxLen)
	ev.PhaseStatus = runstore.TruncateRunes(ev.PhaseStatus, metaFieldMaxLen)
	ev.PhaseOutput = runstore.TruncateRunes(ev.PhaseOutput, phaseOutputMaxLen)
	ev.RunID = runstore.TruncateRunes(ev.RunID, metaFieldMaxLen)
	ev.Agent = runstore.TruncateRunes(ev.Agent, metaFieldMaxLen)
	ev.Label = runstore.TruncateRunes(ev.Label, metaFieldMaxLen)
	ev.SubagentStatus = runstore.TruncateRunes(ev.SubagentStatus, metaFieldMaxLen)
	ev.ArtifactPath = runstore.TruncateRunes(ev.ArtifactPath, pathFieldMaxLen)
	ev.Message = runstore.TruncateRunes(ev.Message, messageMaxLen)
	ev.Result = runstore.TruncateRunes(ev.Result, resultMaxLen)
	ev.Error = runstore.TruncateRunes(ev.Error, errorMaxLen)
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
	return s.rs.List()
}

// Get 返回完整阶段明细与事件流副本。
func (s *Store) Get(id string) (Run, bool) {
	if s == nil {
		return Run{}, false
	}
	return s.rs.Get(id)
}

// GetAfter 返回 seq 大于 afterSeq 的增量事件流；发生溢出或序号重置时返回全量并标记 reset=true。
func (s *Store) GetAfter(id string, afterSeq int64) (Run, bool, bool) {
	if s == nil {
		return Run{}, false, false
	}
	return s.rs.GetAfter(id, afterSeq)
}
