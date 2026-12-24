package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

func TestAgentWorkflowEventBroadcast(t *testing.T) {
	s, _ := newAgentEventTestServer(t, wire.Running)
	sub := s.UIHub.Subscribe()
	defer s.UIHub.Unsubscribe(sub)

	h := s.AgentHandler()
	req := httptest.NewRequest(http.MethodPost, "/v1/workflows/event", strings.NewReader(`{"workflowId":"wf-42","kind":"started","name":"build-flow","ts":1000}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}

	ev1 := nextUIEvent(t, sub)
	ev2 := nextUIEvent(t, sub)
	if ev1.Topic != "workflows" || ev2.Topic != "workflow:wf-42" {
		t.Fatalf("topics = %q, %q", ev1.Topic, ev2.Topic)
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
