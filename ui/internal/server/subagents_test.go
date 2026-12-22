package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"bearbot/ui/internal/ctlclient"
)

func TestSubagentsRoutesAuthAndNoStoreProxy(t *testing.T) {
	var sawPath string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/subagents", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"runs": []map[string]any{{"id": "sa-1", "agent": "worker", "status": "running"}}})
	})
	mux.HandleFunc("GET /ctl/v1/subagents/{id}", func(w http.ResponseWriter, r *http.Request) {
		sawPath = r.URL.Path
		writeJSON(w, http.StatusOK, map[string]any{"run": map[string]any{"id": r.PathValue("id"), "events": []any{}}})
	})
	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-subagents-test", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Unauthenticated requests must be rejected.
	unauth, err := http.Get(ts.URL + "/ui/api/v1/subagents")
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated list = %d, want 401", unauth.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/subagents", nil)
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list = %d %s", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("list Cache-Control = %q, want no-store", got)
	}

	detailReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/ui/api/v1/subagents/sa-123abc", nil)
	detailReq.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	detailResp, err := http.DefaultClient.Do(detailReq)
	if err != nil {
		t.Fatal(err)
	}
	detailBody, _ := io.ReadAll(detailResp.Body)
	detailResp.Body.Close()
	if detailResp.StatusCode != http.StatusOK {
		t.Fatalf("detail = %d %s", detailResp.StatusCode, detailBody)
	}
	if sawPath != "/ctl/v1/subagents/sa-123abc" {
		t.Fatalf("daemon path = %q", sawPath)
	}
	if got := detailResp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("detail Cache-Control = %q, want no-store", got)
	}
}
