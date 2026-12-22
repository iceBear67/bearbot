package subagent

import "testing"

func TestStoreTracksLifecycleAndMergesStreaming(t *testing.T) {
	s := NewStore()
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "started", Agent: "worker", Task: "do", Origin: "telegram:1", TS: 100}); !ok {
		t.Fatal("started event rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "text", Text: "hel", TS: 110}); !ok {
		t.Fatal("text event rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "text", Text: "hello", TS: 120}); !ok {
		t.Fatal("second text event rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "tool_start", ToolName: "read", ArgsSummary: `{"path":"x"}`, TS: 130}); !ok {
		t.Fatal("tool event rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "tool_end", ToolName: "read", ResultPreview: "ok", TS: 140}); !ok {
		t.Fatal("tool end rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-1", Kind: "completed", Summary: "done", Turns: 2, ToolCalls: 1, TotalTokens: 99, TS: 150}); !ok {
		t.Fatal("completed event rejected")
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
	if _, ok := s.Apply(Event{RunID: "sa-x", Kind: "completed"}); ok {
		t.Fatal("accepted event for unknown run")
	}
	if _, ok := s.Apply(Event{RunID: "../bad", Kind: "started"}); ok {
		t.Fatal("accepted invalid run id")
	}
	if _, ok := s.Apply(Event{RunID: "sa-2", Kind: "started"}); !ok {
		t.Fatal("valid started rejected")
	}
	if _, ok := s.Apply(Event{RunID: "sa-2", Kind: "unknown"}); ok {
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
	summary, ok := s.Apply(Event{RunID: "sa-r1", Kind: "timed_out", Error: "超时", TS: 200, Turns: 2, ToolCalls: 1, TotalTokens: 20})
	if !ok || summary.Status != "timed_out" || !summary.Resumable {
		t.Fatalf("timed_out summary = %+v ok=%v", summary, ok)
	}
	if summary.ArtifactPath != "" || summary.SessionFile == "" {
		t.Fatalf("paths in summary = %+v", summary)
	}
	summary, ok = s.Apply(Event{RunID: "sa-r1", Kind: "resumed", Agent: "worker", Task: "长任务", Origin: "telegram:1", ResumeCount: 1, TS: 300, Turns: 2, ToolCalls: 1, TotalTokens: 20})
	if !ok || summary.Status != "running" || summary.Resumable || summary.EndedAt != 0 || summary.ResumeCount != 1 || summary.Error != "" {
		t.Fatalf("resumed summary = %+v ok=%v", summary, ok)
	}
	summary, ok = s.Apply(Event{RunID: "sa-r1", Kind: "stopped", Error: "已手动停止", TS: 400, Turns: 3, ToolCalls: 2, TotalTokens: 30})
	if !ok || summary.Status != "stopped" || !summary.Resumable || summary.Turns != 3 || summary.ToolCalls != 2 || summary.TotalTokens != 30 {
		t.Fatalf("stopped summary = %+v ok=%v", summary, ok)
	}
	// 恢复事件也能在 daemon 重启后为新仓库创建运行记录。
	fresh := NewStore()
	summary, ok = fresh.Apply(Event{RunID: "sa-r2", Kind: "resumed", Agent: "worker", Task: "继续", Origin: "telegram:1", ResumeCount: 1, TS: 500})
	if !ok || summary.Status != "running" || summary.ID != "sa-r2" || summary.ResumeCount != 1 {
		t.Fatalf("fresh resumed summary = %+v ok=%v", summary, ok)
	}
}

func TestStoreAcceptsStaleStoppedForUnknownRun(t *testing.T) {
	s := NewStore()
	summary, ok := s.Apply(Event{RunID: "sa-stale", Kind: "stopped", Agent: "worker", Task: "长任务", Origin: "telegram:1", Error: "会话重启中断", Resumable: true, TS: 200})
	if !ok || summary.Status != "stopped" || summary.Agent != "worker" || summary.Task != "长任务" || !summary.Resumable || summary.EndedAt != 200 {
		t.Fatalf("stale stopped summary = %+v ok=%v", summary, ok)
	}
	run, ok := s.Get("sa-stale")
	if !ok || len(run.Events) != 1 || run.Events[0].Seq != 1 {
		t.Fatalf("stale stopped run = %+v ok=%v", run, ok)
	}
}
