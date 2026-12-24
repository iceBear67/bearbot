package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"bearbot/ui/internal/ctlclient"
)

func assertNoStoreResourceProxy(t *testing.T, resource, sampleID string, listBody, detailBody map[string]any) {
	t.Helper()
	var sawPath string
	var sawDetailQuery string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/"+resource, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, listBody)
	})
	mux.HandleFunc("GET /ctl/v1/"+resource+"/{id}", func(w http.ResponseWriter, r *http.Request) {
		sawPath = r.URL.Path
		sawDetailQuery = r.URL.RawQuery
		writeJSON(w, http.StatusOK, detailBody)
	})
	sock := startTestDaemonCtl(t, mux)
	srv := New(Options{BaseURL: "http://localhost:18080", SessionTTL: time.Hour, Ctl: ctlclient.New(sock)})
	token, _ := srv.sessions.Create("pk-"+resource+"-test", "TestBrowser")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	unauth, err := http.Get(ts.URL + "/ui/api/v1/" + resource)
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated %s list = %d, want 401", resource, unauth.StatusCode)
	}

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	for _, tc := range []struct {
		label    string
		path     string
		wantBody map[string]any
	}{
		{"list", "/ui/api/v1/" + resource, listBody},
		{"detail", "/ui/api/v1/" + resource + "/" + sampleID + "?afterSeq=42", detailBody},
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
			t.Fatalf("%s %s = %d %s", resource, tc.label, resp.StatusCode, body)
		}
		if got := resp.Header.Get("Cache-Control"); got != "no-store" {
			t.Fatalf("%s %s Cache-Control = %q, want no-store", resource, tc.label, got)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("%s %s Content-Encoding = %q, want uncompressed", resource, tc.label, got)
		}
		wantRaw, _ := json.Marshal(tc.wantBody)
		var wantNorm, gotNorm any
		_ = json.Unmarshal(wantRaw, &wantNorm)
		if err := json.Unmarshal(body, &gotNorm); err != nil {
			t.Fatalf("%s %s decode response: %v (%s)", resource, tc.label, err, body)
		}
		if !reflect.DeepEqual(gotNorm, wantNorm) {
			t.Fatalf("%s %s body = %#v, want %#v", resource, tc.label, gotNorm, wantNorm)
		}
	}
	if want := "/ctl/v1/" + resource + "/" + sampleID; sawPath != want {
		t.Fatalf("daemon path = %q, want %q", sawPath, want)
	}
	if sawDetailQuery != "afterSeq=42" {
		t.Fatalf("daemon detail query = %q, want afterSeq=42", sawDetailQuery)
	}
}

func TestSubagentsRoutesAuthAndNoStoreProxy(t *testing.T) {
	assertNoStoreResourceProxy(t, "subagents", "sa-123abc",
		map[string]any{"runs": []map[string]any{{"id": "sa-1", "agent": "worker", "status": "running"}}},
		map[string]any{"run": map[string]any{"id": "sa-123abc", "events": []any{}}},
	)
}
