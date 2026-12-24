package proto

import (
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sync"
	"testing"

	"bearbot/daemon/internal/vault"
)

func TestLocalAuthorizationBearerReplacement(t *testing.T) {
	secret, dummy := "bearer-secret", mustDummy(t)
	var mu sync.Mutex
	var seen []string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		seen = append(seen, auth, r.Header.Get("X-Token"))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "echo "+auth)
	}), vault.Credential{
		Name: "bearer", Secret: secret, Dummy: dummy,
		Hosts: []string{"bearer.example.test"}, Placements: []string{"authorization:bearer"},
		ApplyToHTTP: true, CleanResponse: true,
	})

	send := func(auth string) string {
		t.Helper()
		resp, body := sendPlainReq(t, env.proxyAddr, "GET", fmt.Sprintf(
			"GET / HTTP/1.1\r\nHost: bearer.example.test\r\nAuthorization: %s\r\nX-Token: %s\r\nConnection: close\r\n\r\n", auth, dummy))
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		return string(body)
	}
	basicPayload := base64.StdEncoding.EncodeToString([]byte(dummy + ":pw"))
	if body := send("bearer " + dummy); body != "echo bearer "+dummy {
		t.Fatalf("Bearer 响应正文 = %q", body)
	}
	if body := send("Basic " + basicPayload); body != "echo Basic "+basicPayload {
		t.Fatalf("非 Bearer Authorization 被修改：%q", body)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"bearer " + secret, dummy, "Basic " + basicPayload, dummy}
	if !slices.Equal(seen, want) {
		t.Fatalf("上游记录 = %v，期望 %v", seen, want)
	}
}
