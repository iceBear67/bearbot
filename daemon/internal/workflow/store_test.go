package workflow

import "testing"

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
