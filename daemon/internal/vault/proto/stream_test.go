package proto

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func compressGzip(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func compressZlib(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func compressRawFlate(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := flate.NewWriter(&buf, flate.DefaultCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestLocalRequestBodyCompressionAndStreaming(t *testing.T) {
	cases := []struct {
		name     string
		encoding string
		encode   func(*testing.T, []byte) []byte
	}{
		{"gzip", "gzip", compressGzip},
		{"deflate-zlib", "deflate", compressZlib},
		{"deflate-raw", "deflate", compressRawFlate},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pki := newTestPKI(t)
			secret := "compress-secret-" + tc.name
			dummy := mustDummy(t)
			cred := vault.Credential{Name: "comp", Secret: secret, Dummy: dummy, Hosts: []string{"comp.example.test"}, ApplyToHTTP: true}
			snap := mustSnapshot(t, 1, cred)
			payload := tc.encode(t, []byte("hello "+dummy+" world"))

			type seenInfo struct {
				body            string
				contentEncoding string
				chunked         bool
				hasCL           bool
				hasMD5          bool
				hasDigest       bool
			}
			var mu sync.Mutex
			var seen seenInfo
			upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				var decoded []byte
				switch r.Header.Get("Content-Encoding") {
				case "gzip":
					gr, err := gzip.NewReader(bytes.NewReader(raw))
					if err != nil {
						http.Error(w, err.Error(), 500)
						return
					}
					decoded, _ = io.ReadAll(gr)
				case "deflate":
					zr, err := zlib.NewReader(bytes.NewReader(raw))
					if err == nil {
						decoded, _ = io.ReadAll(zr)
					} else {
						fr := flate.NewReader(bytes.NewReader(raw))
						decoded, _ = io.ReadAll(fr)
					}
				default:
					decoded = raw
				}
				mu.Lock()
				seen = seenInfo{
					body:            string(decoded),
					contentEncoding: r.Header.Get("Content-Encoding"),
					chunked:         len(r.TransferEncoding) > 0,
					hasCL:           r.Header.Get("Content-Length") != "",
					hasMD5:          r.Header.Get("Content-MD5") != "",
					hasDigest:       r.Header.Get("Content-Digest") != "",
				}
				mu.Unlock()
				w.WriteHeader(200)
				_, _ = w.Write([]byte("ok"))
			}))
			srv, _ := newProxyForTest(t, pki, snap, nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			conn := dialProxyPlain(t, proxyAddr)
			req := fmt.Sprintf("POST /upload HTTP/1.1\r\nHost: comp.example.test\r\nContent-Type: text/plain\r\nContent-Encoding: %s\r\nContent-Length: %d\r\nContent-MD5: abc\r\nContent-Digest: sha-256=:abc:\r\nConnection: close\r\n\r\n", tc.encoding, len(payload))
			writeAllTest(t, conn, []byte(req))
			half := len(payload) / 2
			writeAllTest(t, conn, payload[:half])
			time.Sleep(5 * time.Millisecond)
			writeAllTest(t, conn, payload[half:])

			br := bufio.NewReader(conn)
			resp, respBody := readHTTPResponseRaw(t, br, "POST")
			if resp.StatusCode != 200 || string(respBody) != "ok" {
				t.Fatalf("代理响应错误：%d %q", resp.StatusCode, respBody)
			}
			mu.Lock()
			got := seen
			mu.Unlock()
			if got.contentEncoding != tc.encoding {
				t.Fatalf("上游 Content-Encoding = %q，期望 %q", got.contentEncoding, tc.encoding)
			}
			wantBody := "hello " + secret + " world"
			if got.body != wantBody {
				t.Fatalf("上游解压后正文 = %q，期望 %q", got.body, wantBody)
			}
			if got.hasCL || got.hasMD5 || got.hasDigest {
				t.Fatalf("流式重编码请求不应保留长度或摘要头：cl=%v md5=%v digest=%v", got.hasCL, got.hasMD5, got.hasDigest)
			}
			if !got.chunked {
				t.Fatal("HTTP/1.1 流式重编码请求应使用 chunked")
			}
		})
	}
}

func TestLocalLargeRequestBodyStreamingAcrossChunks(t *testing.T) {
	pki := newTestPKI(t)
	secret := "large-stream-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "large", Secret: secret, Dummy: dummy, Hosts: []string{"large.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	// Place the placeholder across a 32 KiB boundary to exercise tail retention.
	prefix := strings.Repeat("a", 32*1024-10)
	suffix := strings.Repeat("b", 300*1024)
	wantBody := prefix + secret + suffix
	reqBody := prefix + dummy + suffix

	var mu sync.Mutex
	var upstreamBody string
	var upstreamCL int64
	var upstreamChunked bool
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		upstreamBody = string(b)
		upstreamCL = r.ContentLength
		upstreamChunked = len(r.TransferEncoding) > 0
		mu.Unlock()
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "done "+secret)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	req := fmt.Sprintf("POST /big HTTP/1.1\r\nHost: large.example.test\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", len(reqBody))
	writeAllTest(t, conn, []byte(req))
	go func() {
		// Split across multiple network writes.
		chunk := 10 * 1024
		for off := 0; off < len(reqBody); off += chunk {
			end := off + chunk
			if end > len(reqBody) {
				end = len(reqBody)
			}
			_, _ = conn.Write([]byte(reqBody[off:end]))
			time.Sleep(1 * time.Millisecond)
		}
	}()
	// Wait a bit for writes before reading response.
	time.Sleep(20 * time.Millisecond)
	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 || string(respBody) != "done "+dummy {
		t.Fatalf("代理响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	gotBody := upstreamBody
	gotCL := upstreamCL
	gotChunked := upstreamChunked
	mu.Unlock()
	if gotBody != wantBody {
		t.Fatalf("大正文长度或内容不匹配：got %d want %d", len(gotBody), len(wantBody))
	}
	if gotCL != -1 || !gotChunked {
		t.Fatalf("大正文应改为 chunked 传输：CL=%d chunked=%v", gotCL, gotChunked)
	}
}

func TestLocalChunkedRequestTrailersAndResponseCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "chunk-secret-42"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "chunk", Secret: secret, Dummy: dummy, Hosts: []string{"chunk.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var gotBody, gotTrailer string
	var gotChunked bool
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody = string(b)
		gotTrailer = r.Trailer.Get("X-Trailer")
		gotChunked = len(r.TransferEncoding) > 0 && r.TransferEncoding[0] == "chunked"
		mu.Unlock()
		w.Header().Set("Trailer", "X-Resp-Trailer")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "chunk-body-"+secret)
		w.(http.Flusher).Flush()
		w.Header().Set("X-Resp-Trailer", secret)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	head := "POST /chunk HTTP/1.1\r\nHost: chunk.example.test\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n"
	writeAllTest(t, conn, []byte(head))
	part1 := dummy[:12]
	part2 := dummy[12:]
	chunks := []string{
		"hello " + part1,
		part2 + " tail",
	}
	for _, ch := range chunks {
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n", len(ch), ch)))
		time.Sleep(2 * time.Millisecond)
	}
	trailerLine := "X-Trailer: " + dummy + "\r\n"
	writeAllTest(t, conn, []byte("0\r\n"+trailerLine+"\r\n"))

	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	if string(respBody) != "chunk-body-"+dummy {
		t.Fatalf("响应正文 = %q", respBody)
	}
	if got := resp.Trailer.Get("X-Resp-Trailer"); got != dummy {
		t.Fatalf("响应 trailer 未清洗：%q", got)
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("响应应为 chunked：%v", resp.TransferEncoding)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotBody != "hello "+secret+" tail" {
		t.Fatalf("上游请求正文 = %q", gotBody)
	}
	if gotTrailer != secret {
		t.Fatalf("上游请求 trailer = %q，期望 %q", gotTrailer, secret)
	}
	if !gotChunked {
		t.Fatal("上游请求应为 chunked")
	}
}

func TestLocalExpectContinue(t *testing.T) {
	pki := newTestPKI(t)
	secret := "continue-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "cont", Secret: secret, Dummy: dummy, Hosts: []string{"cont.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	var gotBody string
	var mu sync.Mutex
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody = string(b)
		mu.Unlock()
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	body := "expect " + dummy
	headers := fmt.Sprintf("POST /continue HTTP/1.1\r\nHost: cont.example.test\r\nContent-Type: text/plain\r\nExpect: 100-continue\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", len(body))
	writeAllTest(t, conn, []byte(headers))
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil || line != "HTTP/1.1 100 Continue\r\n" {
		t.Fatalf("未收到 100 Continue：%q err=%v", line, err)
	}
	blank, err := br.ReadString('\n')
	if err != nil || blank != "\r\n" {
		t.Fatalf("100 Continue 结束行错误：%q err=%v", blank, err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	writeAllTest(t, conn, []byte(body))
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 || string(respBody) != "ok" {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	if gotBody != "expect "+secret {
		t.Fatalf("上游正文 = %q", gotBody)
	}
	mu.Unlock()
}

func TestLocalSSEStreamingBeforeEnd(t *testing.T) {
	pki := newTestPKI(t)
	secret := "sse-secret-value"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "sse", Secret: secret, Dummy: dummy, Hosts: []string{"sse.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseStream := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseStream()
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "data: first "+secret+"\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: second "+secret+"\n\n")
		w.(http.Flusher).Flush()
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	defer conn.Close()
	writeAllTest(t, conn, []byte("GET /events HTTP/1.1\r\nHost: sse.example.test\r\nX-Token: "+dummy+"\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	bodyReader := bufio.NewReader(resp.Body)
	event, err := bodyReader.ReadString('\n')
	if err != nil || event != "data: first "+dummy+"\n" {
		t.Fatalf("未在流结束前收到首个 SSE 事件：%q err=%v", event, err)
	}
	blank, err := bodyReader.ReadString('\n')
	if err != nil || blank != "\n" {
		t.Fatalf("首个 SSE 事件结束行错误：%q err=%v", blank, err)
	}
	releaseStream()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	rest, err := io.ReadAll(bodyReader)
	if err != nil {
		t.Fatal(err)
	}
	if string(rest) != "data: second "+dummy+"\n\n" {
		t.Fatalf("第二个 SSE 事件 = %q", rest)
	}
}

func TestLocalBodyPassThroughWhenNotScanned(t *testing.T) {
	for _, tc := range []struct {
		name        string
		contentType string
		placements  []string
		wantHeader  bool
	}{
		{name: "unsupported-content-type", contentType: "application/octet-stream", placements: nil, wantHeader: true},
		{name: "body-placement-denied", contentType: "text/plain", placements: []string{"header:X-Token"}, wantHeader: true},
		{name: "header-placement-denied", contentType: "text/plain", placements: []string{"query:q"}, wantHeader: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pki := newTestPKI(t)
			secret := "passthrough-secret"
			dummy := mustDummy(t)
			cred := vault.Credential{
				Name: "pass", Secret: secret, Dummy: dummy,
				Hosts: []string{"pass.example.test"}, Placements: tc.placements, ApplyToHTTP: true,
			}
			snap := mustSnapshot(t, 1, cred)
			var mu sync.Mutex
			var gotBody string
			var gotCL int64
			var gotHeader string
			upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				gotBody = string(b)
				gotCL = r.ContentLength
				gotHeader = r.Header.Get("X-Token")
				mu.Unlock()
				w.WriteHeader(200)
				_, _ = io.WriteString(w, "ok")
			}))
			srv, _ := newProxyForTest(t, pki, snap, nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			body := "raw " + dummy + " body"
			conn := dialProxyPlain(t, proxyAddr)
			req := fmt.Sprintf("POST /raw HTTP/1.1\r\nHost: pass.example.test\r\nX-Token: %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", dummy, tc.contentType, len(body), body)
			writeAllTest(t, conn, []byte(req))
			br := bufio.NewReader(conn)
			resp, respBody := readHTTPResponseRaw(t, br, "POST")
			if resp.StatusCode != 200 || string(respBody) != "ok" {
				t.Fatalf("响应错误：%d %q", resp.StatusCode, respBody)
			}
			mu.Lock()
			defer mu.Unlock()
			if gotBody != body {
				t.Fatalf("正文不应被扫描替换：%q", gotBody)
			}
			if gotCL != int64(len(body)) {
				t.Fatalf("Content-Length 应保持原值：%d", gotCL)
			}
			if tc.wantHeader {
				if gotHeader != secret {
					t.Fatalf("header 应替换：%q", gotHeader)
				}
			} else if gotHeader != dummy {
				t.Fatalf("header 不应替换：%q", gotHeader)
			}
		})
	}
}

func TestLocalEarlyResponseStreamingBodyCleaning(t *testing.T) {
	t.Run("h1-body-only-early-response", func(t *testing.T) {
		pki := newTestPKI(t)
		secret := "early-h1-body-secret-1234567890"
		dummy := mustDummy(t)
		cred := vault.Credential{Name: "early1", Secret: secret, Dummy: dummy, Hosts: []string{"early.example.test"}, ApplyToHTTP: true}
		snap := mustSnapshot(t, 1, cred)

		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len("echo:")+len(secret)))
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			b, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(b), secret) {
				t.Errorf("上游未收到替换后的正文：%q", string(b))
			}
			_, _ = io.WriteString(w, "echo:"+secret)
		}))
		srv, _ := newProxyForTest(t, pki, snap, nil)
		proxyAddr := startProxyFront(t, srv, upstream.addr)

		conn := dialProxyPlain(t, proxyAddr)
		reqHead := "POST /early HTTP/1.1\r\nHost: early.example.test\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(reqHead))
		firstChunk := "prefix-"
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n", len(firstChunk), firstChunk)))
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		secondChunk := dummy + "-tail"
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n0\r\n\r\n", len(secondChunk), secondChunk)))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatalf("读取响应正文失败：%v", err)
		}
		if strings.Contains(string(respBody), secret) || string(respBody) != "echo:"+dummy {
			t.Fatalf("提前响应未清洗后续替换的凭据：%q", string(respBody))
		}
	})

	t.Run("h1-header-plus-second-cred-in-body", func(t *testing.T) {
		pki := newTestPKI(t)
		secA := "sec-a-short"
		dumA := mustDummy(t)
		secB := "sec-b-much-longer-secret-value-for-boundary-check"
		dumB := mustDummy(t)
		snap := mustSnapshot(t, 1,
			vault.Credential{Name: "a", Secret: secA, Dummy: dumA, Hosts: []string{"multi.example.test"}, ApplyToHTTP: true},
			vault.Credential{Name: "b", Secret: secB, Dummy: dumB, Hosts: []string{"multi.example.test"}, ApplyToHTTP: true},
		)

		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "a="+secA+"|")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.ReadAll(r.Body)
			_, _ = io.WriteString(w, "b="+secB)
		}))
		srv, _ := newProxyForTest(t, pki, snap, nil)
		proxyAddr := startProxyFront(t, srv, upstream.addr)

		conn := dialProxyPlain(t, proxyAddr)
		reqHead := fmt.Sprintf("POST /multi HTTP/1.1\r\nHost: multi.example.test\r\nX-A: %s\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n", dumA)
		writeAllTest(t, conn, []byte(reqHead))
		writeAllTest(t, conn, []byte("5\r\nhello\r\n"))
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n0\r\n\r\n", len(dumB), dumB)))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatalf("读取响应正文失败：%v", err)
		}
		if strings.Contains(string(respBody), secA) || strings.Contains(string(respBody), secB) {
			t.Fatalf("多凭据流式清洗遗漏：%q", string(respBody))
		}
		if string(respBody) != "a="+dumA+"|b="+dumB {
			t.Fatalf("清洗结果不符：%q", string(respBody))
		}
	})

	t.Run("h1-gzip-body-and-trailer-early-response", func(t *testing.T) {
		pki := newTestPKI(t)
		secBody := "early-gzip-secret"
		dumBody := mustDummy(t)
		secTrailer := "early-trailer-secret"
		dumTrailer := mustDummy(t)
		snap := mustSnapshot(t, 1,
			vault.Credential{Name: "gz", Secret: secBody, Dummy: dumBody, Hosts: []string{"gz.example.test"}, ApplyToHTTP: true},
			vault.Credential{Name: "tr", Secret: secTrailer, Dummy: dumTrailer, Hosts: []string{"gz.example.test"}, ApplyToHTTP: true},
		)

		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.ReadAll(r.Body)
			_, _ = io.WriteString(w, "got="+secBody+"|tr="+r.Trailer.Get("X-Tr")+"|"+secTrailer)
		}))
		srv, _ := newProxyForTest(t, pki, snap, nil)
		proxyAddr := startProxyFront(t, srv, upstream.addr)

		gzPayload := compressGzip(t, []byte("body="+dumBody))
		conn := dialProxyPlain(t, proxyAddr)
		reqHead := "POST /gz HTTP/1.1\r\nHost: gz.example.test\r\nContent-Type: text/plain\r\nContent-Encoding: gzip\r\nTrailer: X-Tr\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(reqHead))
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n", len(gzPayload[:4]))))
		writeAllTest(t, conn, gzPayload[:4])
		writeAllTest(t, conn, []byte("\r\n"))

		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		rest := gzPayload[4:]
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n", len(rest))))
		writeAllTest(t, conn, rest)
		writeAllTest(t, conn, []byte("\r\n0\r\nX-Tr: "+dumTrailer+"\r\n\r\n"))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatalf("读取响应正文失败：%v", err)
		}
		if strings.Contains(string(respBody), secBody) || strings.Contains(string(respBody), secTrailer) {
			t.Fatalf("gzip 或 trailer 凭据未清洗：%q", string(respBody))
		}
		if string(respBody) != "got="+dumBody+"|tr="+dumTrailer+"|"+dumTrailer {
			t.Fatalf("清洗结果不符：%q", string(respBody))
		}
	})

	t.Run("h1-unsupported-br-returns-502", func(t *testing.T) {
		pki := newTestPKI(t)
		secret := "early-br-secret"
		dummy := mustDummy(t)
		cred := vault.Credential{Name: "br", Secret: secret, Dummy: dummy, Hosts: []string{"br.example.test"}, ApplyToHTTP: true}
		snap := mustSnapshot(t, 1, cred)

		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Encoding", "br")
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "raw-br-"+secret)
		}))
		srv, _ := newProxyForTest(t, pki, snap, nil)
		proxyAddr := startProxyFront(t, srv, upstream.addr)

		conn := dialProxyPlain(t, proxyAddr)
		reqHead := "POST /br HTTP/1.1\r\nHost: br.example.test\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(reqHead))
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n0\r\n\r\n", len(dummy), dummy)))
		br := bufio.NewReader(conn)
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("不支持压缩编码应返回 502，实际 %d：%q", resp.StatusCode, string(respBody))
		}
	})
}

func TestLocalH2EarlyResponseStreamingBodyCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "early-h2-secret-value-123456"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2early", Secret: secret, Dummy: dummy, Hosts: []string{"h2early.example.test"}}
	snap := mustSnapshot(t, 1, cred)

	upstream := startTLSHTTPUpstream(t, pki, []string{"h2early.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		_, _ = io.ReadAll(r.Body)
		_, _ = io.WriteString(w, "h2echo="+secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	client := newProxyHTTPClient(t, proxyAddr, "h2early.example.test", proxyRoots, true)
	pr, pw := io.Pipe()
	go func() {
		_, _ = io.WriteString(pw, "head-")
		time.Sleep(30 * time.Millisecond)
		_, _ = io.WriteString(pw, dummy)
		_ = pw.Close()
	}()
	req, err := http.NewRequest("POST", "https://h2early.example.test/early", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "text/plain")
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
	if strings.Contains(string(body), secret) || string(body) != "h2echo="+dummy {
		t.Fatalf("HTTP/2 提前响应未清洗：%q", string(body))
	}
}

func TestLocalH1KeepAliveSingleReaderAndUpgrade(t *testing.T) {
	pki := newTestPKI(t)
	secret := "keepalive-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "ka", Secret: secret, Dummy: dummy, Hosts: []string{"ka.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", 500)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			_ = rw.Flush()
			buf := make([]byte, 64)
			n, _ := rw.Read(buf)
			if n > 0 {
				_, _ = rw.WriteString("ws:" + string(buf[:n]))
				_ = rw.Flush()
			}
			return
		}
		b, _ := io.ReadAll(r.Body)
		_, _ = io.WriteString(w, "ok:"+string(b))
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	br := bufio.NewReader(conn)
	const count = 200
	for i := 0; i < count; i++ {
		body := fmt.Sprintf("req-%d-%s", i, dummy)
		req := fmt.Sprintf("POST /ka HTTP/1.1\r\nHost: ka.example.test\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
		writeAllTest(t, conn, []byte(req))
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != 200 || string(respBody) != fmt.Sprintf("ok:req-%d-%s", i, dummy) {
			t.Fatalf("第 %d 次 keep-alive 响应错误：%d %q", i, resp.StatusCode, respBody)
		}
	}

	// Send upgrade request followed immediately by tunnel bytes in the same write.
	upgReq := "GET /ws HTTP/1.1\r\nHost: ka.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\npipelined-ws"
	writeAllTest(t, conn, []byte(upgReq))
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		t.Fatalf("读取 101 响应失败：%v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("预期 101，实际 %d", resp.StatusCode)
	}
	out := make([]byte, len("ws:pipelined-ws"))
	if _, err := io.ReadFull(br, out); err != nil {
		t.Fatalf("读取升级隧道数据失败：%v", err)
	}
	if string(out) != "ws:pipelined-ws" {
		t.Fatalf("升级隧道预读字节丢失：%q", string(out))
	}
}

func TestLocalDeflateResponseCleaningPreservesTrailers(t *testing.T) {
	pki := newTestPKI(t)
	secret := "deflate-trailer-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name:        "deflate-tr",
		Secret:      secret,
		Dummy:       dummy,
		Hosts:       []string{"deftrail.example.test"},
		ApplyToHTTP: true,
	}
	snap := mustSnapshot(t, 1, cred)

	compress := func(raw bool, data []byte) []byte {
		var buf bytes.Buffer
		if raw {
			w, err := flate.NewWriter(&buf, flate.DefaultCompression)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = w.Write(data)
			_ = w.Close()
		} else {
			w := zlib.NewWriter(&buf)
			_, _ = w.Write(data)
			_ = w.Close()
		}
		return buf.Bytes()
	}

	for _, raw := range []bool{false, true} {
		for _, useH2 := range []bool{false, true} {
			name := fmt.Sprintf("raw=%v/h2=%v", raw, useH2)
			t.Run(name, func(t *testing.T) {
				nextProtos := []string{"http/1.1"}
				if useH2 {
					nextProtos = []string{"h2"}
				}
				upstream := startTLSHTTPUpstream(t, pki, []string{"deftrail.example.test"}, nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.Copy(io.Discard, r.Body)
					w.Header().Set("Content-Encoding", "deflate")
					w.Header().Set("Content-Type", "text/plain")
					w.Header().Set("Trailer", "X-Resp-Trailer")
					w.WriteHeader(200)
					_, _ = w.Write(compress(raw, []byte("body-"+secret)))
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
					time.Sleep(10 * time.Millisecond)
					w.Header().Set("X-Resp-Trailer", "trailer-"+secret)
				}))
				srv, roots := newProxyForTest(t, pki, snap, nil)
				proxyAddr := startProxyFront(t, srv, upstream.addr)
				client := newProxyHTTPClient(t, proxyAddr, "deftrail.example.test", roots, useH2)

				req, err := http.NewRequest("GET", "https://deftrail.example.test/data", nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("X-Token", dummy)
				req.Header.Set("Accept-Encoding", "deflate")
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("请求失败：%v", err)
				}
				defer resp.Body.Close()
				compressedBody, err := io.ReadAll(resp.Body)
				if err != nil {
					t.Fatalf("读取响应正文失败：%v", err)
				}
				var plain []byte
				if raw {
					fr := flate.NewReader(bytes.NewReader(compressedBody))
					plain, err = io.ReadAll(fr)
					_ = fr.Close()
				} else {
					zr, zerr := zlib.NewReader(bytes.NewReader(compressedBody))
					if zerr != nil {
						t.Fatalf("zlib 打开响应失败：%v", zerr)
					}
					plain, err = io.ReadAll(zr)
					_ = zr.Close()
				}
				if err != nil {
					t.Fatalf("解压响应正文失败：%v", err)
				}
				if string(plain) != "body-"+dummy {
					t.Fatalf("清洗后响应正文 = %q，期望 %q", string(plain), "body-"+dummy)
				}
				if got := resp.Trailer.Get("X-Resp-Trailer"); got != "trailer-"+dummy {
					t.Fatalf("响应 trailer = %q，期望 %q", got, "trailer-"+dummy)
				}
			})
		}
	}
}

func TestLocalRequestTrailersReplacedWithoutBodyScan(t *testing.T) {
	pki := newTestPKI(t)
	secret := "trailer-only-secret"
	dummy := mustDummy(t)

	for _, placements := range [][]string{nil, {"header:X-Trailer"}, {"header:*"}} {
		cred := vault.Credential{
			Name:        "tr-cred",
			Secret:      secret,
			Dummy:       dummy,
			Hosts:       []string{"tronly.example.test"},
			Placements:  placements,
			ApplyToHTTP: true,
		}
		snap := mustSnapshot(t, 1, cred)

		var mu sync.Mutex
		var gotTrailers []string
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			mu.Lock()
			gotTrailers = append(gotTrailers, r.Trailer.Get("X-Trailer"))
			mu.Unlock()
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "ok")
		})
		plainUpstream := startHTTPUpstream(t, handler)
		tlsUpstream := startTLSHTTPUpstream(t, pki, []string{"tronly.example.test"}, []string{"h2", "http/1.1"}, handler)
		srv, roots := newProxyForTest(t, pki, snap, nil)
		plainProxyAddr := startProxyFront(t, srv, plainUpstream.addr)
		tlsProxyAddr := startProxyFront(t, srv, tlsUpstream.addr)

		// 1. HTTP/1.1 chunked without Content-Type.
		conn := dialProxyPlain(t, plainProxyAddr)
		req1 := "POST /noct HTTP/1.1\r\nHost: tronly.example.test\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nConnection: close\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: " + dummy + "\r\n\r\n"
		writeAllTest(t, conn, []byte(req1))
		br := bufio.NewReader(conn)
		resp1, _ := readHTTPResponseRaw(t, br, "POST")
		if resp1.StatusCode != 200 {
			t.Fatalf("无 Content-Type 状态码 = %d", resp1.StatusCode)
		}

		// 2. HTTP/1.1 chunked with application/octet-stream.
		conn2 := dialProxyPlain(t, plainProxyAddr)
		req2 := "POST /bin HTTP/1.1\r\nHost: tronly.example.test\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nConnection: close\r\n\r\n3\r\nxyz\r\n0\r\nX-Trailer: " + dummy + "\r\n\r\n"
		writeAllTest(t, conn2, []byte(req2))
		br2 := bufio.NewReader(conn2)
		resp2, _ := readHTTPResponseRaw(t, br2, "POST")
		if resp2.StatusCode != 200 {
			t.Fatalf("octet-stream 状态码 = %d", resp2.StatusCode)
		}

		// 3. HTTP/2 zero-length body with trailer.
		h2Client := newProxyHTTPClient(t, tlsProxyAddr, "tronly.example.test", roots, true)
		h2Req, err := http.NewRequest("POST", "https://tronly.example.test/h2zero", io.NopCloser(bytes.NewReader(nil)))
		if err != nil {
			t.Fatal(err)
		}
		h2Req.ContentLength = 0
		h2Req.Trailer = http.Header{"X-Trailer": {dummy}}
		h2Resp, err := h2Client.Do(h2Req)
		if err != nil {
			t.Fatalf("H2 零长度带 trailer 请求失败：%v", err)
		}
		_, _ = io.Copy(io.Discard, h2Resp.Body)
		_ = h2Resp.Body.Close()
		if h2Resp.StatusCode != 200 {
			t.Fatalf("H2 零长度状态码 = %d", h2Resp.StatusCode)
		}

		mu.Lock()
		if len(gotTrailers) != 3 {
			mu.Unlock()
			t.Fatalf("placements=%v 上游收到 %d 个请求，期望 3", placements, len(gotTrailers))
		}
		for i, got := range gotTrailers {
			if got != secret {
				mu.Unlock()
				t.Fatalf("placements=%v 第 %d 个请求 trailer = %q，期望 %q", placements, i, got, secret)
			}
		}
		mu.Unlock()
	}
}
