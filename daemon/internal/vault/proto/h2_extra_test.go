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
	secret, dummy := "h2-large-secret-value", mustDummy(t)
	prefix, suffix := strings.Repeat("u", 300*1024), strings.Repeat("v", 50*1024)
	respPrefix, respSuffix := strings.Repeat("r", 280*1024), strings.Repeat("s", 20*1024)

	var mu sync.Mutex
	var upstreamBody string
	env := newTLSProxyEnv(t, []string{"h2big.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		upstreamBody = string(b)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, respPrefix+secret+respSuffix)
	}), vault.Credential{Name: "h2big", Secret: secret, Dummy: dummy, Hosts: []string{"h2big.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2big.example.test", env.roots, true)
	resp, body := doHTTPReq(t, client, "POST", "https://h2big.example.test/upload",
		map[string]string{"Content-Type": "text/plain", "X-Token": dummy}, strings.NewReader(prefix+dummy+suffix))
	if resp.StatusCode != 200 || resp.ProtoMajor != 2 || resp.Header.Get("Content-Length") != "" ||
		string(body) != respPrefix+dummy+respSuffix || strings.Contains(string(body), secret) {
		t.Fatalf("HTTP/2 大响应错误：status=%d proto=%d len=%d cl=%q", resp.StatusCode, resp.ProtoMajor, len(body), resp.Header.Get("Content-Length"))
	}
	mu.Lock()
	got := upstreamBody
	mu.Unlock()
	if got != prefix+secret+suffix || strings.Contains(got, dummy) {
		t.Fatalf("HTTP/2 大请求体替换不完整：len=%d", len(got))
	}
}

func TestLocalH2SSEStreamingBeforeEnd(t *testing.T) {
	secret, dummy := "h2-sse-secret", mustDummy(t)
	release := make(chan struct{})
	var once sync.Once
	releaseStream := func() { once.Do(func() { close(release) }) }
	defer releaseStream()
	env := newTLSProxyEnv(t, []string{"h2sse.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "data: h2first "+secret+"\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: h2second "+secret+"\n\n")
		w.(http.Flusher).Flush()
	}), vault.Credential{Name: "h2sse", Secret: secret, Dummy: dummy, Hosts: []string{"h2sse.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2sse.example.test", env.roots, true)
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
	lineCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		if line, err := br.ReadString('\n'); err != nil {
			errCh <- err
		} else {
			lineCh <- line
		}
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
	if err != nil || !strings.HasPrefix(string(rest), "\ndata: h2second "+dummy+"\n\n") {
		t.Fatalf("HTTP/2 SSE 后续事件 = %q err=%v", rest, err)
	}
}

func TestLocalH2OversizedHeaderRejected(t *testing.T) {
	var hits int
	var mu sync.Mutex
	env := newTLSProxyEnv(t, []string{"h2huge.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "h2big", Secret: "h2-huge-header-secret", Dummy: mustDummy(t), Hosts: []string{"h2huge.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2huge.example.test", env.roots, true)
	req, _ := http.NewRequest("GET", "https://h2huge.example.test/", nil)
	req.Header.Set("X-Big", strings.Repeat("a", 70*1024))
	if resp, err := client.Do(req); err == nil {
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
	secret, dummy := "h2-trailer-secret", mustDummy(t)
	env := newTLSProxyEnv(t, []string{"trail.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Trailer", "X-Trailer")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "body "+secret)
		w.(http.Flusher).Flush()
		w.Header().Set("X-Trailer", secret)
	}), vault.Credential{Name: "h2tr", Secret: secret, Dummy: dummy, Hosts: []string{"trail.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "trail.example.test", env.roots, true)
	resp, body := doHTTPReq(t, client, "GET", "https://trail.example.test/", map[string]string{"X-Token": dummy}, nil)
	if resp.StatusCode != 200 || string(body) != "body "+dummy || resp.Trailer.Get("X-Trailer") != dummy {
		t.Fatalf("HTTP/2 响应错误：status=%d body=%q trailer=%v", resp.StatusCode, body, resp.Trailer)
	}
	h1Resp, h1Body := sendTLSReq(t, env.proxyAddr, "trail.example.test", env.roots, "GET",
		"GET / HTTP/1.1\r\nHost: trail.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if h1Resp.StatusCode != 200 || string(h1Body) != "body "+dummy || h1Resp.Trailer.Get("X-Trailer") != dummy {
		t.Fatalf("HTTP/1.1 转换响应错误：status=%d body=%q trailer=%v", h1Resp.StatusCode, h1Body, h1Resp.Trailer)
	}
}

func TestLocalH2ResponseCleaningSpecialStatuses(t *testing.T) {
	secret, dummy := "h2-special-secret", mustDummy(t)
	env := newTLSProxyEnv(t, []string{"h2sp.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
	}), vault.Credential{Name: "h2sp", Secret: secret, Dummy: dummy, Hosts: []string{"h2sp.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2sp.example.test", env.roots, true)
	for _, tc := range []struct {
		method, path string
		want         int
	}{{"HEAD", "/head", 200}, {"GET", "/204", 204}, {"GET", "/304", 304}} {
		resp, body := doHTTPReq(t, client, tc.method, "https://h2sp.example.test"+tc.path, map[string]string{"X-Token": dummy}, nil)
		if resp.StatusCode != tc.want || len(body) != 0 || resp.Header.Get("Content-Length") != "" || resp.Header.Get("X-Echo") != dummy {
			t.Fatalf("%s %s 响应错误：status=%d body=%q cl=%q echo=%q", tc.method, tc.path, resp.StatusCode, body, resp.Header.Get("Content-Length"), resp.Header.Get("X-Echo"))
		}
	}
}

func TestLocalH2ConcurrentStreamsIndependentReplacement(t *testing.T) {
	dummyA, dummyB := mustDummy(t), mustDummy(t)
	secretA, secretB := "concurrent-secret-a", "concurrent-secret-b"
	env := newTLSProxyEnv(t, []string{"multi.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(5 * time.Millisecond)
		_, _ = io.WriteString(w, "echo:"+r.Header.Get("X-Token"))
	}),
		vault.Credential{Name: "a", Secret: secretA, Dummy: dummyA, Hosts: []string{"multi.example.test"}, CleanResponse: true},
		vault.Credential{Name: "b", Secret: secretB, Dummy: dummyB, Hosts: []string{"multi.example.test"}, CleanResponse: true},
	)
	client := newProxyHTTPClient(t, env.proxyAddr, "multi.example.test", env.roots, true)

	const requests = 24
	var wg sync.WaitGroup
	errCh := make(chan error, requests)
	for i := range requests {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			token, secret := dummyA, secretA
			if i%2 == 1 {
				token, secret = dummyB, secretB
			}
			req, _ := http.NewRequest("GET", fmt.Sprintf("https://multi.example.test/stream/%d", i), nil)
			req.Header.Set("X-Token", token)
			resp, err := client.Do(req)
			if err != nil {
				errCh <- err
				return
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil || resp.ProtoMajor != 2 || resp.StatusCode != 200 || string(body) != "echo:"+token || strings.Contains(string(body), secret) {
				errCh <- fmt.Errorf("流 %d 隔离错误：err=%v proto=%d status=%d body=%q", i, err, resp.ProtoMajor, resp.StatusCode, body)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}
