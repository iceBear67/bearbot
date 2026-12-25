package api

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

func postWorkflowEvent(h http.Handler, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/v1/workflows/event", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAgentWorkflowEventBroadcastAndValidation(t *testing.T) {
	s, _ := newAgentEventTestServer(t, wire.Starting)
	sub := s.UIHub.Subscribe()
	defer s.UIHub.Unsubscribe(sub)

	h := s.AgentHandler()

	// Malformed JSON and unknown fields must return 400.
	for _, body := range []string{`{"workflowId":`, `{"workflowId":"wf-42","kind":"started","unexpected":1}`} {
		rec := postWorkflowEvent(h, body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "请求不是有效的 JSON") {
			t.Fatalf("decode %q: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}

	// Invalid workflowId must return 400.
	rec := postWorkflowEvent(h, `{"workflowId":"../bad","kind":"started"}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "workflowId 不合法") {
		t.Fatalf("invalid workflowId: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Unknown event kind and orphan event for nonexistent workflow must return 400.
	for _, body := range []string{
		`{"workflowId":"wf-42","kind":"no_such_kind"}`,
		`{"workflowId":"wf-42","kind":"completed"}`,
	} {
		rec = postWorkflowEvent(h, body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "无法应用工作流事件") {
			t.Fatalf("apply reject %s: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	if _, ok := s.Workflows.Get("wf-42"); ok {
		t.Fatal("rejected events must not create a workflow run")
	}

	rec = postWorkflowEvent(h, `{"workflowId":"wf-42","kind":"started","name":"build-flow","ts":1000}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}

	ev1 := nextUIEvent(t, sub)
	ev2 := nextUIEvent(t, sub)
	if ev1.Topic != "workflows" || ev2.Topic != "workflow:wf-42" {
		t.Fatalf("topics = %q, %q", ev1.Topic, ev2.Topic)
	}
}

func TestAgentWorkflowEventRequiresAgentState(t *testing.T) {
	for _, st := range []wire.AgentState{wire.Stopped, wire.Maintenance} {
		t.Run(string(st), func(t *testing.T) {
			s, _ := newAgentEventTestServer(t, st)
			sub := s.UIHub.Subscribe()
			defer s.UIHub.Unsubscribe(sub)

			rec := postWorkflowEvent(s.AgentHandler(), `{"workflowId":"wf-gate","kind":"started","name":"x","ts":1000}`)
			if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(st)) {
				t.Fatalf("%s state gate: status=%d body=%s", st, rec.Code, rec.Body.String())
			}
			if len(s.Workflows.List()) != 0 {
				t.Fatalf("state-gated request modified store: %+v", s.Workflows.List())
			}
			select {
			case ev := <-sub.Events():
				t.Fatalf("state-gated request published UI event: %+v", ev)
			default:
			}
		})
	}
}

func TestUIHandlerWorkflowEndpoints(t *testing.T) {
	store := workflow.NewStore()
	store.Apply(workflow.Event{WorkflowID: "wf-1", Kind: "started", Name: "deploy-check", Origin: "telegram:1", TS: 100})
	store.Apply(workflow.Event{WorkflowID: "wf-1", Kind: "phase_started", Phase: "scan", PhaseKey: "scan", PhaseIndex: 0, TS: 110})
	s := &Server{Workflows: store}
	h := s.UIHandler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d body=%s", rec.Code, rec.Body.String())
	}
	var list struct {
		Runs []workflow.Summary `json:"runs"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Runs) != 1 || list.Runs[0].ID != "wf-1" || list.Runs[0].Status != "running" {
		t.Fatalf("unexpected list %+v", list.Runs)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows/wf-1?afterSeq=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("detail status = %d body=%s", rec.Code, rec.Body.String())
	}
	var inc struct {
		Run   workflow.Run `json:"run"`
		Reset bool         `json:"reset"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &inc); err != nil {
		t.Fatal(err)
	}
	if inc.Reset || len(inc.Run.Events) != 1 || inc.Run.Events[0].Seq != 2 || len(inc.Run.Phases) != 1 {
		t.Fatalf("unexpected incremental response %+v", inc)
	}

	// afterSeq ahead of nextSeq triggers reset=true with full events.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows/wf-1?afterSeq=99", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("reset detail status = %d body=%s", rec.Code, rec.Body.String())
	}
	var resetResp struct {
		Run   workflow.Run `json:"run"`
		Reset bool         `json:"reset"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resetResp); err != nil {
		t.Fatal(err)
	}
	if !resetResp.Reset || len(resetResp.Run.Events) != 2 {
		t.Fatalf("expected reset=true with 2 events, got %+v", resetResp)
	}

	// Negative or non-numeric afterSeq returns 400.
	for _, q := range []string{"-1", "abc"} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows/wf-1?afterSeq="+q, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("afterSeq=%s status = %d body=%s", q, rec.Code, rec.Body.String())
		}
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows/missing", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/workflows/bad%20id", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid id status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestUIAndAgentWorkflowCommandBridge(t *testing.T) {
	s, _ := newAgentEventTestServer(t, wire.Starting)
	agentSrv := httptest.NewServer(s.AgentHandler())
	defer agentSrv.Close()
	uiHandler := s.UIHandler()

	// Without connected command stream, reply returns 503.
	rec := httptest.NewRecorder()
	uiHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/ctl/v1/workflows/wf-1/reply", strings.NewReader(`{"answer":"yes"}`)))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disconnected reply status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Empty option and answer returns 400.
	rec = httptest.NewRecorder()
	uiHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/ctl/v1/workflows/wf-1/reply", strings.NewReader(`{}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty reply status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Connect real HTTP stream to GET /v1/workflows/commands.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmdReq, err := http.NewRequestWithContext(ctx, http.MethodGet, agentSrv.URL+"/v1/workflows/commands", nil)
	if err != nil {
		t.Fatal(err)
	}
	cmdResp, err := agentSrv.Client().Do(cmdReq)
	if err != nil {
		t.Fatal(err)
	}
	defer cmdResp.Body.Close()

	// Respond to incoming commands via POST /v1/workflows/commands/{id}/result.
	go func() {
		scanner := bufio.NewScanner(cmdResp.Body)
		for scanner.Scan() {
			var cmd workflow.Command
			if json.Unmarshal(scanner.Bytes(), &cmd) != nil {
				continue
			}
			var payload string
			if cmd.Action == "reply" && cmd.WorkflowID == "wf-1" {
				payload = `{"ok":true,"data":{"workflowId":"wf-1","answer":"` + cmd.Answer + `","answeredBy":"` + cmd.AnsweredBy + `"}}`
			} else if cmd.Action == "cancel" {
				payload = `{"ok":false,"status":409,"error":"工作流已结束"}`
			}
			resp, postErr := agentSrv.Client().Post(
				agentSrv.URL+"/v1/workflows/commands/"+cmd.CommandID+"/result",
				"application/json",
				strings.NewReader(payload),
			)
			if postErr == nil {
				resp.Body.Close()
			}
		}
	}()

	// Successful reply roundtrip.
	rec = httptest.NewRecorder()
	uiHandler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/ctl/v1/workflows/wf-1/reply",
		strings.NewReader(`{"askId":"a12345678","answer":"approve","answeredBy":"web-ui:Laptop"}`),
	))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"answeredBy":"web-ui:Laptop"`) {
		t.Fatalf("reply status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Non-OK result maps exact HTTP status code (409).
	rec = httptest.NewRecorder()
	uiHandler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/ctl/v1/workflows/wf-1/cancel",
		strings.NewReader(`{"reason":"stop"}`),
	))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "工作流已结束") {
		t.Fatalf("cancel status = %d body=%s", rec.Code, rec.Body.String())
	}
}
