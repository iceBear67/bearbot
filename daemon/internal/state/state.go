package state

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	Version = 1

	IncidentRepairing   = "repairing"
	IncidentResuming    = "resuming"
	IncidentProbation   = "probation"
	IncidentMaintenance = "maintenance"
)

type Origin struct {
	Thread    *string `json:"thread"`
	Requester *string `json:"requester"`
}

type Maintenance struct {
	Reason     string    `json:"reason"`
	IncidentID *string   `json:"incidentId"`
	Since      time.Time `json:"since"`
}

type PendingApply struct {
	CheckID  string `json:"checkId"`
	Snapshot string `json:"snapshot"`
	Summary  string `json:"summary"`
	Origin   Origin `json:"origin"`
}

type LastExit struct {
	Code       *int      `json:"code"`
	Signal     *string   `json:"signal"`
	StderrTail string    `json:"stderrTail"`
	At         time.Time `json:"at"`
}

type Applied struct {
	Snapshot string `json:"snapshot"`
	Summary  string `json:"summary"`
	Origin   Origin `json:"origin"`
}

type IncidentNotice struct {
	ID           string   `json:"id"`
	Trigger      string   `json:"trigger"`
	Summary      string   `json:"summary"`
	ChangedFiles []string `json:"changedFiles"`
	Lesson       string   `json:"lesson"`
	Origin       Origin   `json:"origin"`
}

type ClassifierRestore struct {
	Restored bool   `json:"restored"`
	Detail   string `json:"detail"`
}

type ToolBaseline struct {
	Tools    []string `json:"tools"`
	Commands []string `json:"commands"`
}

type ToolChanges struct {
	ToolsAdded      []string `json:"toolsAdded,omitempty"`
	ToolsRemoved    []string `json:"toolsRemoved,omitempty"`
	CommandsAdded   []string `json:"commandsAdded,omitempty"`
	CommandsRemoved []string `json:"commandsRemoved,omitempty"`
}

type Deliver struct {
	LastExit          *LastExit          `json:"lastExit"`
	Applied           *Applied           `json:"applied"`
	Incident          *IncidentNotice    `json:"incident"`
	ClassifierRestore *ClassifierRestore `json:"classifierRestore"`
}

type Reverted struct {
	Ref     string `json:"ref"`
	Summary string `json:"summary"`
}

type Rollback struct {
	ID         int        `json:"id"`
	Target     string     `json:"target"`
	Saved      string     `json:"saved"`
	Reverted   []Reverted `json:"reverted"`
	Requesters []string   `json:"requesters"`
	Thread     *string    `json:"thread"`
	Notified   bool       `json:"notified"`
}

type OpenIncident struct {
	ID        string   `json:"id"`
	Trigger   string   `json:"trigger"`
	Attempts  int      `json:"attempts"`
	State     string   `json:"state"`
	LastApply *Applied `json:"lastApply"`
}

type ClassifierTurn struct {
	TurnID    string    `json:"turnId"`
	StartedAt time.Time `json:"startedAt"`
	Senders   []string  `json:"senders"`
}

type State struct {
	Version         int             `json:"version"`
	SessionID       string          `json:"sessionId,omitempty"`
	SessionFile     string          `json:"sessionFile,omitempty"`
	RunningSnapshot string          `json:"runningSnapshot,omitempty"`
	LastGoodPending bool            `json:"lastGoodPending"`
	ProbationUntil  *time.Time      `json:"probationUntil"`
	Maintenance     *Maintenance    `json:"maintenance"`
	Crashes         []time.Time     `json:"crashes"`
	PendingApply    *PendingApply   `json:"pendingApply"`
	Deliver         Deliver         `json:"deliver"`
	Rollback        *Rollback       `json:"rollback"`
	OpenIncident    *OpenIncident   `json:"openIncident"`
	ClassifierTurn  *ClassifierTurn `json:"classifierTurn"`
	ToolBaseline    *ToolBaseline   `json:"toolBaseline"`
}

func New() *State { return &State{Version: Version} }

func Load(path string) (*State, bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return New(), false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("读取 %s 失败：%w", path, err)
	}
	var probe struct {
		Version *int `json:"version"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return nil, true, fmt.Errorf("%s 不是有效的 JSON：%w", path, err)
	}
	switch {
	case probe.Version == nil:
		return nil, true, fmt.Errorf("%s 中没有 version", path)
	case *probe.Version != Version:
		return nil, true, fmt.Errorf("%s 的版本为 %d，这个 bearbotd 只支持版本 %d", path, *probe.Version, Version)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	st := &State{}
	if err := dec.Decode(st); err != nil {
		return nil, true, fmt.Errorf("无法解析 %s：%w", path, err)
	}
	return st, true, nil
}

func Save(path string, s *State) error {
	s.Version = Version
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".state-*.json")
	if err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	tmp := f.Name()
	if err = f.Chmod(0o600); err == nil {
		_, err = f.Write(append(data, '\n'))
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp)
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if d, derr := os.Open(dir); derr != nil {
		err = derr
	} else {
		err = d.Sync()
		d.Close()
	}
	if err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	return nil
}

func NewSessionID(now time.Time) string {
	var b [4]byte
	rand.Read(b[:])
	return "bearbot-" + now.UTC().Format("20060102150405") + "-" + hex.EncodeToString(b[:])
}

func Ptr[T any](v T) *T { return &v }
