package proto

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"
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
	resp, err := client.Do(req)
	if err == nil {
		body, rerr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if rerr != nil {
			t.Fatalf("读取超大 HTTP/2 响应失败：%v", rerr)
		}
		if (resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge && resp.StatusCode != http.StatusBadRequest) ||
			len(body) != 0 || bytes.Contains(body, []byte("h2-huge-header-secret")) {
			t.Fatalf("超大 HTTP/2 请求头状态码 = %d body=%q", resp.StatusCode, body)
		}
	} else {
		var streamErr http2.StreamError
		var goAwayErr http2.GoAwayError
		msg := err.Error()
		isExpectedH2Err := errors.As(err, &streamErr) || errors.As(err, &goAwayErr) ||
			strings.Contains(msg, "ErrCode=COMPRESSION_ERROR") ||
			strings.Contains(msg, "ErrCode=ENHANCE_YOUR_CALM") ||
			strings.Contains(msg, "ErrCode=FRAME_SIZE_ERROR") ||
			strings.Contains(msg, "ErrCode=PROTOCOL_ERROR") ||
			strings.Contains(msg, "header list") ||
			strings.Contains(msg, "MAX_HEADER_LIST_SIZE")
		if !isExpectedH2Err {
			t.Fatalf("超大 HTTP/2 请求头触发了非预期的传输错误：%v", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 0 {
		t.Fatalf("超大 HTTP/2 请求头不应发往上游，命中 %d", hits)
	}
}

func sendRawH2Headers(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, headers [][2]string) (status string, resetCode *http2.ErrCode) {
	t.Helper()
	conn := dialProxyTLS(t, proxyAddr, sni, roots, []string{"h2"})
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	writeAllTest(t, conn, []byte(http2.ClientPreface))
	fr := http2.NewFramer(conn, conn)
	if err := fr.WriteSettings(); err != nil {
		t.Fatal(err)
	}
	var hbuf bytes.Buffer
	enc := hpack.NewEncoder(&hbuf)
	for _, kv := range headers {
		if err := enc.WriteField(hpack.HeaderField{Name: kv[0], Value: kv[1]}); err != nil {
			t.Fatal(err)
		}
	}
	if err := fr.WriteHeaders(http2.HeadersFrameParam{
		StreamID:      1,
		BlockFragment: hbuf.Bytes(),
		EndStream:     true,
		EndHeaders:    true,
	}); err != nil {
		t.Fatal(err)
	}
	dec := hpack.NewDecoder(4096, nil)
	for {
		f, err := fr.ReadFrame()
		if err != nil {
			t.Fatalf("读取 HTTP/2 帧失败：%v", err)
		}
		switch frame := f.(type) {
		case *http2.SettingsFrame:
			if !frame.IsAck() {
				if err := fr.WriteSettingsAck(); err != nil {
					t.Fatal(err)
				}
			}
		case *http2.RSTStreamFrame:
			if frame.StreamID == 1 {
				code := frame.ErrCode
				return "", &code
			}
		case *http2.GoAwayFrame:
			code := frame.ErrCode
			return "", &code
		case *http2.HeadersFrame:
			if frame.StreamID != 1 {
				continue
			}
			fields, err := dec.DecodeFull(frame.HeaderBlockFragment())
			if err != nil {
				t.Fatalf("解码响应 HEADERS 失败：%v", err)
			}
			for _, hf := range fields {
				if hf.Name == ":status" {
					return hf.Value, nil
				}
			}
			t.Fatalf("响应 HEADERS 缺少 :status：%v", fields)
		}
	}
}

func TestLocalH2RequestValidationRules(t *testing.T) {
	var hits atomic.Int32
	env := newTLSProxyEnv(t, []string{"h2val.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "h2val", Secret: "h2val-secret", Dummy: mustDummy(t), Hosts: []string{"h2val.example.test"}, CleanResponse: true})

	statusCases := []struct {
		name       string
		headers    [][2]string
		wantStatus string
	}{
		{
			name: "CONNECT rejected 400",
			headers: [][2]string{
				{":method", "CONNECT"},
				{":authority", "h2val.example.test:443"},
			},
			wantStatus: "400",
		},
		{
			name: "duplicate Host rejected 400",
			headers: [][2]string{
				{":method", "GET"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"host", "h2val.example.test"},
				{"host", "h2val.example.test"},
			},
			wantStatus: "400",
		},
		{
			name: "Host != :authority rejected 400",
			headers: [][2]string{
				{":method", "GET"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"host", "other.example.test"},
			},
			wantStatus: "400",
		},
		{
			name: "Expect non-100-continue rejected 417",
			headers: [][2]string{
				{":method", "POST"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"expect", "something-else"},
			},
			wantStatus: "417",
		},
		{
			name: "forbidden header connection rejected 400",
			headers: [][2]string{
				{":method", "GET"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"connection", "keep-alive"},
			},
			wantStatus: "400",
		},
		{
			name: "forbidden header upgrade rejected 400",
			headers: [][2]string{
				{":method", "GET"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"upgrade", "websocket"},
			},
			wantStatus: "400",
		},
		{
			name: "forbidden header transfer-encoding rejected 400",
			headers: [][2]string{
				{":method", "GET"},
				{":scheme", "https"},
				{":authority", "h2val.example.test"},
				{":path", "/"},
				{"transfer-encoding", "chunked"},
			},
			wantStatus: "400",
		},
	}
	for _, tc := range statusCases {
		t.Run(tc.name, func(t *testing.T) {
			status, resetCode := sendRawH2Headers(t, env.proxyAddr, "h2val.example.test", env.roots, tc.headers)
			if resetCode != nil || status != tc.wantStatus {
				t.Fatalf("%s: status=%q reset=%v, want status=%q", tc.name, status, resetCode, tc.wantStatus)
			}
		})
	}

	// Invalid :path without leading '/' is rejected at HTTP/2 frame layer with RST_STREAM(PROTOCOL_ERROR).
	t.Run("invalid :path rejected PROTOCOL_ERROR", func(t *testing.T) {
		status, resetCode := sendRawH2Headers(t, env.proxyAddr, "h2val.example.test", env.roots, [][2]string{
			{":method", "GET"},
			{":scheme", "https"},
			{":authority", "h2val.example.test"},
			{":path", "relative-no-slash"},
		})
		if resetCode == nil || *resetCode != http2.ErrCodeProtocol {
			t.Fatalf("invalid :path: status=%q reset=%v, want RST_STREAM(PROTOCOL_ERROR)", status, resetCode)
		}
		// Also verify validateH2Request directly rejects non-slash RequestURI with 400.
		badReq := &http.Request{
			ProtoMajor: 2,
			Method:     "GET",
			Host:       "h2val.example.test",
			RequestURI: "relative-no-slash",
			Header:     http.Header{},
		}
		if _, _, _, st := validateH2Request(badReq, "h2val.example.test"); st != http.StatusBadRequest {
			t.Fatalf("validateH2Request(relative :path) = %d, want 400", st)
		}
	})

	if hits.Load() != 0 {
		t.Fatalf("非法 HTTP/2 请求不应到达上游，命中数 = %d", hits.Load())
	}

	// validateH2Request rejects any surviving Expect header (including 100-continue if not consumed by http2.Server).
	expectReq := &http.Request{
		ProtoMajor: 2,
		Method:     "POST",
		Host:       "h2val.example.test",
		RequestURI: "/",
		Header:     http.Header{"Expect": []string{"100-continue"}},
	}
	if _, _, _, st := validateH2Request(expectReq, "h2val.example.test"); st != http.StatusExpectationFailed {
		t.Fatalf("validateH2Request(Expect: 100-continue) = %d, want 417", st)
	}
}

func TestLocalH2MidStreamCleaningAbortResetsStream(t *testing.T) {
	secret, dummy := "h2-abort-secret", mustDummy(t)
	env := newTLSProxyEnv(t, []string{"h2abort.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		// Write a valid gzip header + first sync-flushed block, then corrupt the remainder so decompression fails mid-stream.
		var validPrefix bytes.Buffer
		gw := gzip.NewWriter(&validPrefix)
		_, _ = gw.Write([]byte("chunk1 " + secret))
		_ = gw.Flush()
		_, _ = w.Write(validPrefix.Bytes())
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		_, _ = w.Write([]byte{0xff, 0xff, 0xff, 0xff, 0x00, 0x01, 0x02, 0x03})
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	}), vault.Credential{Name: "h2abort", Secret: secret, Dummy: dummy, Hosts: []string{"h2abort.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2abort.example.test", env.roots, true)
	req, err := http.NewRequest("GET", "https://h2abort.example.test/corrupt", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("headers failed unexpectedly: %v", err)
	}
	defer resp.Body.Close()
	body, rerr := io.ReadAll(resp.Body)
	if rerr == nil {
		t.Fatalf("清洗流中途出错应中断 HTTP/2 流，但读取成功：len=%d", len(body))
	}
	var streamErr http2.StreamError
	if !errors.As(rerr, &streamErr) {
		t.Fatalf("清洗流中途出错应返回 http2.StreamError，得到 %T: %v", rerr, rerr)
	}
	if bytes.Contains(body, []byte(secret)) {
		t.Fatalf("中断流中泄露了真实凭据：%q", body)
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

func TestLocalH2OptionsAsteriskAndCompressedRequestBody(t *testing.T) {
	t.Run("OPTIONS asterisk", func(t *testing.T) {
		secret, dummy := "h2-opt-secret", mustDummy(t)
		pki := newTestPKI(t)
		var mu sync.Mutex
		var gotMethod, gotURI, gotToken string
		// Use http2.Server directly so net/http.Server's globalOptionsHandler does not intercept OPTIONS *.
		ln, err := tls.Listen("tcp4", "127.0.0.1:0", &tls.Config{
			Certificates: []tls.Certificate{pki.leaf(t, "h2opt.example.test")},
			NextProtos:   []string{"h2"},
		})
		if err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		var connsMu sync.Mutex
		var conns []net.Conn
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				connsMu.Lock()
				conns = append(conns, c)
				connsMu.Unlock()
				wg.Add(1)
				go func(conn net.Conn) {
					defer wg.Done()
					defer conn.Close()
					tc := conn.(*tls.Conn)
					if err := tc.Handshake(); err != nil {
						return
					}
					(&http2.Server{}).ServeConn(tc, &http2.ServeConnOpts{
						BaseConfig: &http.Server{},
						Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
							mu.Lock()
							gotMethod, gotURI, gotToken = r.Method, r.RequestURI, r.Header.Get("X-Token")
							mu.Unlock()
							w.WriteHeader(200)
						}),
					})
				}(c)
			}
		}()

		srv, roots := newProxyForTest(t, pki, mustSnapshot(t, 1, vault.Credential{
			Name: "h2opt", Secret: secret, Dummy: dummy, Hosts: []string{"h2opt.example.test"},
		}), nil)
		t.Cleanup(func() {
			srv.CloseIdleConnections()
			_ = ln.Close()
			connsMu.Lock()
			for _, c := range conns {
				_ = c.Close()
			}
			connsMu.Unlock()
			wg.Wait()
		})
		proxyAddr := startProxyFront(t, srv, netip.MustParseAddrPort(ln.Addr().String()))

		status, resetCode := sendRawH2Headers(t, proxyAddr, "h2opt.example.test", roots, [][2]string{
			{":method", "OPTIONS"},
			{":scheme", "https"},
			{":authority", "h2opt.example.test"},
			{":path", "*"},
			{"x-token", dummy},
		})
		if resetCode != nil || status != "200" {
			t.Fatalf("H2 OPTIONS *: status=%q reset=%v, want 200", status, resetCode)
		}
		mu.Lock()
		defer mu.Unlock()
		if gotMethod != "OPTIONS" || gotURI != "*" || gotToken != secret {
			t.Fatalf("H2 OPTIONS * upstream = method:%q uri:%q token:%q", gotMethod, gotURI, gotToken)
		}
	})

	t.Run("Expect 100-continue sends 100 and replaces streamed body", func(t *testing.T) {
		secret, dummy := "h2-cont-secret", mustDummy(t)
		var mu sync.Mutex
		var gotBody, gotExpect string
		env := newTLSProxyEnv(t, []string{"h2cont.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			gotBody = string(b)
			gotExpect = r.Header.Get("Expect")
			mu.Unlock()
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "ok")
		}), vault.Credential{Name: "h2cont", Secret: secret, Dummy: dummy, Hosts: []string{"h2cont.example.test"}})

		conn := dialProxyTLS(t, env.proxyAddr, "h2cont.example.test", env.roots, []string{"h2"})
		defer conn.Close()
		if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		writeAllTest(t, conn, []byte(http2.ClientPreface))
		fr := http2.NewFramer(conn, conn)
		if err := fr.WriteSettings(); err != nil {
			t.Fatal(err)
		}
		var hbuf bytes.Buffer
		enc := hpack.NewEncoder(&hbuf)
		for _, kv := range [][2]string{
			{":method", "POST"},
			{":scheme", "https"},
			{":authority", "h2cont.example.test"},
			{":path", "/continue"},
			{"content-type", "text/plain"},
			{"expect", "100-continue"},
		} {
			if err := enc.WriteField(hpack.HeaderField{Name: kv[0], Value: kv[1]}); err != nil {
				t.Fatal(err)
			}
		}
		if err := fr.WriteHeaders(http2.HeadersFrameParam{
			StreamID:      1,
			BlockFragment: hbuf.Bytes(),
			EndStream:     false,
			EndHeaders:    true,
		}); err != nil {
			t.Fatal(err)
		}
		dec := hpack.NewDecoder(4096, nil)
		saw100 := false
		finalStatus := ""
		for finalStatus == "" {
			f, err := fr.ReadFrame()
			if err != nil {
				t.Fatalf("read H2 frame: %v", err)
			}
			switch frame := f.(type) {
			case *http2.SettingsFrame:
				if !frame.IsAck() {
					if err := fr.WriteSettingsAck(); err != nil {
						t.Fatal(err)
					}
				}
			case *http2.HeadersFrame:
				if frame.StreamID != 1 {
					continue
				}
				fields, err := dec.DecodeFull(frame.HeaderBlockFragment())
				if err != nil {
					t.Fatal(err)
				}
				for _, hf := range fields {
					if hf.Name == ":status" {
						if hf.Value == "100" {
							saw100 = true
							if err := fr.WriteData(1, true, []byte("payload="+dummy)); err != nil {
								t.Fatal(err)
							}
						} else {
							finalStatus = hf.Value
						}
					}
				}
			case *http2.RSTStreamFrame:
				if frame.StreamID == 1 {
					t.Fatalf("unexpected RST_STREAM(%v) on Expect: 100-continue", frame.ErrCode)
				}
			}
		}
		if !saw100 || finalStatus != "200" {
			t.Fatalf("H2 Expect 100-continue: saw100=%v finalStatus=%q", saw100, finalStatus)
		}
		mu.Lock()
		defer mu.Unlock()
		if gotBody != "payload="+secret || gotExpect != "" {
			t.Fatalf("H2 Expect 100-continue upstream: body=%q expect=%q", gotBody, gotExpect)
		}
	})

	t.Run("gzip compressed request body streaming replacement", func(t *testing.T) {
		secret, dummy := "h2-gzip-req-secret", mustDummy(t)
		payload := compressData(t, "gzip", []byte("h2-prefix "+dummy+" h2-suffix"))
		type seenReq struct {
			body, encoding string
			hasMD5, hasDig bool
		}
		var mu sync.Mutex
		var seen seenReq
		handlerEntered := make(chan struct{}, 1)
		env := newTLSProxyEnv(t, []string{"h2gz.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case handlerEntered <- struct{}{}:
			default:
			}
			raw, _ := io.ReadAll(r.Body)
			gr, err := gzip.NewReader(bytes.NewReader(raw))
			if err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
			decoded, _ := io.ReadAll(gr)
			_ = gr.Close()
			mu.Lock()
			seen = seenReq{
				body:     string(decoded),
				encoding: r.Header.Get("Content-Encoding"),
				hasMD5:   r.Header.Get("Content-MD5") != "",
				hasDig:   r.Header.Get("Content-Digest") != "",
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "text/plain")
			_, _ = io.WriteString(w, "ack "+secret)
		}), vault.Credential{Name: "h2gz", Secret: secret, Dummy: dummy, Hosts: []string{"h2gz.example.test"}, CleanResponse: true})

		client := newProxyHTTPClient(t, env.proxyAddr, "h2gz.example.test", env.roots, true)
		pr, pw := io.Pipe()
		req, err := http.NewRequest("POST", "https://h2gz.example.test/gz", pr)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "text/plain")
		req.Header.Set("Content-Encoding", "gzip")
		req.Header.Set("Content-MD5", "abc")
		req.Header.Set("Content-Digest", "sha-256=:abc:")
		writeErrCh := make(chan error, 1)
		go func() {
			half := len(payload) / 2
			if _, err := pw.Write(payload[:half]); err != nil {
				writeErrCh <- err
				_ = pw.CloseWithError(err)
				return
			}
			select {
			case <-handlerEntered:
			case <-time.After(3 * time.Second):
				writeErrCh <- errors.New("upstream handler did not start streaming gzip body")
				_ = pw.Close()
				return
			}
			if _, err := pw.Write(payload[half:]); err != nil {
				writeErrCh <- err
				_ = pw.CloseWithError(err)
				return
			}
			writeErrCh <- pw.Close()
		}()
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("H2 gzip POST failed: %v", err)
		}
		respBody, rerr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if werr := <-writeErrCh; werr != nil {
			t.Fatalf("H2 gzip writer failed: %v", werr)
		}
		if rerr != nil || resp.ProtoMajor != 2 || resp.StatusCode != 200 || string(respBody) != "ack "+dummy {
			t.Fatalf("H2 gzip response = proto:%d status:%d body:%q err:%v", resp.ProtoMajor, resp.StatusCode, respBody, rerr)
		}
		mu.Lock()
		got := seen
		mu.Unlock()
		if got.encoding != "gzip" || got.body != "h2-prefix "+secret+" h2-suffix" || got.hasMD5 || got.hasDig {
			t.Fatalf("H2 gzip upstream mismatch: %+v", got)
		}
	})
}
