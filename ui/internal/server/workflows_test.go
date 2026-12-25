package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"bearbot/ui/internal/workflow"
)

func TestWorkflowRoutesLocalAuthAndNoStore(t *testing.T) {
	store := workflow.NewStore()
	store.Apply(workflow.Event{WorkflowID: "wf-abc123", TS: 100, Kind: "started", Name: "pipeline"})
	store.Apply(workflow.Event{WorkflowID: "wf-abc123", TS: 120, Kind: "log", Level: "info", Message: "step 1"})

	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour, Workflows: store})
	token, _ := srv.sessions.Create("pk-workflows-test", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	unauth, err := http.Get(ts.URL + "/ui/api/v1/workflows")
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated workflows list = %d, want 401", unauth.StatusCode)
	}

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	for _, tc := range []struct {
		label string
		path  string
		check func(t *testing.T, body []byte)
	}{
		{
			label: "list",
			path:  "/ui/api/v1/workflows",
			check: func(t *testing.T, body []byte) {
				var out struct {
					Runs []workflow.Summary `json:"runs"`
				}
				if err := json.Unmarshal(body, &out); err != nil || len(out.Runs) != 1 || out.Runs[0].ID != "wf-abc123" {
					t.Fatalf("list body = %s (%v)", body, err)
				}
			},
		},
		{
			label: "detail",
			path:  "/ui/api/v1/workflows/wf-abc123?afterSeq=1",
			check: func(t *testing.T, body []byte) {
				var out struct {
					Run   workflow.Run `json:"run"`
					Reset bool         `json:"reset"`
				}
				if err := json.Unmarshal(body, &out); err != nil || out.Reset || len(out.Run.Events) != 1 || out.Run.Events[0].Seq != 2 {
					t.Fatalf("detail body = %s (%v)", body, err)
				}
			},
		},
	} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
		req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := rawClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("workflows %s = %d %s", tc.label, resp.StatusCode, body)
		}
		if got := resp.Header.Get("Cache-Control"); got != "no-store" {
			t.Fatalf("workflows %s Cache-Control = %q, want no-store", tc.label, got)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("workflows %s Content-Encoding = %q, want uncompressed", tc.label, got)
		}
		tc.check(t, body)
	}
}
