package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"bearbot/daemon/internal/subagent"
)

func TestUIHandlerSubagentEndpoints(t *testing.T) {
	store := subagent.NewStore()
	store.Apply(subagent.Event{RunID: "sa-1", Kind: "started", Agent: "worker", Task: "检查", Origin: "telegram:1", TS: 100})
	store.Apply(subagent.Event{RunID: "sa-1", Kind: "text", Text: "进行中", TS: 110})
	s := &Server{Subagents: store}
	h := s.UIHandler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d body=%s", rec.Code, rec.Body.String())
	}
	var list struct {
		Runs []subagent.Summary `json:"runs"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Runs) != 1 || list.Runs[0].ID != "sa-1" || list.Runs[0].Status != "running" {
		t.Fatalf("unexpected list %+v", list.Runs)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/sa-1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("detail status = %d body=%s", rec.Code, rec.Body.String())
	}
	var detail struct {
		Run subagent.Run `json:"run"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Run.ID != "sa-1" || len(detail.Run.Events) != 2 {
		t.Fatalf("unexpected detail %+v", detail.Run)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/sa-1?afterSeq=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("incremental status = %d body=%s", rec.Code, rec.Body.String())
	}
	var inc struct {
		Run   subagent.Run `json:"run"`
		Reset bool         `json:"reset"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &inc); err != nil {
		t.Fatal(err)
	}
	if inc.Reset || len(inc.Run.Events) != 1 || inc.Run.Events[0].Seq != 2 {
		t.Fatalf("unexpected incremental response %+v", inc)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/sa-1?afterSeq=99", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("reset status = %d body=%s", rec.Code, rec.Body.String())
	}
	inc = struct {
		Run   subagent.Run `json:"run"`
		Reset bool         `json:"reset"`
	}{}
	if err := json.Unmarshal(rec.Body.Bytes(), &inc); err != nil {
		t.Fatal(err)
	}
	if !inc.Reset || len(inc.Run.Events) != 2 {
		t.Fatalf("unexpected reset response %+v", inc)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/sa-1?afterSeq=-1", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid afterSeq status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/missing", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ctl/v1/subagents/bad%20id", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid id status = %d body=%s", rec.Code, rec.Body.String())
	}
}
