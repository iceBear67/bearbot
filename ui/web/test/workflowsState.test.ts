import { describe, expect, it } from "vitest";
import type { WorkflowRun, WorkflowSummary } from "../src/api/types";
import { applyWorkflowEvent, sortWorkflows } from "../src/pages/WorkflowsPage";

function baseWorkflow(): WorkflowRun {
  return {
    id: "wf-1",
    name: "audit",
    origin: "main",
    status: "running",
    startedAt: 1000,
    lastEventAt: 1000,
    phaseCount: 0,
    completedPhases: 0,
    subagentCount: 0,
    turns: 0,
    toolCalls: 0,
    totalTokens: 0,
    eventCount: 0,
    phases: [],
    events: [],
  };
}

describe("WorkflowsPage state reducers", () => {
  it("sorts waiting workflows first, then running, then finished, ordered newest first", () => {
    const items: WorkflowSummary[] = [
      { ...baseWorkflow(), id: "done-new", status: "completed", startedAt: 500 },
      { ...baseWorkflow(), id: "run-old", status: "running", startedAt: 100 },
      { ...baseWorkflow(), id: "wait-old", status: "waiting", startedAt: 50 },
      { ...baseWorkflow(), id: "done-old", status: "failed", startedAt: 200 },
      { ...baseWorkflow(), id: "run-new", status: "running", startedAt: 400 },
      { ...baseWorkflow(), id: "wait-new", status: "waiting", startedAt: 300 },
    ];
    expect(sortWorkflows(items).map((w) => w.id)).toEqual([
      "wait-new",
      "wait-old",
      "run-new",
      "run-old",
      "done-new",
      "done-old",
    ]);
  });

  it("handles ask_created and ask_resolved transitions while keeping phases intact", () => {
    let wf = applyWorkflowEvent(baseWorkflow(), {
      workflowId: "wf-1",
      ts: 1000,
      seq: 1,
      kind: "phase_started",
      phaseKey: "deploy",
      phase: "deploy",
      phaseIndex: 0,
    });
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1100,
      seq: 2,
      kind: "ask_created",
      phaseKey: "deploy",
      phase: "deploy",
      askId: "a12345678",
      question: "确认部署？",
      options: [{ id: "yes", label: "确认" }, { id: "no", label: "取消" }],
      context: "影响生产环境",
      allowFreeText: false,
      askedAt: 1100,
      expiresAt: 61100,
    });
    expect(wf.status).toBe("waiting");
    expect(wf.phases).toHaveLength(1);
    expect(wf.phases[0].status).toBe("running");
    expect(wf.pendingAsk).toMatchObject({
      askId: "a12345678",
      question: "确认部署？",
      allowFreeText: false,
    });

    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1500,
      seq: 3,
      kind: "ask_resolved",
      phaseKey: "deploy",
      phase: "deploy",
      askId: "a12345678",
      question: "确认部署？",
      askStatus: "answered",
      answer: "确认",
      selectedOption: { id: "yes", label: "确认" },
      answeredBy: "web-ui:Mac",
      answerSource: "web_ui",
    });
    expect(wf.status).toBe("running");
    expect(wf.pendingAsk).toBeUndefined();
    expect(wf.asks).toHaveLength(1);
    expect(wf.asks?.[0]).toMatchObject({
      askId: "a12345678",
      status: "answered",
      answer: "确认",
      answeredBy: "web-ui:Mac",
      source: "web_ui",
    });
  });

  it("handles phase upsert, subagent linking, phase failures, resume phase reset, and terminal statuses", () => {
    let wf = applyWorkflowEvent(baseWorkflow(), {
      workflowId: "wf-1",
      ts: 1000,
      seq: 1,
      kind: "started",
      name: "code-review",
      model: "claude-sonnet",
      script: "wf.phase('scan', ...)",
      maxSubagents: 4,
      artifactPath: "/workspace/workflow-out/wf-1.md",
    });
    expect(wf.status).toBe("running");
    expect(wf.name).toBe("code-review");
    expect(wf.script).toBe("wf.phase('scan', ...)");
    expect(wf.maxSubagents).toBe(4);
    expect(wf.artifactPath).toBe("/workspace/workflow-out/wf-1.md");

    // phase_started upserts phase 0 and sets currentPhase
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1100,
      seq: 2,
      kind: "phase_started",
      phaseKey: "scan",
      phase: "Scan",
      phaseIndex: 0,
    });
    expect(wf.currentPhase).toBe("Scan");
    expect(wf.phaseCount).toBe(1);
    expect(wf.completedPhases).toBe(0);

    // subagent_linked attaches subagent without overwriting workflow-level artifactPath
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1150,
      seq: 3,
      kind: "subagent_linked",
      phaseKey: "scan",
      phase: "Scan",
      runId: "sa-1",
      agent: "researcher",
      label: "part-a",
      subagentStatus: "running",
      artifactPath: "/workspace/subagents/sa-1.md",
      subagentCount: 1,
    });
    expect(wf.artifactPath).toBe("/workspace/workflow-out/wf-1.md");
    expect(wf.phases[0].subagents).toEqual([
      {
        runId: "sa-1",
        agent: "researcher",
        label: "part-a",
        status: "running",
        artifactPath: "/workspace/subagents/sa-1.md",
        error: undefined,
        updatedAt: 1150,
      },
    ]);

    // Updating existing linked subagent preserves agent/label when omitted
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1200,
      seq: 4,
      kind: "subagent_linked",
      phaseKey: "scan",
      runId: "sa-1",
      subagentStatus: "completed",
    });
    expect(wf.phases[0].subagents[0]).toMatchObject({
      runId: "sa-1",
      agent: "researcher",
      label: "part-a",
      status: "completed",
      updatedAt: 1200,
    });

    // phase_completed records output, increments completedPhases, clears currentPhase
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1300,
      seq: 5,
      kind: "phase_completed",
      phaseKey: "scan",
      phase: "Scan",
      phaseOutput: '{"issues":2}',
    });
    expect(wf.currentPhase).toBeUndefined();
    expect(wf.completedPhases).toBe(1);
    expect(wf.phases[0]).toMatchObject({ status: "completed", endedAt: 1300, output: '{"issues":2}' });

    // phase_failed records custom phaseStatus and error
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1400,
      seq: 6,
      kind: "phase_started",
      phaseKey: "fix",
      phase: "Fix",
      phaseIndex: 1,
    });
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1500,
      seq: 7,
      kind: "phase_failed",
      phaseKey: "fix",
      phase: "Fix",
      phaseStatus: "timed_out",
      error: "phase timeout",
    });
    expect(wf.phases[1]).toMatchObject({ status: "timed_out", endedAt: 1500, error: "phase timeout" });
    expect(wf.currentPhase).toBeUndefined();

    // Terminal failure defaults resumable to true
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 1600,
      seq: 8,
      kind: "failed",
      error: "workflow aborted on fix",
      turns: 4,
      toolCalls: 9,
      totalTokens: 3200,
    });
    expect(wf).toMatchObject({
      status: "failed",
      endedAt: 1600,
      error: "workflow aborted on fix",
      resumable: true,
      turns: 4,
      toolCalls: 9,
      totalTokens: 3200,
    });

    // Resumed resets phases and clears terminal fields
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 2000,
      seq: 9,
      kind: "resumed",
      resumeCount: 1,
    });
    expect(wf.status).toBe("running");
    expect(wf.phases).toEqual([]);
    expect(wf.phaseCount).toBe(0);
    expect(wf.completedPhases).toBe(0);
    expect(wf.endedAt).toBeUndefined();
    expect(wf.error).toBeUndefined();
    expect(wf.result).toBeUndefined();
    expect(wf.resumable).toBe(false);
    expect(wf.resumeCount).toBe(1);

    // Terminal completed defaults resumable to false and stores result
    wf = applyWorkflowEvent(wf, {
      workflowId: "wf-1",
      ts: 2500,
      seq: 10,
      kind: "completed",
      result: "all checks passed",
    });
    expect(wf).toMatchObject({
      status: "completed",
      endedAt: 2500,
      result: "all checks passed",
      resumable: false,
    });

    // Terminal cancelled and timed_out default resumable to true
    const cancelled = applyWorkflowEvent(baseWorkflow(), { workflowId: "wf-1", ts: 3000, seq: 1, kind: "cancelled" });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.resumable).toBe(true);

    const timedOut = applyWorkflowEvent(baseWorkflow(), {
      workflowId: "wf-1",
      ts: 3100,
      seq: 1,
      kind: "timed_out",
      resumable: false,
    });
    expect(timedOut.status).toBe("timed_out");
    expect(timedOut.resumable).toBe(false);
  });

  it("deduplicates matching seq and sorts out-of-order events", () => {
    let wf = applyWorkflowEvent(baseWorkflow(), { workflowId: "wf-1", ts: 200, seq: 2, kind: "log", message: "second" });
    wf = applyWorkflowEvent(wf, { workflowId: "wf-1", ts: 100, seq: 1, kind: "log", message: "first" });
    wf = applyWorkflowEvent(wf, { workflowId: "wf-1", ts: 250, seq: 2, kind: "log", message: "second-updated" });
    expect(wf.events.map((e) => [e.seq, e.message])).toEqual([
      [1, "first"],
      [2, "second-updated"],
    ]);
  });
});
