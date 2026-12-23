package api

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/subagent"
	"bearbot/daemon/internal/ui"
	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

func newAgentEventTestServer(t *testing.T, st wire.AgentState) (*Server, *agent.Supervisor) {
	t.Helper()
	log := slog.New(slog.DiscardHandler)
	sup := agent.New(agent.Options{Logger: log, State: state.New()})
	if st != "" {
		sup.SetStateForTest(st, "")
	}
	s := &Server{
		Sup:       sup,
		Subagents: subagent.NewStore(),
		Workflows: workflow.NewStore(),
		UIHub:     ui.NewHub(),
		Log:       log,
	}
	t.Cleanup(func() { _ = sup.Close() })
	return s, sup
}

func postAgentEvent(h http.Handler, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/v1/subagents/event", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func nextUIEvent(t *testing.T, sub *ui.Subscriber) ui.Event {
	t.Helper()
	select {
	case ev := <-sub.Events():
		return ev
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for UI event")
		return ui.Event{}
	}
}

func TestAgentSubagentEventEndpointValidatesAndBroadcasts(t *testing.T) {
	s, _ := newAgentEventTestServer(t, wire.Running)
	h := s.AgentHandler()
	sub := s.UIHub.Subscribe()
	defer s.UIHub.Unsubscribe(sub)

	// gateJSON 严格解码：非法 JSON 与未知字段都返回 400。
	for _, body := range []string{`{"runId":`, `{"runId":"sa-1","kind":"started","extra":true}`} {
		rec := postAgentEvent(h, body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "请求不是有效的 JSON") {
			t.Fatalf("decode %q: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}

	// runId 校验。
	rec := postAgentEvent(h, `{"runId":"../bad","kind":"started"}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "runId 不合法") {
		t.Fatalf("invalid runId: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// kind 校验与 Apply 拒绝路径（未知 kind、未知运行的 completed）。
	for _, body := range []string{
		`{"runId":"sa-1","kind":"unknown"}`,
		`{"runId":"sa-1","kind":"completed"}`,
	} {
		rec = postAgentEvent(h, body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "无法应用子代理事件") {
			t.Fatalf("apply reject %s: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	if _, ok := s.Subagents.Get("sa-1"); ok {
		t.Fatal("rejected events must not create a run")
	}

	// 合法事件写入 Store 并广播到 subagents 与 subagent:<id> 两个主题。
	rec = postAgentEvent(h, `{"runId":"sa-1","ts":100,"kind":"started","agent":"worker","task":"检查","origin":"telegram:1"}`)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("started: status=%d body=%s", rec.Code, rec.Body.String())
	}
	run, ok := s.Subagents.Get("sa-1")
	if !ok || len(run.Events) != 1 || run.Events[0].Seq != 1 || run.Status != "running" {
		t.Fatalf("stored run after started = %+v ok=%v", run, ok)
	}

	listEv := nextUIEvent(t, sub)
	if listEv.Topic != "subagents" {
		t.Fatalf("first topic = %q, want subagents", listEv.Topic)
	}
	var listPayload struct {
		Kind string           `json:"kind"`
		Run  subagent.Summary `json:"run"`
	}
	if err := json.Unmarshal(listEv.Data, &listPayload); err != nil {
		t.Fatal(err)
	}
	if listPayload.Kind != "update" || listPayload.Run.ID != "sa-1" || listPayload.Run.Status != "running" || listPayload.Run.Task != "检查" {
		t.Fatalf("list payload = %+v", listPayload)
	}

	detailEv := nextUIEvent(t, sub)
	if detailEv.Topic != "subagent:sa-1" {
		t.Fatalf("second topic = %q, want subagent:sa-1", detailEv.Topic)
	}
	var detailPayload struct {
		Kind  string         `json:"kind"`
		Event subagent.Event `json:"event"`
	}
	if err := json.Unmarshal(detailEv.Data, &detailPayload); err != nil {
		t.Fatal(err)
	}
	if detailPayload.Kind != "event" || detailPayload.Event.RunID != "sa-1" || detailPayload.Event.Kind != "started" || detailPayload.Event.Seq != 1 {
		t.Fatalf("detail payload = %+v", detailPayload)
	}

	// 后续事件带递增 seq 广播，确保 WS 端可直接按 seq 去重/排序。
	rec = postAgentEvent(h, `{"runId":"sa-1","ts":110,"kind":"text","text":"进行中"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("text: status=%d body=%s", rec.Code, rec.Body.String())
	}
	listEv = nextUIEvent(t, sub)
	if listEv.Topic != "subagents" {
		t.Fatalf("text list topic = %q", listEv.Topic)
	}
	detailEv = nextUIEvent(t, sub)
	if detailEv.Topic != "subagent:sa-1" {
		t.Fatalf("text detail topic = %q", detailEv.Topic)
	}
	detailPayload = struct {
		Kind  string         `json:"kind"`
		Event subagent.Event `json:"event"`
	}{}
	if err := json.Unmarshal(detailEv.Data, &detailPayload); err != nil {
		t.Fatal(err)
	}
	if detailPayload.Event.Kind != "text" || detailPayload.Event.Seq != 2 || detailPayload.Event.Text != "进行中" {
		t.Fatalf("text detail payload = %+v", detailPayload)
	}
}

func TestAgentSubagentEventEndpointRequiresAgentState(t *testing.T) {
	for _, state := range []wire.AgentState{wire.Stopped, wire.Incident, wire.Maintenance, wire.Repairing, wire.Resuming} {
		t.Run(string(state), func(t *testing.T) {
			s, _ := newAgentEventTestServer(t, state)
			h := s.AgentHandler()
			sub := s.UIHub.Subscribe()
			defer s.UIHub.Unsubscribe(sub)

			rec := postAgentEvent(h, `{"runId":"sa-1","kind":"started","agent":"worker"}`)
			if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(state)) {
				t.Fatalf("%s gate: status=%d body=%s", state, rec.Code, rec.Body.String())
			}
			if len(s.Subagents.List()) != 0 {
				t.Fatalf("gated request changed store: %+v", s.Subagents.List())
			}
			select {
			case ev := <-sub.Events():
				t.Fatalf("gated request published UI event: %+v", ev)
			default:
			}
		})
	}
}
