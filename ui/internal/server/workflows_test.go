package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"bearbot/ui/internal/ctlclient"
)

func TestWorkflowRoutesProxyAndAuth(t *testing.T) {
	var sawPath string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/workflows", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"runs": []map[string]any{{"id": "wf-1", "name": "demo", "status": "running"}}})
	})
	mux.HandleFunc("GET /ctl/v1/workflows/{id}", func(w http.ResponseWriter, r *http.Request) {
		sawPath = r.URL.Path
		writeJSON(w, http.StatusOK, map[string]any{"run": map[string]any{"id": r.PathValue("id"), "phases": []any{}, "events": []any{}}})
	})
	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-workflows-test", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	unauth, err := http.Get(ts.URL + "/ui/api/v1/workflows")
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated workflows status = %d, want 401", unauth.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/workflows", nil)
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list status = %d body=%s", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("list Cache-Control = %q, want no-store", got)
	}

	detailReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/workflows/wf-abc123", nil)
	detailReq.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	detailResp, err := http.DefaultClient.Do(detailReq)
	if err != nil {
		t.Fatal(err)
	}
	detailResp.Body.Close()
	if detailResp.StatusCode != http.StatusOK {
		t.Fatalf("detail status = %d", detailResp.StatusCode)
	}
	if sawPath != "/ctl/v1/workflows/wf-abc123" {
		t.Fatalf("proxied path = %q", sawPath)
	}
	if got := detailResp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("detail Cache-Control = %q, want no-store", got)
	}
}
