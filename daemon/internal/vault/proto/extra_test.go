package proto

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func TestLocalAcceptEncodingConvergence(t *testing.T) {
	var mu sync.Mutex
	var got []string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, strings.Join(r.Header.Values("Accept-Encoding"), " | "))
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{
		Name: "accept", Secret: "accept-secret", Dummy: mustDummy(t),
		Hosts: []string{"accept.example.test"}, ApplyToHTTP: true, CleanResponse: true,
	})

	cases := []struct{ host, extra, want string }{
		{"accept.example.test", "", ""},
		{"accept.example.test", "Accept-Encoding: br\r\n", "identity"},
		{"accept.example.test", "Accept-Encoding: gzip, deflate, br\r\n", "gzip, deflate"},
		{"accept.example.test", "Accept-Encoding: gzip;q=1.0, br;q=2\r\n", "gzip;q=1.0"},
		{"other.example.test", "Accept-Encoding: br\r\n", "br"},
		{"accept.example.test", "Accept-Encoding: gzip;q=0.00, deflate;q=0.000, identity;q=0.00\r\n", "identity"},
		{"accept.example.test", "Accept-Encoding: gzip;foo=bar;q=0, deflate;q=0.5, GZIP;q=1.000\r\n", "deflate;q=0.5, GZIP;q=1.000"},
		{"accept.example.test", "Accept-Encoding: gzip;q=invalid, identity;q=0.25\r\n", "identity;q=0.25"},
	}
	var want []string
	for _, tc := range cases {
		resp, _ := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: "+tc.host+"\r\n"+tc.extra+"Connection: close\r\n\r\n")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		want = append(want, tc.want)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(got, want) {
		t.Fatalf("Accept-Encoding 列表 = %v，期望 %v", got, want)
	}
}

func TestLocalKeepAliveConnectionUsesNewSnapshotPerRequest(t *testing.T) {
	pki := newTestPKI(t)
	dummy1, dummy2 := mustDummy(t), mustDummy(t)
	snap1 := mustSnapshot(t, 1, vault.Credential{Name: "c", Secret: "secret-one", Dummy: dummy1, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true, CleanResponse: true})
	snap2 := mustSnapshot(t, 2, vault.Credential{Name: "c", Secret: "secret-two", Dummy: dummy2, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	var mu sync.Mutex
	current := snap1
	var seenMu sync.Mutex
	var seenTokens []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("X-Token")
		seenMu.Lock()
		seenTokens = append(seenTokens, token)
		seenMu.Unlock()
		_, _ = io.WriteString(w, token)
	}))
	srv, _, _ := newProxyWithSnapshotFunc(t, pki, func() *vault.Snapshot {
		mu.Lock()
		defer mu.Unlock()
		return current
	}, nil, Options{})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	br := bufio.NewReader(conn)
	do := func(token string) string {
		t.Helper()
		writeAllTest(t, conn, []byte(fmt.Sprintf("GET /x HTTP/1.1\r\nHost: keep.example.test\r\nX-Token: %s\r\n\r\n", token)))
		resp, body := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 || resp.Close {
			t.Fatalf("keep-alive 响应错误：status=%d close=%v", resp.StatusCode, resp.Close)
		}
		return string(body)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("第一次响应 = %q", got)
	}
	mu.Lock()
	current = snap2
	mu.Unlock()
	if got := do(dummy2); got != dummy2 {
		t.Fatalf("第二次响应 = %q", got)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("旧占位令牌应原样保留：%q", got)
	}
	_ = conn.Close()

	seenMu.Lock()
	defer seenMu.Unlock()
	if want := []string{"secret-one", "secret-two", dummy1}; !slices.Equal(seenTokens, want) {
		t.Fatalf("上游 tokens = %v，期望 %v", seenTokens, want)
	}
}

func TestLocalAbsoluteFormValidRequest(t *testing.T) {
	secret, dummy := "abs-secret", mustDummy(t)
	var mu sync.Mutex
	var gotURI, gotToken, gotBody string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotURI, gotToken, gotBody = r.RequestURI, r.Header.Get("X-Token"), string(b)
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "abs", Secret: secret, Dummy: dummy, Hosts: []string{"abs.example.test"}, ApplyToHTTP: true})

	body := "body " + dummy
	target := "http://abs.example.test/v1/" + dummy + "?q=" + dummy + "&x=1"
	resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
		"POST %s HTTP/1.1\r\nHost: abs.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		target, dummy, len(body), body))
	if resp.StatusCode != 200 || string(respBody) != "ok" {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotToken != secret || gotBody != "body "+secret || !strings.Contains(gotURI, secret) || strings.Contains(gotURI, dummy) {
		t.Fatalf("absolute-form 请求未替换：uri=%q token=%q body=%q", gotURI, gotToken, gotBody)
	}
}

func TestLocalH2NoReplacementPassesThroughAndKeepsContentLength(t *testing.T) {
	secret, dummy := "passthrough-h2-secret", mustDummy(t)
	var hits int
	env := newTLSProxyEnv(t, []string{"norep.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, secret)
	}), vault.Credential{Name: "norep", Secret: secret, Dummy: dummy, Hosts: []string{"norep.example.test"}, PathPrefixes: []string{"/allowed"}})

	client := newProxyHTTPClient(t, env.proxyAddr, "norep.example.test", env.roots, true)
	resp, body := doHTTPReq(t, client, "GET", "https://norep.example.test/other", map[string]string{"X-Token": dummy}, nil)
	if resp.StatusCode != 200 || string(body) != secret || resp.Header.Get("Content-Length") != strconv.Itoa(len(secret)) || hits != 1 {
		t.Fatalf("无替换响应错误：status=%d body=%q cl=%q hits=%d", resp.StatusCode, body, resp.Header.Get("Content-Length"), hits)
	}
}

func TestLocalUnsupportedEncodingWithoutReplacementPassesThrough(t *testing.T) {
	compressed := compressData(t, "gzip", []byte("br-data"))
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "br")
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(compressed)
	}), vault.Credential{Name: "brpass", Secret: "br-pass-secret", Dummy: mustDummy(t), Hosts: []string{"brpass.example.test"}, ApplyToHTTP: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: brpass.example.test\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "br" || !bytes.Equal(body, compressed) || resp.Header.Get("Content-Length") == "" {
		t.Fatalf("未替换时 br 响应应原样透传：status=%d ce=%q cl=%q len=%d", resp.StatusCode, resp.Header.Get("Content-Encoding"), resp.Header.Get("Content-Length"), len(body))
	}
}

func TestLocalLongSecretResponseCleaning(t *testing.T) {
	secret, dummy := strings.Repeat("S", 70000)+"-tail", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "pre-"+secret+"-post")
	}), vault.Credential{Name: "long", Secret: secret, Dummy: dummy, Hosts: []string{"long.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: long.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || string(body) != "pre-"+dummy+"-post" || bytes.Contains(body, []byte(secret)) ||
		resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("超长凭据响应清洗错误：status=%d len=%d cl=%q te=%v", resp.StatusCode, len(body), resp.Header.Get("Content-Length"), resp.TransferEncoding)
	}
}

func TestLocalResponseMD5DigestHeadersRemovedWhenCleaned(t *testing.T) {
	secret, dummy := "digest-secret", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-MD5", "abc")
		w.Header().Set("Content-Digest", "sha-256=:abc:")
		w.Header().Set("Content-Length", "5")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(secret[:5]))
	}), vault.Credential{Name: "dig", Secret: secret, Dummy: dummy, Hosts: []string{"dig.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	resp, _ := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: dig.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || resp.Header.Get("Content-MD5") != "" || resp.Header.Get("Content-Digest") != "" ||
		resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("清洗后的响应头不符合预期：%v te=%v", resp.Header, resp.TransferEncoding)
	}
}
