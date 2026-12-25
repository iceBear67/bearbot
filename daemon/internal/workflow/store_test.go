package workflow

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestStoreLifecycleAndIncrementalFetch(t *testing.T) {
	st := NewStore()

	// 非法 ID 或首条事件不是 started/resumed/cancelled 时拒绝。
	if _, ok := st.Apply(Event{WorkflowID: "../bad", Kind: "started"}); ok {
		t.Fatal("invalid workflow id accepted")
	}
	if _, ok := st.Apply(Event{WorkflowID: "wf-1", Kind: "log", Message: "orphan"}); ok {
		t.Fatal("orphan event accepted")
	}

	sum, ok := st.Apply(Event{
		WorkflowID:   "wf-1",
		TS:           1000,
		Kind:         "started",
		Name:         "refactor-pipeline",
		Origin:       "telegram:-1001",
		Model:        "beta/wf-default",
		Script:       "return 1;",
		MaxSubagents: 16,
	})
	if !ok || sum.Status != "running" || sum.Name != "refactor-pipeline" || sum.Model != "beta/wf-default" {
		t.Fatalf("started summary = %+v, ok=%v", sum, ok)
	}

	st.Apply(Event{WorkflowID: "wf-1", TS: 1100, Kind: "phase_started", Phase: "plan", PhaseKey: "plan", PhaseIndex: 0})
	st.Apply(Event{WorkflowID: "wf-1", TS: 1200, Kind: "subagent_linked", Phase: "plan", PhaseKey: "plan", PhaseIndex: 0, RunID: "sa-1", Agent: "researcher", Label: "scan", SubagentStatus: "running"})
	st.Apply(Event{WorkflowID: "wf-1", TS: 1300, Kind: "subagent_linked", Phase: "plan", PhaseKey: "plan", PhaseIndex: 0, RunID: "sa-1", Agent: "researcher", SubagentStatus: "completed", ArtifactPath: "subagent-out/sa-1.md", SubagentCount: 1, Turns: 3, ToolCalls: 2, TotalTokens: 900})
	st.Apply(Event{WorkflowID: "wf-1", TS: 1400, Kind: "phase_completed", Phase: "plan", PhaseKey: "plan", PhaseIndex: 0, PhaseOutput: `{"items":["a"]}`})
	sum, ok = st.Apply(Event{WorkflowID: "wf-1", TS: 1500, Kind: "completed", Result: `{"ok":true}`, ArtifactPath: "workflow-out/wf-1.md", SubagentCount: 1, Turns: 3, ToolCalls: 2, TotalTokens: 900})
	if !ok || sum.Status != "completed" || sum.CompletedPhases != 1 || sum.PhaseCount != 1 || sum.Resumable {
		t.Fatalf("completed summary = %+v, ok=%v", sum, ok)
	}

	run, found := st.Get("wf-1")
	if !found || len(run.Phases) != 1 || len(run.Phases[0].Subagents) != 1 {
		t.Fatalf("run detail = %+v, found=%v", run, found)
	}
	if run.Phases[0].Subagents[0].Status != "completed" || run.Phases[0].Subagents[0].ArtifactPath != "subagent-out/sa-1.md" {
		t.Fatalf("subagent ref = %+v", run.Phases[0].Subagents[0])
	}

	delta, reset, found := st.GetAfter("wf-1", 4)
	if !found || reset || len(delta.Events) != 2 || delta.Events[0].Seq != 5 {
		t.Fatalf("delta = %d events, reset=%v, found=%v", len(delta.Events), reset, found)
	}

	full, reset, found := st.GetAfter("wf-1", 99)
	if !found || !reset || len(full.Events) != 6 {
		t.Fatalf("reset fetch = %d events, reset=%v, found=%v", len(full.Events), reset, found)
	}
}

func TestStoreStatesResumedPhaseFailedSubagentArtifactAndLog(t *testing.T) {
	st := NewStore()

	// Start with workflow ArtifactPath set, then link a subagent with its own ArtifactPath ->
	// subagent_linked must NOT overwrite the workflow's ArtifactPath.
	st.Apply(Event{WorkflowID: "wf-s", TS: 100, Kind: "started", Name: "pipe", ArtifactPath: "workflow-out/wf-s.md"})
	st.Apply(Event{WorkflowID: "wf-s", TS: 110, Kind: "phase_started", Phase: "build", PhaseKey: "build", PhaseIndex: 0})
	st.Apply(Event{
		WorkflowID: "wf-s", TS: 120, Kind: "subagent_linked", Phase: "build", PhaseKey: "build",
		RunID: "sa-9", Agent: "coder", SubagentStatus: "completed", ArtifactPath: "subagent-out/sa-9.md",
	})
	st.Apply(Event{WorkflowID: "wf-s", TS: 130, Kind: "log", Level: "info", Message: "building..."})
	sum, ok := st.Apply(Event{
		WorkflowID: "wf-s", TS: 140, Kind: "phase_failed", Phase: "build", PhaseKey: "build",
		PhaseStatus: "timed_out", Error: "compile hung",
	})
	if !ok || sum.ArtifactPath != "workflow-out/wf-s.md" || sum.CurrentPhase != "" || sum.CompletedPhases != 0 {
		t.Fatalf("after phase_failed = %+v, ok=%v", sum, ok)
	}
	run, _ := st.Get("wf-s")
	if run.Phases[0].Status != "timed_out" || run.Phases[0].Error != "compile hung" || run.Phases[0].Subagents[0].ArtifactPath != "subagent-out/sa-9.md" {
		t.Fatalf("phase after phase_failed = %+v", run.Phases[0])
	}

	// Terminal states failed, timed_out, cancelled all set Resumable=true.
	for _, tc := range []struct {
		id   string
		kind string
	}{
		{"wf-fail", "failed"},
		{"wf-to", "timed_out"},
		{"wf-can", "cancelled"},
	} {
		st.Apply(Event{WorkflowID: tc.id, TS: 200, Kind: "started", Name: tc.id})
		term, ok := st.Apply(Event{WorkflowID: tc.id, TS: 250, Kind: tc.kind, Error: "err-" + tc.kind})
		if !ok || term.Status != tc.kind || !term.Resumable || term.EndedAt != 250 || term.Error != "err-"+tc.kind {
			t.Fatalf("%s terminal = %+v, ok=%v", tc.kind, term, ok)
		}
	}

	// Resuming a failed workflow resets phases/error/resumable and increments ResumeCount.
	resumed, ok := st.Apply(Event{WorkflowID: "wf-fail", TS: 300, Kind: "resumed"})
	if !ok || resumed.Status != "running" || resumed.Resumable || resumed.Error != "" || resumed.EndedAt != 0 || resumed.ResumeCount != 1 {
		t.Fatalf("resumed = %+v, ok=%v", resumed, ok)
	}
	runResumed, _ := st.Get("wf-fail")
	if len(runResumed.Phases) != 0 {
		t.Fatalf("phases not cleared on resume: %+v", runResumed.Phases)
	}

	// Deep copy isolation: mutating returned Run must not mutate Store state.
	cp, _ := st.Get("wf-s")
	cp.Phases[0].Status = "mutated"
	cp.Phases[0].Subagents[0].Status = "mutated"
	cp.Events[0].Message = "mutated"
	fresh, _ := st.Get("wf-s")
	if fresh.Phases[0].Status != "timed_out" || fresh.Phases[0].Subagents[0].Status != "completed" || fresh.Events[0].Message == "mutated" {
		t.Fatalf("store was mutated through returned copy: %+v", fresh)
	}
}

func TestStoreTruncationRingOverflowEvictionAndNilReceiver(t *testing.T) {
	st := NewStore()

	// Rune truncation on multi-byte UTF-8 strings.
	longName := strings.Repeat("龙", metaFieldMaxLen+50)
	longMsg := strings.Repeat("测", messageMaxLen+50)
	longOut := strings.Repeat("出", phaseOutputMaxLen+50)
	longRes := strings.Repeat("果", resultMaxLen+50)
	longErr := strings.Repeat("错", errorMaxLen+50)
	longPath := strings.Repeat("路", pathFieldMaxLen+50)

	st.Apply(Event{WorkflowID: "wf-trunc", TS: 100, Kind: "started", Name: longName, ArtifactPath: longPath})
	st.Apply(Event{WorkflowID: "wf-trunc", TS: 110, Kind: "log", Message: longMsg})
	st.Apply(Event{WorkflowID: "wf-trunc", TS: 120, Kind: "phase_completed", Phase: "p1", PhaseOutput: longOut})
	sum, _ := st.Apply(Event{WorkflowID: "wf-trunc", TS: 130, Kind: "completed", Result: longRes, Error: longErr})
	run, _ := st.Get("wf-trunc")
	if len([]rune(sum.Name)) != metaFieldMaxLen || !utf8.ValidString(sum.Name) {
		t.Fatalf("Name runes = %d", len([]rune(sum.Name)))
	}
	if len([]rune(sum.ArtifactPath)) != pathFieldMaxLen || len([]rune(sum.Result)) != resultMaxLen || len([]rune(sum.Error)) != errorMaxLen {
		t.Fatalf("truncated summary lengths = path:%d res:%d err:%d", len([]rune(sum.ArtifactPath)), len([]rune(sum.Result)), len([]rune(sum.Error)))
	}
	if len([]rune(run.Events[1].Message)) != messageMaxLen || len([]rune(run.Phases[0].Output)) != phaseOutputMaxLen {
		t.Fatalf("truncated event/phase lengths = msg:%d out:%d", len([]rune(run.Events[1].Message)), len([]rune(run.Phases[0].Output)))
	}

	// Ring overflow reset in GetAfter (> maxEvents = 500).
	st.Apply(Event{WorkflowID: "wf-ring", TS: 10, Kind: "started", Name: "ring"})
	for i := range maxEvents + 20 {
		st.Apply(Event{WorkflowID: "wf-ring", TS: int64(20 + i), Kind: "log", Message: fmt.Sprintf("m-%d", i)})
	}
	overflow, reset, ok := st.GetAfter("wf-ring", 5)
	if !ok || !reset || len(overflow.Events) != maxEvents || overflow.Events[0].Seq != 22 {
		t.Fatalf("ring overflow GetAfter(5) = len:%d reset:%v firstSeq:%d", len(overflow.Events), reset, overflow.Events[0].Seq)
	}

	// Eviction beyond maxRuns=50 evicts completed runs before running runs.
	stEvict := NewStore()
	stEvict.Apply(Event{WorkflowID: "wf-keep-running", TS: 1, Kind: "started"})
	for i := range maxRuns + 5 {
		id := fmt.Sprintf("wf-done-%03d", i)
		stEvict.Apply(Event{WorkflowID: id, TS: int64(10 + i), Kind: "started"})
		stEvict.Apply(Event{WorkflowID: id, TS: int64(20 + i), Kind: "completed"})
	}
	if _, ok := stEvict.Get("wf-keep-running"); !ok {
		t.Fatal("running workflow was evicted instead of terminal workflows")
	}
	if len(stEvict.List()) != maxRuns {
		t.Fatalf("list len after eviction = %d, want %d", len(stEvict.List()), maxRuns)
	}

	// Nil receiver safety.
	var nilStore *Store
	if _, ok := nilStore.Apply(Event{WorkflowID: "wf-nil", Kind: "started"}); ok {
		t.Fatal("nil Apply returned true")
	}
	if list := nilStore.List(); list == nil || len(list) != 0 {
		t.Fatalf("nil List = %#v", list)
	}
	if _, ok := nilStore.Get("wf-nil"); ok {
		t.Fatal("nil Get returned true")
	}
	if _, _, ok := nilStore.GetAfter("wf-nil", 0); ok {
		t.Fatal("nil GetAfter returned true")
	}
}

func TestStoreAskEventsAndCommandBroker(t *testing.T) {
	st := NewStore()
	allowFree := false
	st.Apply(Event{WorkflowID: "wf-ask", TS: 100, Kind: "started", Name: "approval"})
	st.Apply(Event{WorkflowID: "wf-ask", TS: 110, Kind: "phase_started", Phase: "deploy", PhaseKey: "deploy", PhaseIndex: 0})
	sum, ok := st.Apply(Event{
		WorkflowID:    "wf-ask",
		TS:            120,
		Kind:          "ask_created",
		Phase:         "deploy",
		PhaseKey:      "deploy",
		AskID:         "a11223344",
		AskKey:        "deploy:ask#1",
		Question:      "确认发布？",
		Options:       []AskOption{{ID: "yes", Label: "确认"}, {ID: "no", Label: "取消"}},
		Context:       "release v1.2",
		AllowFreeText: &allowFree,
		AskedAt:       120,
		ExpiresAt:     60120,
	})
	if !ok || sum.Status != "waiting" || sum.PendingAsk == nil || sum.PendingAsk.AskID != "a11223344" || sum.PendingAsk.AllowFreeText {
		t.Fatalf("ask_created summary = %+v, ok=%v", sum, ok)
	}

	// Waiting workflows must not be evicted before terminal workflows.
	for i := range maxRuns + 5 {
		id := fmt.Sprintf("wf-term-%03d", i)
		st.Apply(Event{WorkflowID: id, TS: int64(200 + i), Kind: "started"})
		st.Apply(Event{WorkflowID: id, TS: int64(300 + i), Kind: "completed"})
	}
	if _, found := st.Get("wf-ask"); !found {
		t.Fatal("waiting workflow was evicted instead of terminal workflows")
	}

	sum, ok = st.Apply(Event{
		WorkflowID:     "wf-ask",
		TS:             200,
		Kind:           "ask_resolved",
		Phase:          "deploy",
		PhaseKey:       "deploy",
		AskID:          "a11223344",
		AskKey:         "deploy:ask#1",
		Question:       "确认发布？",
		AskStatus:      "answered",
		Answer:         "确认",
		SelectedOption: &AskSelectedOption{ID: "yes", Label: "确认"},
		AnsweredBy:     "web-ui:Mac",
		AnswerSource:   "web_ui",
	})
	if !ok || sum.Status != "running" || sum.PendingAsk != nil {
		t.Fatalf("ask_resolved summary = %+v, ok=%v", sum, ok)
	}
	run, found := st.Get("wf-ask")
	if !found || len(run.Asks) != 1 || run.Asks[0].Answer != "确认" || run.Asks[0].AnsweredBy != "web-ui:Mac" {
		t.Fatalf("resolved asks = %+v", run.Asks)
	}

	// CommandBroker: disconnected returns ErrAgentDisconnected.
	if _, err := st.DispatchCommand(context.Background(), Command{Action: "reply", WorkflowID: "wf-ask"}); !errors.Is(err, ErrAgentDisconnected) {
		t.Fatalf("disconnected dispatch err = %v, want ErrAgentDisconnected", err)
	}

	// CommandBroker: subscribed agent receives command and completes synchronously.
	sub := st.SubscribeCommands()
	defer st.UnsubscribeCommands(sub)
	doneCh := make(chan CommandResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := st.DispatchCommand(context.Background(), Command{
			Action:     "reply",
			WorkflowID: "wf-ask",
			AskID:      "a11223344",
			Option:     "yes",
			AnsweredBy: "web-ui:Mac",
		})
		if err != nil {
			errCh <- err
			return
		}
		doneCh <- res
	}()

	cmd, ok := sub.Next(context.Background())
	if !ok || cmd.CommandID == "" || cmd.Action != "reply" || cmd.Option != "yes" {
		t.Fatalf("received cmd = %+v, ok=%v", cmd, ok)
	}
	if !st.CompleteCommand(cmd.CommandID, CommandResult{OK: true, Data: json.RawMessage(`{"workflowId":"wf-ask"}`)}) {
		t.Fatal("CompleteCommand returned false")
	}
	select {
	case err := <-errCh:
		t.Fatalf("dispatch err: %v", err)
	case res := <-doneCh:
		if !res.OK || string(res.Data) != `{"workflowId":"wf-ask"}` {
			t.Fatalf("dispatch result = %+v", res)
		}
	}
}
