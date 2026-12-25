// Package workflow 维护由 bearbot-workflow 扩展上报的后台工作流运行状态（DESIGN 7.13 / 18）。
package workflow

import (
	"context"
	"time"

	"bearbot/daemon/internal/runstore"
)

const (
	maxRuns           = runstore.DefaultMaxRuns
	maxEvents         = runstore.DefaultMaxEvents
	maxAsks           = 50
	maxAskOptions     = 12
	metaFieldMaxLen   = 200
	pathFieldMaxLen   = 1000
	scriptMaxLen      = 65536
	phaseOutputMaxLen = 4000
	resultMaxLen      = 16000
	errorMaxLen       = 4000
	messageMaxLen     = 2000
	askQuestionMaxLen = 2000
	askContextMaxLen  = 8000
	askAnswerMaxLen   = 8000
	askDescMaxLen     = 300
	IDPattern         = runstore.IDPattern
)

var validKinds = map[string]bool{
	"started": true, "resumed": true,
	"phase_started": true, "phase_completed": true, "phase_failed": true,
	"subagent_linked": true, "ask_created": true, "ask_resolved": true, "log": true,
	"completed": true, "failed": true, "timed_out": true, "cancelled": true,
}

// AskOption 是工作流提问中的一个预设选项。
type AskOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Style       string `json:"style,omitempty"`
}

// AskSelectedOption 是答复中命中的预设选项摘要。
type AskSelectedOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// PendingAsk 是工作流当前正在等待主管答复的问题详情。
type PendingAsk struct {
	AskID         string      `json:"askId"`
	AskKey        string      `json:"askKey,omitempty"`
	Phase         string      `json:"phase,omitempty"`
	PhaseKey      string      `json:"phaseKey,omitempty"`
	Question      string      `json:"question"`
	Options       []AskOption `json:"options"`
	Context       string      `json:"context,omitempty"`
	AllowFreeText bool        `json:"allowFreeText"`
	AskedAt       int64       `json:"askedAt"`
	ExpiresAt     int64       `json:"expiresAt,omitempty"`
}

// AskRecord 是工作流已解决的提问与答复历史条目。
type AskRecord struct {
	AskID          string             `json:"askId"`
	AskKey         string             `json:"askKey,omitempty"`
	Phase          string             `json:"phase,omitempty"`
	PhaseKey       string             `json:"phaseKey,omitempty"`
	Question       string             `json:"question"`
	Status         string             `json:"status"` // answered | timed_out | cancelled
	AskedAt        int64              `json:"askedAt,omitempty"`
	AnsweredAt     int64              `json:"answeredAt"`
	Answer         string             `json:"answer,omitempty"`
	SelectedOption *AskSelectedOption `json:"selectedOption,omitempty"`
	Note           string             `json:"note,omitempty"`
	AnsweredBy     string             `json:"answeredBy,omitempty"`
	Source         string             `json:"source,omitempty"`
}

// ValidID 判断 workflowId 是否合法。
func ValidID(id string) bool { return runstore.ValidID(id) }

// Event 是扩展上报的单条工作流事件（与 extensions/bearbot-workflow/src/report.ts 一致）。
type Event struct {
	WorkflowID     string             `json:"workflowId"`
	TS             int64              `json:"ts"`
	Kind           string             `json:"kind"`
	Name           string             `json:"name,omitempty"`
	Origin         string             `json:"origin,omitempty"`
	Model          string             `json:"model,omitempty"`
	Script         string             `json:"script,omitempty"`
	Phase          string             `json:"phase,omitempty"`
	PhaseKey       string             `json:"phaseKey,omitempty"`
	PhaseIndex     int                `json:"phaseIndex,omitempty"`
	PhaseStatus    string             `json:"phaseStatus,omitempty"`
	PhaseOutput    string             `json:"phaseOutput,omitempty"`
	RunID          string             `json:"runId,omitempty"`
	Agent          string             `json:"agent,omitempty"`
	Label          string             `json:"label,omitempty"`
	SubagentStatus string             `json:"subagentStatus,omitempty"`
	ArtifactPath   string             `json:"artifactPath,omitempty"`
	AskID          string             `json:"askId,omitempty"`
	AskKey         string             `json:"askKey,omitempty"`
	Question       string             `json:"question,omitempty"`
	Options        []AskOption        `json:"options,omitempty"`
	Context        string             `json:"context,omitempty"`
	AllowFreeText  *bool              `json:"allowFreeText,omitempty"`
	AskedAt        int64              `json:"askedAt,omitempty"`
	ExpiresAt      int64              `json:"expiresAt,omitempty"`
	AskStatus      string             `json:"askStatus,omitempty"`
	Answer         string             `json:"answer,omitempty"`
	SelectedOption *AskSelectedOption `json:"selectedOption,omitempty"`
	Note           string             `json:"note,omitempty"`
	AnsweredBy     string             `json:"answeredBy,omitempty"`
	AnswerSource   string             `json:"answerSource,omitempty"`
	Message        string             `json:"message,omitempty"`
	Level          string             `json:"level,omitempty"`
	Result         string             `json:"result,omitempty"`
	Error          string             `json:"error,omitempty"`
	ResumeCount    int                `json:"resumeCount,omitempty"`
	Resumable      bool               `json:"resumable,omitempty"`
	TimeoutMs      int64              `json:"timeoutMs,omitempty"`
	MaxSubagents   int                `json:"maxSubagents,omitempty"`
	SubagentCount  int                `json:"subagentCount,omitempty"`
	Turns          int                `json:"turns,omitempty"`
	ToolCalls      int                `json:"toolCalls,omitempty"`
	TotalTokens    int64              `json:"totalTokens,omitempty"`
	Seq            int64              `json:"seq,omitempty"`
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
	ID              string      `json:"id"`
	Name            string      `json:"name"`
	Origin          string      `json:"origin"`
	Model           string      `json:"model,omitempty"`
	Status          string      `json:"status"` // running | waiting | completed | failed | timed_out | cancelled
	StartedAt       int64       `json:"startedAt"`
	EndedAt         int64       `json:"endedAt,omitempty"`
	LastEventAt     int64       `json:"lastEventAt"`
	CurrentPhase    string      `json:"currentPhase,omitempty"`
	PendingAsk      *PendingAsk `json:"pendingAsk,omitempty"`
	PhaseCount      int         `json:"phaseCount"`
	CompletedPhases int         `json:"completedPhases"`
	SubagentCount   int         `json:"subagentCount"`
	MaxSubagents    int         `json:"maxSubagents,omitempty"`
	Turns           int         `json:"turns"`
	ToolCalls       int         `json:"toolCalls"`
	TotalTokens     int64       `json:"totalTokens"`
	Result          string      `json:"result,omitempty"`
	Error           string      `json:"error,omitempty"`
	ArtifactPath    string      `json:"artifactPath,omitempty"`
	ResumeCount     int         `json:"resumeCount,omitempty"`
	Resumable       bool        `json:"resumable,omitempty"`
	TimeoutMs       int64       `json:"timeoutMs,omitempty"`
	EventCount      int         `json:"eventCount"`
}

// Run 是带阶段列表、脚本与完整事件流的详情。
type Run struct {
	Summary
	Script string      `json:"script,omitempty"`
	Phases []Phase     `json:"phases"`
	Asks   []AskRecord `json:"asks,omitempty"`
	Events []Event     `json:"events"`
}

// Store 保存当前进程内最近的工作流运行。
type Store struct {
	rs     *runstore.RunStore[Summary, Event, Run]
	broker *commandBroker
}

func NewStore() *Store {
	return &Store{
		rs: runstore.New(runstore.Spec[Summary, Event, Run]{
			MaxRuns:     maxRuns,
			MaxEvents:   maxEvents,
			Summary:     func(r *Run) Summary { return cloneSummary(r.Summary) },
			IsRunning:   func(s Summary) bool { return s.Status == "running" || s.Status == "waiting" },
			StartedAt:   func(s Summary) int64 { return s.StartedAt },
			EventSeq:    func(e Event) int64 { return e.Seq },
			SetEventSeq: func(e *Event, seq int64) { e.Seq = seq },
			CloneRun: func(r Run, evs []Event) Run {
				r.Summary = cloneSummary(r.Summary)
				r.Phases = clonePhases(r.Phases)
				r.Asks = cloneAsks(r.Asks)
				r.Events = evs
				return r
			},
		}),
		broker: newCommandBroker(),
	}
}

// SubscribeCommands 订阅发往 bearbot-workflow 的控制命令流。
func (s *Store) SubscribeCommands() *CommandSubscription {
	if s == nil || s.broker == nil {
		return nil
	}
	return s.broker.subscribe()
}

// UnsubscribeCommands 取消订阅控制命令流。
func (s *Store) UnsubscribeCommands(sub *CommandSubscription) {
	if s == nil || s.broker == nil || sub == nil {
		return
	}
	s.broker.unsubscribe(sub)
}

// DispatchCommand 向在线的 bearbot-workflow 派发一条控制命令并等待同步结果。
func (s *Store) DispatchCommand(ctx context.Context, cmd Command) (CommandResult, error) {
	if s == nil || s.broker == nil {
		return CommandResult{}, ErrAgentDisconnected
	}
	return s.broker.dispatch(ctx, cmd)
}

// CompleteCommand 由 agent 回调某条控制命令的执行结果。
func (s *Store) CompleteCommand(commandID string, res CommandResult) bool {
	if s == nil || s.broker == nil {
		return false
	}
	return s.broker.complete(commandID, res)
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
				run.PendingAsk = nil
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
			case "ask_created":
				allowFree := true
				if ev.AllowFreeText != nil {
					allowFree = *ev.AllowFreeText
				}
				askedAt := ev.AskedAt
				if askedAt <= 0 {
					askedAt = ev.TS
				}
				opts := make([]AskOption, len(ev.Options))
				copy(opts, ev.Options)
				run.Status = "waiting"
				run.PendingAsk = &PendingAsk{
					AskID:         ev.AskID,
					AskKey:        ev.AskKey,
					Phase:         ev.Phase,
					PhaseKey:      ev.PhaseKey,
					Question:      ev.Question,
					Options:       opts,
					Context:       ev.Context,
					AllowFreeText: allowFree,
					AskedAt:       askedAt,
					ExpiresAt:     ev.ExpiresAt,
				}
			case "ask_resolved":
				var askedAt int64
				question := ev.Question
				if run.PendingAsk != nil && (ev.AskID == "" || run.PendingAsk.AskID == ev.AskID) {
					askedAt = run.PendingAsk.AskedAt
					if question == "" {
						question = run.PendingAsk.Question
					}
					run.PendingAsk = nil
				}
				if run.Status == "waiting" {
					run.Status = "running"
				}
				if ev.AskID != "" {
					status := ev.AskStatus
					if status == "" {
						status = "answered"
					}
					var sel *AskSelectedOption
					if ev.SelectedOption != nil {
						cp := *ev.SelectedOption
						sel = &cp
					}
					rec := AskRecord{
						AskID:          ev.AskID,
						AskKey:         ev.AskKey,
						Phase:          ev.Phase,
						PhaseKey:       ev.PhaseKey,
						Question:       question,
						Status:         status,
						AskedAt:        askedAt,
						AnsweredAt:     ev.TS,
						Answer:         ev.Answer,
						SelectedOption: sel,
						Note:           ev.Note,
						AnsweredBy:     ev.AnsweredBy,
						Source:         ev.AnswerSource,
					}
					run.Asks = append(run.Asks, rec)
					if len(run.Asks) > maxAsks {
						run.Asks = append([]AskRecord(nil), run.Asks[len(run.Asks)-maxAsks:]...)
					}
				}
			case "completed", "failed", "timed_out", "cancelled":
				run.Status, run.EndedAt, run.CurrentPhase = ev.Kind, ev.TS, ""
				run.PendingAsk = nil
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
	ev.AskID = runstore.TruncateRunes(ev.AskID, metaFieldMaxLen)
	ev.AskKey = runstore.TruncateRunes(ev.AskKey, metaFieldMaxLen)
	ev.Question = runstore.TruncateRunes(ev.Question, askQuestionMaxLen)
	ev.Context = runstore.TruncateRunes(ev.Context, askContextMaxLen)
	ev.AskStatus = runstore.TruncateRunes(ev.AskStatus, metaFieldMaxLen)
	ev.Answer = runstore.TruncateRunes(ev.Answer, askAnswerMaxLen)
	ev.Note = runstore.TruncateRunes(ev.Note, askAnswerMaxLen)
	ev.AnsweredBy = runstore.TruncateRunes(ev.AnsweredBy, metaFieldMaxLen)
	ev.AnswerSource = runstore.TruncateRunes(ev.AnswerSource, metaFieldMaxLen)
	if len(ev.Options) > 0 {
		n := min(len(ev.Options), maxAskOptions)
		opts := make([]AskOption, n)
		for i := 0; i < n; i++ {
			opts[i] = AskOption{
				ID:          runstore.TruncateRunes(ev.Options[i].ID, metaFieldMaxLen),
				Label:       runstore.TruncateRunes(ev.Options[i].Label, metaFieldMaxLen),
				Description: runstore.TruncateRunes(ev.Options[i].Description, askDescMaxLen),
				Style:       runstore.TruncateRunes(ev.Options[i].Style, metaFieldMaxLen),
			}
		}
		ev.Options = opts
	}
	if ev.SelectedOption != nil {
		ev.SelectedOption = &AskSelectedOption{
			ID:          runstore.TruncateRunes(ev.SelectedOption.ID, metaFieldMaxLen),
			Label:       runstore.TruncateRunes(ev.SelectedOption.Label, metaFieldMaxLen),
			Description: runstore.TruncateRunes(ev.SelectedOption.Description, askDescMaxLen),
		}
	}
	ev.Message = runstore.TruncateRunes(ev.Message, messageMaxLen)
	ev.Result = runstore.TruncateRunes(ev.Result, resultMaxLen)
	ev.Error = runstore.TruncateRunes(ev.Error, errorMaxLen)
	return ev
}

func cloneSummary(s Summary) Summary {
	if s.PendingAsk != nil {
		cp := *s.PendingAsk
		cp.Options = append([]AskOption(nil), s.PendingAsk.Options...)
		if cp.Options == nil {
			cp.Options = []AskOption{}
		}
		s.PendingAsk = &cp
	}
	return s
}

func cloneAsks(asks []AskRecord) []AskRecord {
	if len(asks) == 0 {
		return nil
	}
	out := make([]AskRecord, len(asks))
	for i, a := range asks {
		cp := a
		if a.SelectedOption != nil {
			sel := *a.SelectedOption
			cp.SelectedOption = &sel
		}
		out[i] = cp
	}
	return out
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
