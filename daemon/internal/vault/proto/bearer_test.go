package proto

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"sync"
	"testing"

	"bearbot/daemon/internal/vault"
)

func TestLocalAuthorizationBearerReplacement(t *testing.T) {
	pki := newTestPKI(t)
	secret := "bearer-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "bearer", Secret: secret, Dummy: dummy,
		Hosts: []string{"bearer.example.test"}, Placements: []string{"authorization:bearer"},
		ApplyToHTTP: true, CleanResponse: true,
	}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var seen []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization := r.Header.Get("Authorization")
		mu.Lock()
		seen = append(seen, authorization, r.Header.Get("X-Token"))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "echo "+authorization)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	send := func(auth string) string {
		t.Helper()
		conn := dialProxyPlain(t, proxyAddr)
		defer conn.Close()
		req := fmt.Sprintf("GET / HTTP/1.1\r\nHost: bearer.example.test\r\nAuthorization: %s\r\nX-Token: %s\r\nConnection: close\r\n\r\n", auth, dummy)
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, body := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		return string(body)
	}

	if body := send("bearer " + dummy); body != "echo bearer "+dummy {
		t.Fatalf("Bearer 响应正文 = %q", body)
	}
	basicPayload := base64.StdEncoding.EncodeToString([]byte(dummy + ":pw"))
	if body := send("Basic " + basicPayload); body != "echo Basic "+basicPayload {
		t.Fatalf("非 Bearer Authorization 被修改：%q", body)
	}

	mu.Lock()
	defer mu.Unlock()
	want := []string{"bearer " + secret, dummy, "Basic " + basicPayload, dummy}
	if len(seen) != len(want) {
		t.Fatalf("上游记录 = %v，期望 %v", seen, want)
	}
	for i := range want {
		if seen[i] != want[i] {
			t.Fatalf("上游记录[%d] = %q，期望 %q", i, seen[i], want[i])
		}
	}
}
