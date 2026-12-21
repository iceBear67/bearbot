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
