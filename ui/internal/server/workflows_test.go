package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"bearbot/ui/internal/ctlclient"
)

func TestWorkflowRoutesProxyAndAuth(t *testing.T) {
	assertNoStoreResourceProxy(t, "workflows", "wf-abc123",
		map[string]any{"runs": []map[string]any{{"id": "wf-1", "name": "demo", "status": "running"}}},
		map[string]any{"run": map[string]any{"id": "wf-abc123", "phases": []any{}, "events": []any{}}},
	)
}

func TestWorkflowReplyAndCancelProxyAuthAndActor(t *testing.T) {
	var sawReply struct {
		AskID      string `json:"askId"`
		Option     string `json:"option"`
		Note       string `json:"note"`
		AnsweredBy string `json:"answeredBy"`
	}
	var sawCancelPath string
	mux := http.NewServeMux()
	mux.HandleFunc("POST /ctl/v1/workflows/{id}/reply", func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&sawReply); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"workflowId": r.PathValue("id"), "ok": true})
	})
	mux.HandleFunc("POST /ctl/v1/workflows/{id}/cancel", func(w http.ResponseWriter, r *http.Request) {
		sawCancelPath = r.URL.Path
		writeJSON(w, http.StatusOK, map[string]any{"workflowId": r.PathValue("id"), "cancelled": true})
	})

	sock := startTestDaemonCtl(t, mux)
	baseURL := "http://localhost:18080"
	srv := New(Options{BaseURL: baseURL, SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-wf-reply", "AdminMac")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Unauthenticated reply must be rejected with 401.
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/workflows/wf-1/reply", strings.NewReader(`{"option":"a"}`))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("X-Bearbot-UI", "1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth reply status = %d, want 401", resp.StatusCode)
	}

	// Authenticated reply injects server-side answeredBy from session device name.
	req, _ = http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/workflows/wf-1/reply", strings.NewReader(`{"askId":"a12345678","option":"opt-a","note":"go ahead"}`))
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	req.Header.Set("Origin", baseURL)
	req.Header.Set("X-Bearbot-UI", "1")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("reply status=%d cc=%q body=%s", resp.StatusCode, resp.Header.Get("Cache-Control"), body)
	}
	if sawReply.AskID != "a12345678" || sawReply.Option != "opt-a" || sawReply.Note != "go ahead" || sawReply.AnsweredBy != "web-ui:AdminMac" {
		t.Fatalf("unexpected forwarded reply body: %+v", sawReply)
	}

	// Authenticated cancel proxies to /ctl/v1/workflows/{id}/cancel.
	req, _ = http.NewRequest(http.MethodPost, ts.URL+"/ui/api/v1/workflows/wf-1/cancel", strings.NewReader(`{"reason":"abort"}`))
	req.AddCookie(&http.Cookie{Name: "bbui_session", Value: token})
	req.Header.Set("Origin", baseURL)
	req.Header.Set("X-Bearbot-UI", "1")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || sawCancelPath != "/ctl/v1/workflows/wf-1/cancel" {
		t.Fatalf("cancel status=%d path=%q", resp.StatusCode, sawCancelPath)
	}
}
