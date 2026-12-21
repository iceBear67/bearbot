package proto

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func TestLocalAcceptEncodingConvergence(t *testing.T) {
	pki := newTestPKI(t)
	secret := "accept-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "accept", Secret: secret, Dummy: dummy, Hosts: []string{"accept.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var got []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		vals := r.Header.Values("Accept-Encoding")
		got = append(got, strings.Join(vals, " | "))
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	send := func(host, extra string) {
		conn := dialProxyPlain(t, proxyAddr)
		req := "GET / HTTP/1.1\r\nHost: " + host + "\r\n" + extra + "Connection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, _ := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
	}
	send("accept.example.test", "")
	send("accept.example.test", "Accept-Encoding: br\r\n")
	send("accept.example.test", "Accept-Encoding: gzip, deflate, br\r\n")
	send("accept.example.test", "Accept-Encoding: gzip;q=1.0, br;q=2\r\n")
	send("other.example.test", "Accept-Encoding: br\r\n")

	mu.Lock()
	defer mu.Unlock()
	want := []string{"", "identity", "gzip, deflate", "gzip;q=1.0", "br"}
	if len(got) != len(want) {
		t.Fatalf("上游收到 %d 个请求，期望 %d：%v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("第 %d 个请求 Accept-Encoding = %q，期望 %q", i, got[i], want[i])
		}
	}
}

func TestLocalAcceptEncodingZeroQualityForms(t *testing.T) {
	pki := newTestPKI(t)
	secret := "accept-q0-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "acceptq0", Secret: secret, Dummy: dummy, Hosts: []string{"acceptq0.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var got []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, strings.Join(r.Header.Values("Accept-Encoding"), " | "))
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	send := func(headerVal string) {
		conn := dialProxyPlain(t, proxyAddr)
		req := "GET / HTTP/1.1\r\nHost: acceptq0.example.test\r\nAccept-Encoding: " + headerVal + "\r\nConnection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, _ := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
	}
	send("gzip;q=0.00, deflate;q=0.000, identity;q=0.00")
	send("gzip;foo=bar;q=0, deflate;q=0.5, GZIP;q=1.000")
	send("gzip;q=invalid, identity;q=0.25")

	mu.Lock()
	defer mu.Unlock()
	want := []string{"identity", "deflate;q=0.5, GZIP;q=1.000", "identity;q=0.25"}
	if len(got) != len(want) {
		t.Fatalf("上游收到 %d 个请求，期望 %d：%v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("第 %d 个请求 Accept-Encoding = %q，期望 %q", i, got[i], want[i])
		}
	}
}

func TestLocalKeepAliveConnectionUsesNewSnapshotPerRequest(t *testing.T) {
	pki := newTestPKI(t)
	dummy1 := mustDummy(t)
	dummy2 := mustDummy(t)
	snap1 := mustSnapshot(t, 1, vault.Credential{Name: "c", Secret: "secret-one", Dummy: dummy1, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true})
	snap2 := mustSnapshot(t, 2, vault.Credential{Name: "c", Secret: "secret-two", Dummy: dummy2, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true})

	var mu sync.Mutex
	var current = snap1
	snapshotFn := func() *vault.Snapshot {
		mu.Lock()
		defer mu.Unlock()
		return current
	}
	var seenMu sync.Mutex
	var seenTokens []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenMu.Lock()
		token := r.Header.Get("X-Token")
		seenTokens = append(seenTokens, token)
		seenMu.Unlock()
		_, _ = io.WriteString(w, token)
	}))
	srv, _, _ := newProxyWithSnapshotFunc(t, pki, snapshotFn, nil, Options{})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	br := bufio.NewReader(conn)
	do := func(token string) string {
		t.Helper()
		req := fmt.Sprintf("GET /x HTTP/1.1\r\nHost: keep.example.test\r\nX-Token: %s\r\n\r\n", token)
		writeAllTest(t, conn, []byte(req))
		resp, body := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		if resp.Close {
			t.Fatal("连接不应被关闭")
		}
		return string(body)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("第一次响应 = %q，期望 %q", got, dummy1)
	}
	mu.Lock()
	current = snap2
	mu.Unlock()
	if got := do(dummy2); got != dummy2 {
		t.Fatalf("第二次响应 = %q，期望 %q", got, dummy2)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("删除旧快照后旧占位令牌应原样保留：%q", got)
	}
	_ = conn.Close()

	seenMu.Lock()
	defer seenMu.Unlock()
	want := []string{"secret-one", "secret-two", dummy1}
	if len(seenTokens) != len(want) {
		t.Fatalf("上游请求数 = %d，期望 %d：%v", len(seenTokens), len(want), seenTokens)
	}
	for i := range want {
		if seenTokens[i] != want[i] {
			t.Fatalf("第 %d 个上游 token = %q，期望 %q", i, seenTokens[i], want[i])
		}
	}
}

func TestLocalAbsoluteFormValidRequest(t *testing.T) {
	pki := newTestPKI(t)
	secret := "abs-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "abs", Secret: secret, Dummy: dummy, Hosts: []string{"abs.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	var mu sync.Mutex
	var gotURI, gotToken string
	var gotBody string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotURI = r.RequestURI
		gotToken = r.Header.Get("X-Token")
		gotBody = string(b)
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	body := "body " + dummy
	target := "http://abs.example.test/v1/" + dummy + "?q=" + dummy + "&x=1"
	req := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: abs.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", target, dummy, len(body), body)
	writeAllTest(t, conn, []byte(req))
	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 || string(respBody) != "ok" {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotToken != secret || gotBody != "body "+secret {
		t.Fatalf("absolute-form 请求未替换：%q %q", gotToken, gotBody)
	}
	if !strings.Contains(gotURI, secret) || strings.Contains(gotURI, dummy) {
		t.Fatalf("absolute-form 目标未替换：%q", gotURI)
	}
}

func TestLocalH2NoReplacementPassesThroughAndKeepsContentLength(t *testing.T) {
	pki := newTestPKI(t)
	secret := "passthrough-h2-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "norep", Secret: secret, Dummy: dummy,
		Hosts:        []string{"norep.example.test"},
		PathPrefixes: []string{"/allowed"},
	}
	snap := mustSnapshot(t, 1, cred)
	var hits int
	upstream := startTLSHTTPUpstream(t, pki, []string{"norep.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	client := newProxyHTTPClient(t, proxyAddr, "norep.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://norep.example.test/other", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != secret {
		t.Fatalf("无替换时应原样返回响应：%d %q", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Content-Length"); got != strconv.Itoa(len(secret)) {
		t.Fatalf("未清洗响应的 Content-Length = %q，期望 %d", got, len(secret))
	}
	if hits != 1 {
		t.Fatalf("上游命中 = %d", hits)
	}
}

func TestLocalUnsupportedEncodingWithoutReplacementPassesThrough(t *testing.T) {
	pki := newTestPKI(t)
	secret := "br-pass-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "brpass", Secret: secret, Dummy: dummy, Hosts: []string{"brpass.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	compressed := compressGzip(t, []byte("br-data"))
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "br")
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(compressed)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	conn := dialProxyPlain(t, proxyAddr)
	// No matching placeholder in the request, so replaced set is empty and the
	// unknown encoding must pass through unchanged.
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: brpass.example.test\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "br" || !bytes.Equal(body, compressed) {
		t.Fatalf("未替换时 br 响应应原样透传：%d %q len=%d", resp.StatusCode, resp.Header.Get("Content-Encoding"), len(body))
	}
	if resp.Header.Get("Content-Length") == "" {
		t.Fatalf("未清洗响应应保留 Content-Length")
	}
	_ = secret
}

func TestLocalLongSecretResponseCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := strings.Repeat("S", 70000) + "-tail"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "long", Secret: secret, Dummy: dummy, Hosts: []string{"long.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	plain := "pre-" + secret + "-post"
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, plain)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: long.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	want := "pre-" + dummy + "-post"
	if string(body) != want {
		t.Fatalf("超长凭据响应清洗错误：len=%d want=%d", len(body), len(want))
	}
	if bytes.Contains(body, []byte(secret)) {
		t.Fatal("响应中仍包含超长真实凭据")
	}
	if resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("清洗响应应改为 chunked：cl=%q te=%v", resp.Header.Get("Content-Length"), resp.TransferEncoding)
	}
}

func TestLocalResponseMD5DigestHeadersRemovedWhenCleaned(t *testing.T) {
	pki := newTestPKI(t)
	secret := "digest-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "dig", Secret: secret, Dummy: dummy, Hosts: []string{"dig.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-MD5", "abc")
		w.Header().Set("Content-Digest", "sha-256=:abc:")
		w.Header().Set("Content-Length", "5")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(secret[:5]))
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: dig.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, _ := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	if resp.Header.Get("Content-MD5") != "" || resp.Header.Get("Content-Digest") != "" || resp.Header.Get("Content-Length") != "" {
		t.Fatalf("清洗后的响应仍包含长度或摘要头：%v", resp.Header)
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("清洗后的响应应为 chunked：%v", resp.TransferEncoding)
	}
}
