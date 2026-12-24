package subagent

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestStoreTracksLifecycleAndMergesStreaming(t *testing.T) {
	s := NewStore()
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "started", Agent: "worker", Task: "do", Origin: "telegram:1", TS: 100}); !ok || ev.Seq != 1 {
		t.Fatalf("started event = %+v ok=%v", ev, ok)
	}
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "text", Text: "hel", TS: 110}); !ok || ev.Seq != 2 {
		t.Fatalf("text event = %+v ok=%v", ev, ok)
	}
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "text", Text: "hello", TS: 120}); !ok || ev.Seq != 2 || ev.Text != "hello" {
		t.Fatalf("second text event = %+v ok=%v", ev, ok)
	}
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "tool_start", ToolName: "read", ArgsSummary: `{"path":"x"}`, TS: 130}); !ok || ev.Seq != 3 {
		t.Fatalf("tool event = %+v ok=%v", ev, ok)
	}
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "tool_end", ToolName: "read", ResultPreview: "ok", TS: 140}); !ok || ev.Seq != 4 {
		t.Fatalf("tool end = %+v ok=%v", ev, ok)
	}
	if _, ev, ok := s.Apply(Event{RunID: "sa-1", Kind: "completed", Summary: "done", Turns: 2, ToolCalls: 1, TotalTokens: 99, TS: 150}); !ok || ev.Seq != 5 {
		t.Fatalf("completed event = %+v ok=%v", ev, ok)
	}
	list := s.List()
	if len(list) != 1 || list[0].Status != "completed" {
		t.Fatalf("unexpected list %+v", list)
	}
	run, ok := s.Get("sa-1")
	if !ok {
		t.Fatal("missing run")
	}
	if run.Result != "done" || run.Turns != 2 || run.ToolCalls != 1 || run.TotalTokens != 99 || run.EndedAt != 150 {
		t.Fatalf("unexpected summary %+v", run.Summary)
	}
	// text 相邻事件应合并成一个事件条目，事件流包含 started、text、tool_start、tool_end、completed。
	if len(run.Events) != 5 {
		t.Fatalf("events = %d, want 5: %+v", len(run.Events), run.Events)
	}
	if run.Events[1].Text != "hello" {
		t.Fatalf("merged text = %q", run.Events[1].Text)
	}
	if len(run.Events) >= 2 && run.Events[1].Seq != 2 {
		t.Fatalf("merged seq = %d, want 2", run.Events[1].Seq)
	}
}

func TestStoreRejectsUnknownRunAndInvalidID(t *testing.T) {
	s := NewStore()
	if _, _, ok := s.Apply(Event{RunID: "sa-x", Kind: "completed"}); ok {
		t.Fatal("accepted event for unknown run")
	}
	if _, _, ok := s.Apply(Event{RunID: "../bad", Kind: "started"}); ok {
		t.Fatal("accepted invalid run id")
	}
	if _, _, ok := s.Apply(Event{RunID: "sa-2", Kind: "started"}); !ok {
		t.Fatal("valid started rejected")
	}
	if _, _, ok := s.Apply(Event{RunID: "sa-2", Kind: "unknown"}); ok {
		t.Fatal("accepted invalid kind")
	}
	if _, ok := s.Get("missing"); ok {
		t.Fatal("found missing run")
	}
}

func TestStoreEvictsOldTerminalRuns(t *testing.T) {
	s := NewStore()
	for i := 0; i < maxRuns+2; i++ {
		id := "sa-" + string(rune('a'+i%26)) + "-" + string(rune('0'+i/26))
		if !ValidID(id) {
			t.Fatalf("generated invalid id %q", id)
		}
		s.Apply(Event{RunID: id, Kind: "started", TS: int64(100 + i)})
		s.Apply(Event{RunID: id, Kind: "completed", TS: int64(200 + i)})
	}
	if got := len(s.List()); got != maxRuns {
		t.Fatalf("list len = %d, want %d", got, maxRuns)
	}
}

func TestStoreTracksTimeoutStopAndResume(t *testing.T) {
	s := NewStore()
	s.Apply(Event{RunID: "sa-r1", Kind: "started", Agent: "worker", Task: "长任务", Origin: "telegram:1", TS: 100, SessionFile: "/agent/subagent-sessions/x_subagent-sa-r1.jsonl", TimeoutMs: 18000000})
	s.Apply(Event{RunID: "sa-r1", Kind: "tool_start", ToolName: "read", TS: 110, Turns: 1, ToolCalls: 1, TotalTokens: 10})
	summary, _, ok := s.Apply(Event{RunID: "sa-r1", Kind: "timed_out", Error: "超时", TS: 200, Turns: 2, ToolCalls: 1, TotalTokens: 20})
	if !ok || summary.Status != "timed_out" || !summary.Resumable {
		t.Fatalf("timed_out summary = %+v ok=%v", summary, ok)
	}
	if summary.ArtifactPath != "" || summary.SessionFile == "" {
		t.Fatalf("paths in summary = %+v", summary)
	}
	summary, _, ok = s.Apply(Event{RunID: "sa-r1", Kind: "resumed", Agent: "worker", Task: "长任务", Origin: "telegram:1", ResumeCount: 1, TS: 300, Turns: 2, ToolCalls: 1, TotalTokens: 20})
	if !ok || summary.Status != "running" || summary.Resumable || summary.EndedAt != 0 || summary.ResumeCount != 1 || summary.Error != "" {
		t.Fatalf("resumed summary = %+v ok=%v", summary, ok)
	}
	summary, _, ok = s.Apply(Event{RunID: "sa-r1", Kind: "stopped", Error: "已手动停止", TS: 400, Turns: 3, ToolCalls: 2, TotalTokens: 30})
	if !ok || summary.Status != "stopped" || !summary.Resumable || summary.Turns != 3 || summary.ToolCalls != 2 || summary.TotalTokens != 30 {
		t.Fatalf("stopped summary = %+v ok=%v", summary, ok)
	}
	// 已完成的运行同样标记为可恢复，并支持继续恢复后再完成。
	summary, _, ok = s.Apply(Event{RunID: "sa-r1", Kind: "completed", Summary: "阶段一完成", TS: 450, Turns: 4, ToolCalls: 2, TotalTokens: 40})
	if !ok || summary.Status != "completed" || !summary.Resumable || summary.Result != "阶段一完成" {
		t.Fatalf("completed summary = %+v ok=%v", summary, ok)
	}
	summary, _, ok = s.Apply(Event{RunID: "sa-r1", Kind: "resumed", Agent: "worker", Task: "长任务", Origin: "telegram:1", ResumeCount: 2, TS: 460, Turns: 4, ToolCalls: 2, TotalTokens: 40})
	if !ok || summary.Status != "running" || summary.Resumable || summary.Result != "" || summary.EndedAt != 0 || summary.ResumeCount != 2 {
		t.Fatalf("resumed from completed summary = %+v ok=%v", summary, ok)
	}
	summary, _, ok = s.Apply(Event{RunID: "sa-r1", Kind: "completed", Summary: "阶段二完成", TS: 480, Turns: 5, ToolCalls: 3, TotalTokens: 55})
	if !ok || summary.Status != "completed" || !summary.Resumable || summary.Result != "阶段二完成" || summary.ResumeCount != 2 {
		t.Fatalf("second completed summary = %+v ok=%v", summary, ok)
	}
	// 恢复事件也能在 daemon 重启后为新仓库创建运行记录。
	fresh := NewStore()
	summary, _, ok = fresh.Apply(Event{RunID: "sa-r2", Kind: "resumed", Agent: "worker", Task: "继续", Origin: "telegram:1", ResumeCount: 1, TS: 500})
	if !ok || summary.Status != "running" || summary.ID != "sa-r2" || summary.ResumeCount != 1 {
		t.Fatalf("fresh resumed summary = %+v ok=%v", summary, ok)
	}
}

func TestStoreAcceptsStaleStoppedForUnknownRun(t *testing.T) {
	s := NewStore()
	summary, applied, ok := s.Apply(Event{RunID: "sa-stale", Kind: "stopped", Agent: "worker", Task: "长任务", Origin: "telegram:1", Error: "会话重启中断", Resumable: true, TS: 200})
	if !ok || summary.Status != "stopped" || summary.Agent != "worker" || summary.Task != "长任务" || !summary.Resumable || summary.EndedAt != 200 || applied.Seq != 1 {
		t.Fatalf("stale stopped summary = %+v applied=%+v ok=%v", summary, applied, ok)
	}
	run, ok := s.Get("sa-stale")
	if !ok || len(run.Events) != 1 || run.Events[0].Seq != 1 {
		t.Fatalf("stale stopped run = %+v ok=%v", run, ok)
	}
}

func TestStoreSeqStaysMonotonicAfterRingOverflow(t *testing.T) {
	s := NewStore()
	if _, _, ok := s.Apply(Event{RunID: "sa-ring", Kind: "started", Agent: "worker", Task: "长任务", Origin: "telegram:1", TS: 100}); !ok {
		t.Fatal("started event rejected")
	}
	// 注入超过 500 条事件，验证环形缓冲截断后 seq 仍由独立计数器递增，不会停在 maxEvents+1。
	for i := 0; i < 505; i++ {
		if _, _, ok := s.Apply(Event{RunID: "sa-ring", Kind: "tool_start", ToolName: "read", ToolCallID: "tc", ArgsSummary: "x", TS: int64(101 + i)}); !ok {
			t.Fatalf("event %d rejected", i)
		}
	}
	run, ok := s.Get("sa-ring")
	if !ok {
		t.Fatal("missing run")
	}
	if len(run.Events) != maxEvents {
		t.Fatalf("events = %d, want %d", len(run.Events), maxEvents)
	}
	seen := make(map[int64]bool, len(run.Events))
	for i, ev := range run.Events {
		if ev.Seq <= 0 {
			t.Fatalf("event %d has invalid seq %d", i, ev.Seq)
		}
		if seen[ev.Seq] {
			t.Fatalf("duplicate seq %d at event %d", ev.Seq, i)
		}
		seen[ev.Seq] = true
		if i > 0 && ev.Seq <= run.Events[i-1].Seq {
			t.Fatalf("seq not increasing at event %d: %d <= %d", i, ev.Seq, run.Events[i-1].Seq)
		}
	}
	if first, last := run.Events[0].Seq, run.Events[len(run.Events)-1].Seq; first != 7 || last != 506 {
		t.Fatalf("retained seq range = %d..%d, want 7..506", first, last)
	}
	// 截断后继续上报与恢复仍沿用同一计数器继续递增。
	summary, applied, ok := s.Apply(Event{RunID: "sa-ring", Kind: "resumed", Agent: "worker", Task: "长任务", Origin: "telegram:1", ResumeCount: 1, TS: 1000})
	if !ok || summary.Status != "running" || applied.Seq != 507 {
		t.Fatalf("resumed summary = %+v applied=%+v ok=%v", summary, applied, ok)
	}
	run, _ = s.Get("sa-ring")
	if len(run.Events) != maxEvents {
		t.Fatalf("events after resumed = %d, want %d", len(run.Events), maxEvents)
	}
	if got := run.Events[len(run.Events)-1].Seq; got != 507 {
		t.Fatalf("resumed event seq = %d, want 507", got)
	}
}

func TestStoreTruncatesLongTextFields(t *testing.T) {
	s := NewStore()
	long := func(n int) string { return strings.Repeat("长", n) }
	s.Apply(Event{
		RunID: "sa-long", Kind: "started", Agent: long(500), Task: long(taskMaxLen + 10),
		Origin: long(500), Provider: long(500), Model: long(500), ThinkingLevel: long(500),
		SessionFile: "/tmp/" + long(pathFieldMaxLen+10), ArtifactPath: long(pathFieldMaxLen + 10), TS: 100,
	})
	s.Apply(Event{RunID: "sa-long", Kind: "thinking", Text: long(textMaxLen + 10), TS: 110})
	s.Apply(Event{
		RunID: "sa-long", Kind: "tool_start", ToolName: long(500), ToolCallID: long(500),
		ArgsSummary: long(argsSummaryMaxLen + 10), TS: 120,
	})
	s.Apply(Event{
		RunID: "sa-long", Kind: "tool_end", ToolName: long(500), ToolCallID: long(500),
		ResultPreview: long(resultPreviewMaxLen + 10), TS: 130,
	})
	summary, applied, ok := s.Apply(Event{
		RunID: "sa-long", Kind: "completed", Summary: long(summaryMaxLen + 10), Error: long(errorMaxLen + 10), TS: 140,
	})
	if !ok || applied.Seq != 5 {
		t.Fatalf("completed event = %+v ok=%v", applied, ok)
	}
	run, ok := s.Get("sa-long")
	if !ok {
		t.Fatal("missing run")
	}
	checkRunes := func(name, value string, maxLen int) {
		t.Helper()
		if !utf8.ValidString(value) {
			t.Fatalf("%s is not valid UTF-8", name)
		}
		if got := utf8.RuneCountInString(value); got > maxLen {
			t.Fatalf("%s runes = %d, want <= %d", name, got, maxLen)
		}
	}
	checkRunes("summary.task", summary.Task, taskMaxLen)
	checkRunes("summary.agent", summary.Agent, metaFieldMaxLen)
	checkRunes("summary.origin", summary.Origin, metaFieldMaxLen)
	checkRunes("summary.provider", summary.Provider, metaFieldMaxLen)
	checkRunes("summary.model", summary.Model, metaFieldMaxLen)
	checkRunes("summary.thinkingLevel", summary.ThinkingLevel, metaFieldMaxLen)
	checkRunes("summary.sessionFile", summary.SessionFile, pathFieldMaxLen)
	checkRunes("summary.artifactPath", summary.ArtifactPath, pathFieldMaxLen)
	checkRunes("summary.result", summary.Result, summaryMaxLen)
	checkRunes("summary.error", summary.Error, errorMaxLen)
	run, _ = s.Get("sa-long")
	if len(run.Events) != 5 {
		t.Fatalf("events = %d, want 5", len(run.Events))
	}
	checkRunes("event.task", run.Events[0].Task, taskMaxLen)
	checkRunes("event.thinking.text", run.Events[1].Text, textMaxLen)
	checkRunes("event.tool_start.toolName", run.Events[2].ToolName, metaFieldMaxLen)
	checkRunes("event.tool_start.toolCallId", run.Events[2].ToolCallID, metaFieldMaxLen)
	checkRunes("event.tool_start.argsSummary", run.Events[2].ArgsSummary, argsSummaryMaxLen)
	checkRunes("event.tool_end.resultPreview", run.Events[3].ResultPreview, resultPreviewMaxLen)
	checkRunes("event.completed.summary", run.Events[4].Summary, summaryMaxLen)
	checkRunes("event.completed.error", run.Events[4].Error, errorMaxLen)
	if got := utf8.RuneCountInString(run.Events[0].Task); got != taskMaxLen {
		t.Fatalf("task was not truncated to limit: %d", got)
	}
	if got := utf8.RuneCountInString(run.Events[1].Text); got != textMaxLen {
		t.Fatalf("text was not truncated to limit: %d", got)
	}
}

func TestStoreGetAfterIncrementalAndReset(t *testing.T) {
	s := NewStore()
	s.Apply(Event{RunID: "sa-inc", Kind: "started", Agent: "worker", Task: "增量", Origin: "telegram:1", TS: 100})
	s.Apply(Event{RunID: "sa-inc", Kind: "text", Text: "阶段一", TS: 110})
	s.Apply(Event{RunID: "sa-inc", Kind: "tool_start", ToolName: "read", TS: 120})
	s.Apply(Event{RunID: "sa-inc", Kind: "tool_end", ToolName: "read", TS: 130})

	run, reset, ok := s.GetAfter("sa-inc", 2)
	if !ok || reset {
		t.Fatalf("GetAfter(2) reset=%v ok=%v, want false/true", reset, ok)
	}
	if len(run.Events) != 2 || run.Events[0].Seq != 3 || run.Events[1].Seq != 4 {
		t.Fatalf("GetAfter(2) events = %+v", run.Events)
	}

	run, reset, ok = s.GetAfter("sa-inc", 4)
	if !ok || reset || len(run.Events) != 0 {
		t.Fatalf("GetAfter(4) reset=%v ok=%v events=%+v", reset, ok, run.Events)
	}

	// afterSeq 超过服务端 nextSeq（如进程重启后序号重新计数）时触发 reset。
	run, reset, ok = s.GetAfter("sa-inc", 50)
	if !ok || !reset || len(run.Events) != 4 {
		t.Fatalf("GetAfter(50) reset=%v ok=%v len=%d", reset, ok, len(run.Events))
	}

	// 环形缓冲发生淘汰导致序号出现断层时触发 reset。
	for i := 0; i < maxEvents+10; i++ {
		s.Apply(Event{RunID: "sa-inc", Kind: "tool_start", ToolName: "read", TS: int64(200 + i)})
	}
	run, reset, ok = s.GetAfter("sa-inc", 2)
	if !ok || !reset || len(run.Events) != maxEvents {
		t.Fatalf("GetAfter(2) after overflow reset=%v ok=%v len=%d", reset, ok, len(run.Events))
	}
}
