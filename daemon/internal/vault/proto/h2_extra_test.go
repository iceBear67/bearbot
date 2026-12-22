package proto

import (
	"bufio"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func TestLocalH2LargeStreamingRequestAndResponse(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-large-secret-value"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2big", Secret: secret, Dummy: dummy, Hosts: []string{"h2big.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)

	prefix := strings.Repeat("u", 300*1024)
	suffix := strings.Repeat("v", 50*1024)
	reqBody := prefix + dummy + suffix
	wantReqBody := prefix + secret + suffix
	respPrefix := strings.Repeat("r", 280*1024)
	respBody := respPrefix + secret + strings.Repeat("s", 20*1024)
	wantRespBody := respPrefix + dummy + strings.Repeat("s", 20*1024)

	var mu sync.Mutex
	var upstreamBody string
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2big.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		upstreamBody = string(b)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, respBody)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	client := newProxyHTTPClient(t, proxyAddr, "h2big.example.test", proxyRoots, true)
	req, err := http.NewRequest("POST", "https://h2big.example.test/upload", strings.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "text/plain")
	req.Header.Set("X-Token", dummy)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 || resp.ProtoMajor != 2 {
		t.Fatalf("响应错误：status=%d proto=%d", resp.StatusCode, resp.ProtoMajor)
	}
	if string(body) != wantRespBody || strings.Contains(string(body), secret) {
		t.Fatalf("HTTP/2 大响应清洗不完整：len=%d want=%d", len(body), len(wantRespBody))
	}
	if resp.Header.Get("Content-Length") != "" {
		t.Fatalf("HTTP/2 清洗响应不应包含 Content-Length：%q", resp.Header.Get("Content-Length"))
	}
	mu.Lock()
	got := upstreamBody
	mu.Unlock()
	if got != wantReqBody || strings.Contains(got, dummy) {
		t.Fatalf("HTTP/2 大请求体替换不完整：len=%d want=%d", len(got), len(wantReqBody))
	}
}

func TestLocalH2SSEStreamingBeforeEnd(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-sse-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2sse", Secret: secret, Dummy: dummy, Hosts: []string{"h2sse.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)

	release := make(chan struct{})
	var once sync.Once
	releaseStream := func() { once.Do(func() { close(release) }) }
	defer releaseStream()
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2sse.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "data: h2first "+secret+"\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: h2second "+secret+"\n\n")
		w.(http.Flusher).Flush()
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	client := newProxyHTTPClient(t, proxyAddr, "h2sse.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://h2sse.example.test/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.ProtoMajor != 2 || resp.StatusCode != 200 {
		t.Fatalf("响应错误：proto=%d status=%d", resp.ProtoMajor, resp.StatusCode)
	}
	br := bufio.NewReader(resp.Body)
	lineCh := make(chan string, 2)
	errCh := make(chan error, 1)
	go func() {
		line, err := br.ReadString('\n')
		if err != nil {
			errCh <- err
			return
		}
		lineCh <- line
	}()
	select {
	case line := <-lineCh:
		if line != "data: h2first "+dummy+"\n" {
			t.Fatalf("首个 HTTP/2 SSE 事件 = %q", line)
		}
	case err := <-errCh:
		t.Fatalf("读取首个 HTTP/2 SSE 事件失败：%v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("HTTP/2 SSE 首个事件在流结束前未到达")
	}
	releaseStream()
	rest, err := io.ReadAll(br)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(rest), "\ndata: h2second "+dummy+"\n\n") {
		t.Fatalf("HTTP/2 SSE 后续事件 = %q", rest)
	}
}

func TestLocalH2OversizedHeaderRejected(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-huge-header-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2big", Secret: secret, Dummy: dummy, Hosts: []string{"h2huge.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)
	var hits int
	var mu sync.Mutex
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2huge.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	client := newProxyHTTPClient(t, proxyAddr, "h2huge.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://h2huge.example.test/", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Big", strings.Repeat("a", 70*1024))
	resp, err := client.Do(req)
	if err == nil {
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge && resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("超大 HTTP/2 请求头状态码 = %d body=%q", resp.StatusCode, body)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 0 {
		t.Fatalf("超大 HTTP/2 请求头不应发往上游，命中 %d", hits)
	}
}

func TestLocalH2ResponseTrailerCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-trailer-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2tr", Secret: secret, Dummy: dummy, Hosts: []string{"trail.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)
	upstream := startTLSHTTPUpstream(t, pki, []string{"trail.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Trailer", "X-Trailer")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "body "+secret)
		w.(http.Flusher).Flush()
		w.Header().Set("X-Trailer", secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	client := newProxyHTTPClient(t, proxyAddr, "trail.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://trail.example.test/", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 || string(body) != "body "+dummy {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, body)
	}
	if got := resp.Trailer.Get("X-Trailer"); got != dummy {
		t.Fatalf("HTTP/2 响应 trailer 未清洗：%q（全部 %v）", got, resp.Trailer)
	}

	conn := dialProxyTLS(t, proxyAddr, "trail.example.test", proxyRoots, []string{"http/1.1"})
	defer conn.Close()
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: trail.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	h1Resp, h1Body := readHTTPResponseRaw(t, br, "GET")
	if h1Resp.StatusCode != 200 || string(h1Body) != "body "+dummy {
		t.Fatalf("HTTP/1.1 转换响应错误：%d %q", h1Resp.StatusCode, h1Body)
	}
	if got := h1Resp.Trailer.Get("X-Trailer"); got != dummy {
		t.Fatalf("HTTP/1.1 转换响应 trailer 未清洗：%q（全部 %v）", got, h1Resp.Trailer)
	}
}

func TestLocalH2ResponseCleaningSpecialStatuses(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-special-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2sp", Secret: secret, Dummy: dummy, Hosts: []string{"h2sp.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2sp.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Echo", secret)
		switch r.URL.Path {
		case "/head":
			w.Header().Set("Content-Length", "4")
			w.WriteHeader(200)
		case "/204":
			w.WriteHeader(204)
		case "/304":
			w.Header().Set("Content-Length", "9")
			w.WriteHeader(304)
		}
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	client := newProxyHTTPClient(t, proxyAddr, "h2sp.example.test", proxyRoots, true)

	do := func(method, path string, want int) {
		t.Helper()
		req, err := http.NewRequest(method, "https://h2sp.example.test"+path, nil)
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
		if resp.StatusCode != want || len(body) != 0 {
			t.Fatalf("%s %s 响应错误：%d %q", method, path, resp.StatusCode, body)
		}
		if resp.Header.Get("Content-Length") != "" {
			t.Fatalf("%s %s 清洗后不应有 Content-Length：%q", method, path, resp.Header.Get("Content-Length"))
		}
		if resp.Header.Get("X-Echo") != dummy {
			t.Fatalf("%s %s 响应头未清洗：%q", method, path, resp.Header.Get("X-Echo"))
		}
	}
	do("HEAD", "/head", 200)
	do("GET", "/204", 204)
	do("GET", "/304", 304)
}

func TestLocalH2ConcurrentStreamsIndependentReplacement(t *testing.T) {
	pki := newTestPKI(t)
	dummyA := mustDummy(t)
	dummyB := mustDummy(t)
	secretA := "concurrent-secret-a"
	secretB := "concurrent-secret-b"
	snap := mustSnapshot(t, 1,
		vault.Credential{Name: "a", Secret: secretA, Dummy: dummyA, Hosts: []string{"multi.example.test"}, CleanResponse: true},
		vault.Credential{Name: "b", Secret: secretB, Dummy: dummyB, Hosts: []string{"multi.example.test"}, CleanResponse: true},
	)
	upstream := startTLSHTTPUpstream(t, pki, []string{"multi.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(5 * time.Millisecond)
		_, _ = io.WriteString(w, "echo:"+r.Header.Get("X-Token"))
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	client := newProxyHTTPClient(t, proxyAddr, "multi.example.test", proxyRoots, true)

	const requests = 24
	var wg sync.WaitGroup
	errCh := make(chan error, requests)
	for i := 0; i < requests; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			token := dummyA
			secret := secretA
			if i%2 == 1 {
				token = dummyB
				secret = secretB
			}
			req, err := http.NewRequest("GET", fmt.Sprintf("https://multi.example.test/stream/%d", i), nil)
			if err != nil {
				errCh <- err
				return
			}
			req.Header.Set("X-Token", token)
			resp, err := client.Do(req)
			if err != nil {
				errCh <- err
				return
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				errCh <- err
				return
			}
			if resp.ProtoMajor != 2 || resp.StatusCode != 200 {
				errCh <- fmt.Errorf("响应协议或状态错误：%d %d", resp.ProtoMajor, resp.StatusCode)
				return
			}
			want := "echo:" + token
			if string(body) != want || strings.Contains(string(body), secret) {
				errCh <- fmt.Errorf("流 %d 响应隔离错误：%q 期望 %q", i, body, want)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}
