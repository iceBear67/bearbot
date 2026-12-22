package wire

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/state"
)

type AgentState string

const (
	Stopped     AgentState = "stopped"
	Starting    AgentState = "starting"
	Running     AgentState = "running"
	Draining    AgentState = "draining"
	Restarting  AgentState = "restarting"
	Incident    AgentState = "incident"
	Repairing   AgentState = "repairing"
	Resuming    AgentState = "resuming"
	Maintenance AgentState = "maintenance"
	RollingBack AgentState = "rolling_back"

	EventExtensionError = "extension_error"
	EventState          = "state"
	EventIncident       = "incident"

	ReportFixed     = "fixed"
	ReportCannotFix = "cannot_fix"
)

func (s AgentState) AgentProcessExists() bool {
	return s == Starting || s == Running || s == Draining || s == Restarting
}

func Time(t time.Time) string { return t.Local().Format("2006-01-02T15:04:05.000Z07:00") }

func TimePtr(t *time.Time) *string {
	if t == nil {
		return nil
	}
	return state.Ptr(Time(*t))
}

type PendingApplyInfo struct {
	Snapshot string `json:"snapshot"`
	Summary  string `json:"summary"`
}

type IncidentInfo struct {
	ID       string `json:"id"`
	Trigger  string `json:"trigger"`
	Attempts int    `json:"attempts"`
}

type MaintenanceInfo struct {
	Reason     string  `json:"reason"`
	IncidentID *string `json:"incidentId"`
	Since      string  `json:"since"`
}

type RollbackInfo struct {
	ID       int    `json:"id"`
	Target   string `json:"target"`
	Notified bool   `json:"notified"`
}

type StatusInfo struct {
	State           AgentState        `json:"state"`
	Reason          *string           `json:"reason"`
	PID             *int              `json:"pid"`
	StartedAt       *string           `json:"startedAt"`
	Restarts        int               `json:"restarts"`
	CrashesInWindow int               `json:"crashesInWindow"`
	ProbationUntil  *string           `json:"probationUntil"`
	SessionID       *string           `json:"sessionId"`
	RunningSnapshot *string           `json:"runningSnapshot"`
	LastGood        *string           `json:"lastGood"`
	PendingApply    *PendingApplyInfo `json:"pendingApply"`
	Incident        *IncidentInfo     `json:"incident"`
	Maintenance     *MaintenanceInfo  `json:"maintenance"`
	Rollback        *RollbackInfo     `json:"rollback"`
	Console         bool              `json:"console"`
}

type ReadyResult struct {
	LastExit          *state.LastExit          `json:"lastExit,omitempty"`
	Applied           *state.Applied           `json:"applied,omitempty"`
	Incident          *state.IncidentNotice    `json:"incident,omitempty"`
	Rollback          *state.Rollback          `json:"rollback,omitempty"`
	ClassifierRestore *state.ClassifierRestore `json:"classifierRestore,omitempty"`
	ToolChanges       *state.ToolChanges       `json:"toolChanges,omitempty"`
}

type BridgeEvent struct {
	Type           string
	ExtensionError pirpc.ExtensionError
	State          AgentState
	Reason         *string
	Incident       *state.IncidentNotice
}

func (e BridgeEvent) MarshalJSON() ([]byte, error) {
	switch e.Type {
	case EventExtensionError:
		x := e.ExtensionError
		return json.Marshal(map[string]any{"type": e.Type, "extensionPath": x.ExtensionPath, "event": x.Event, "error": x.Error})
	case EventState:
		return json.Marshal(map[string]any{"type": e.Type, "state": e.State, "reason": e.Reason})
	case EventIncident:
		return json.Marshal(map[string]any{"type": e.Type, "incident": e.Incident})
	default:
		return nil, fmt.Errorf("unknown bridge event type %q", e.Type)
	}
}

type ClassifierDecision struct {
	Time        string `json:"time"`
	TurnID      string `json:"turnId"`
	Tool        string `json:"tool"`
	ArgsSummary string `json:"argsSummary"`
	Decision    string `json:"decision"`
	Reason      string `json:"reason"`
	Basis       string `json:"basis"`
	DurationMs  int64  `json:"durationMs"`
}

var validDecisionBases = []string{"admin-rule", "builtin", "model", "cache", "classifier-error", "rules-file"}

func (d ClassifierDecision) Validate() error {
	switch {
	case d.Time == "" || d.TurnID == "" || d.Tool == "":
		return fmt.Errorf("time、turnId、tool 不能为空")
	case d.Decision != "allow" && d.Decision != "deny":
		return fmt.Errorf("decision 必须是 allow 或 deny，收到 %q", d.Decision)
	case !slices.Contains(validDecisionBases, d.Basis):
		return fmt.Errorf("basis %q 无效", d.Basis)
	case d.DurationMs < 0:
		return fmt.Errorf("durationMs 不能为负数")
	}
	return nil
}

type DecisionRecord struct {
	Type string `json:"type"`
	ClassifierDecision
}

type RecoveryReport struct {
	Status       string   `json:"status"`
	Summary      string   `json:"summary"`
	ChangedFiles []string `json:"changed_files"`
	Lesson       string   `json:"lesson"`
}

func (r RecoveryReport) Validate() error {
	switch {
	case r.Status != ReportFixed && r.Status != ReportCannotFix:
		return fmt.Errorf("status 必须是 fixed 或 cannot_fix，收到 %q", r.Status)
	case r.Summary == "":
		return fmt.Errorf("summary 不能为空")
	case strings.ContainsRune(r.Summary, 0):
		return fmt.Errorf("summary 不能包含 NUL 字符")
	case r.ChangedFiles == nil:
		return fmt.Errorf("changed_files 必须是数组")
	}
	return nil
}

type PlatformStatus struct {
	Name             string  `json:"name"`
	State            string  `json:"state"`
	Since            *string `json:"since"`
	LastDisconnectAt *string `json:"lastDisconnectAt"`
	LastReconnectAt  *string `json:"lastReconnectAt"`
	LastError        *string `json:"lastError"`
	LastErrorAt      *string `json:"lastErrorAt"`
}

type AdminInfo struct {
	Identity     string  `json:"identity"`
	DisplayName  *string `json:"displayName"`
	NotifyThread *string `json:"notifyThread"`
	AddedBy      *string `json:"addedBy"`
	AddedAt      *string `json:"addedAt"`
	Builtin      bool    `json:"builtin"`
}

type TextResult struct {
	Text string `json:"text"`
}
