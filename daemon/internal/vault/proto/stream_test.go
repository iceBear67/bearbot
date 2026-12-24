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

func TestLocalRequestBodyCompressionAndStreaming(t *testing.T) {
	for _, tc := range []struct{ name, encoding, kind string }{
		{"gzip", "gzip", "gzip"},
		{"deflate-zlib", "deflate", "zlib"},
		{"deflate-raw", "deflate", "flate"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			secret, dummy := "compress-secret-"+tc.name, mustDummy(t)
			payload := compressData(t, tc.kind, []byte("hello "+dummy+" world"))
			type seenInfo struct {
				body, contentEncoding             string
				chunked, hasCL, hasMD5, hasDigest bool
			}
			var mu sync.Mutex
			var seen seenInfo
			handlerEntered := make(chan struct{}, 1)
			env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case handlerEntered <- struct{}{}:
				default:
				}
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
					if zr, err := zlib.NewReader(bytes.NewReader(raw)); err == nil {
						decoded, _ = io.ReadAll(zr)
					} else {
						decoded, _ = io.ReadAll(flate.NewReader(bytes.NewReader(raw)))
					}
				default:
					decoded = raw
				}
				mu.Lock()
				seen = seenInfo{
					string(decoded), r.Header.Get("Content-Encoding"), len(r.TransferEncoding) > 0,
					r.Header.Get("Content-Length") != "", r.Header.Get("Content-MD5") != "", r.Header.Get("Content-Digest") != "",
				}
				mu.Unlock()
				_, _ = io.WriteString(w, "ok")
			}), vault.Credential{Name: "comp", Secret: secret, Dummy: dummy, Hosts: []string{"comp.example.test"}, ApplyToHTTP: true})

			conn := dialProxyPlain(t, env.proxyAddr)
			writeAllTest(t, conn, []byte(fmt.Sprintf(
				"POST /upload HTTP/1.1\r\nHost: comp.example.test\r\nContent-Type: text/plain\r\nContent-Encoding: %s\r\nContent-Length: %d\r\nContent-MD5: abc\r\nContent-Digest: sha-256=:abc:\r\nConnection: close\r\n\r\n",
				tc.encoding, len(payload))))
			half := len(payload) / 2
			writeAllTest(t, conn, payload[:half])
			select {
			case <-handlerEntered:
			case <-time.After(3 * time.Second):
				t.Fatal("upstream handler did not start streaming before second chunk")
			}
			writeAllTest(t, conn, payload[half:])

			resp, respBody := readHTTPResponseRaw(t, bufio.NewReader(conn), "POST")
			if resp.StatusCode != 200 || string(respBody) != "ok" {
				t.Fatalf("代理响应错误：%d %q", resp.StatusCode, respBody)
			}
			mu.Lock()
			got := seen
			mu.Unlock()
			if got.contentEncoding != tc.encoding || got.body != "hello "+secret+" world" || got.hasCL || got.hasMD5 || got.hasDigest || !got.chunked {
				t.Fatalf("上游流式重编码结果不符：%+v", got)
			}
		})
	}
}

func TestLocalLargeRequestBodyStreamingAcrossChunks(t *testing.T) {
	secret, dummy := "large-stream-secret", mustDummy(t)
	prefix, suffix := strings.Repeat("a", 32*1024-10), strings.Repeat("b", 300*1024)
	reqBody, wantBody := prefix+dummy+suffix, prefix+secret+suffix

	var mu sync.Mutex
	var upstreamBody string
	var upstreamCL int64
	var upstreamChunked bool
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		upstreamBody, upstreamCL, upstreamChunked = string(b), r.ContentLength, len(r.TransferEncoding) > 0
		mu.Unlock()
		_, _ = io.WriteString(w, "done "+secret)
	}), vault.Credential{Name: "large", Secret: secret, Dummy: dummy, Hosts: []string{"large.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	writeAllTest(t, conn, []byte(fmt.Sprintf(
		"POST /big HTTP/1.1\r\nHost: large.example.test\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", len(reqBody))))
	writeErrCh := make(chan error, 1)
	go func() {
		for off := 0; off < len(reqBody); off += 10 * 1024 {
			if _, err := conn.Write([]byte(reqBody[off:min(off+10*1024, len(reqBody))])); err != nil {
				writeErrCh <- err
				return
			}
		}
		writeErrCh <- nil
	}()
	resp, respBody := readHTTPResponseRaw(t, bufio.NewReader(conn), "POST")
	if err := <-writeErrCh; err != nil {
		t.Fatalf("写入大请求正文失败：%v", err)
	}
	if resp.StatusCode != 200 || string(respBody) != "done "+dummy {
		t.Fatalf("代理响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	defer mu.Unlock()
	if upstreamBody != wantBody || upstreamCL != -1 || !upstreamChunked {
		t.Fatalf("大正文流式替换不符：len=%d cl=%d chunked=%v", len(upstreamBody), upstreamCL, upstreamChunked)
	}
}

func TestLocalChunkedRequestTrailersAndResponseCleaning(t *testing.T) {
	secret, dummy := "chunk-secret-42", mustDummy(t)
	var mu sync.Mutex
	var gotBody, gotTrailer string
	var gotChunked bool
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody, gotTrailer, gotChunked = string(b), r.Trailer.Get("X-Trailer"), len(r.TransferEncoding) > 0 && r.TransferEncoding[0] == "chunked"
		mu.Unlock()
		w.Header().Set("Trailer", "X-Resp-Trailer")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "chunk-body-"+secret)
		w.(http.Flusher).Flush()
		w.Header().Set("X-Resp-Trailer", secret)
	}), vault.Credential{Name: "chunk", Secret: secret, Dummy: dummy, Hosts: []string{"chunk.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	writeAllTest(t, conn, []byte("POST /chunk HTTP/1.1\r\nHost: chunk.example.test\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n"))
	for _, ch := range []string{"hello " + dummy[:12], dummy[12:] + " tail"} {
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n", len(ch), ch)))
	}
	writeAllTest(t, conn, []byte("0\r\nX-Trailer: "+dummy+"\r\n\r\n"))

	resp, respBody := readHTTPResponseRaw(t, bufio.NewReader(conn), "POST")
	if resp.StatusCode != 200 || string(respBody) != "chunk-body-"+dummy || resp.Trailer.Get("X-Resp-Trailer") != dummy ||
		len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("chunked 响应错误：status=%d body=%q trailer=%v te=%v", resp.StatusCode, respBody, resp.Trailer, resp.TransferEncoding)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotBody != "hello "+secret+" tail" || gotTrailer != secret || !gotChunked {
		t.Fatalf("上游 chunked 请求不符：body=%q trailer=%q chunked=%v", gotBody, gotTrailer, gotChunked)
	}
}

func TestLocalExpectContinue(t *testing.T) {
	secret, dummy := "continue-secret", mustDummy(t)
	var mu sync.Mutex
	var gotBody string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody = string(b)
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "cont", Secret: secret, Dummy: dummy, Hosts: []string{"cont.example.test"}, ApplyToHTTP: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	body := "expect " + dummy
	writeAllTest(t, conn, []byte(fmt.Sprintf(
		"POST /continue HTTP/1.1\r\nHost: cont.example.test\r\nContent-Type: text/plain\r\nExpect: 100-continue\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", len(body))))
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	br := bufio.NewReader(conn)
	if line, err := br.ReadString('\n'); err != nil || line != "HTTP/1.1 100 Continue\r\n" {
		t.Fatalf("未收到 100 Continue：%q err=%v", line, err)
	}
	if blank, err := br.ReadString('\n'); err != nil || blank != "\r\n" {
		t.Fatalf("100 Continue 结束行错误：%q err=%v", blank, err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	writeAllTest(t, conn, []byte(body))
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	mu.Lock()
	defer mu.Unlock()
	if resp.StatusCode != 200 || string(respBody) != "ok" || gotBody != "expect "+secret {
		t.Fatalf("Expect: 100-continue 错误：status=%d resp=%q got=%q", resp.StatusCode, respBody, gotBody)
	}
}

func TestLocalSSEStreamingBeforeEnd(t *testing.T) {
	secret, dummy := "sse-secret-value", mustDummy(t)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseStream := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseStream()
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "data: first "+secret+"\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: second "+secret+"\n\n")
		w.(http.Flusher).Flush()
	}), vault.Credential{Name: "sse", Secret: secret, Dummy: dummy, Hosts: []string{"sse.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	writeAllTest(t, conn, []byte("GET /events HTTP/1.1\r\nHost: sse.example.test\r\nX-Token: "+dummy+"\r\n\r\n"))
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "GET"})
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("SSE 响应头失败：%v %v", resp, err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	bodyReader := bufio.NewReader(resp.Body)
	if event, err := bodyReader.ReadString('\n'); err != nil || event != "data: first "+dummy+"\n" {
		t.Fatalf("首个 SSE 事件错误：%q err=%v", event, err)
	}
	if blank, err := bodyReader.ReadString('\n'); err != nil || blank != "\n" {
		t.Fatalf("首个 SSE 结束行错误：%q err=%v", blank, err)
	}
	releaseStream()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if rest, err := io.ReadAll(bodyReader); err != nil || string(rest) != "data: second "+dummy+"\n\n" {
		t.Fatalf("第二个 SSE 事件错误：%q err=%v", rest, err)
	}
}

func TestLocalBodyPassThroughWhenNotScanned(t *testing.T) {
	for _, tc := range []struct {
		name, contentType string
		placements        []string
		wantHeader        bool
	}{
		{"unsupported-content-type", "application/octet-stream", nil, true},
		{"body-placement-denied", "text/plain", []string{"header:X-Token"}, true},
		{"header-placement-denied", "text/plain", []string{"query:q"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			secret, dummy := "passthrough-secret", mustDummy(t)
			var mu sync.Mutex
			var gotBody, gotHeader string
			var gotCL int64
			env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				gotBody, gotCL, gotHeader = string(b), r.ContentLength, r.Header.Get("X-Token")
				mu.Unlock()
				_, _ = io.WriteString(w, "ok")
			}), vault.Credential{Name: "pass", Secret: secret, Dummy: dummy, Hosts: []string{"pass.example.test"}, Placements: tc.placements, ApplyToHTTP: true})

			body := "raw " + dummy + " body"
			resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
				"POST /raw HTTP/1.1\r\nHost: pass.example.test\r\nX-Token: %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
				dummy, tc.contentType, len(body), body))
			wantHdr := dummy
			if tc.wantHeader {
				wantHdr = secret
			}
			mu.Lock()
			defer mu.Unlock()
			if resp.StatusCode != 200 || string(respBody) != "ok" || gotBody != body || gotCL != int64(len(body)) || gotHeader != wantHdr {
				t.Fatalf("透传不符：status=%d body=%q cl=%d hdr=%q wantHdr=%q", resp.StatusCode, gotBody, gotCL, gotHeader, wantHdr)
			}
		})
	}
}

func TestLocalEarlyResponseStreamingBodyCleaning(t *testing.T) {
	t.Run("h1-body-only-early-response", func(t *testing.T) {
		secret, dummy := "early-h1-body-secret-1234567890", mustDummy(t)
		env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len("echo:")+len(secret)))
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			if b, _ := io.ReadAll(r.Body); !strings.Contains(string(b), secret) {
				t.Errorf("上游未收到替换后的正文：%q", b)
			}
			_, _ = io.WriteString(w, "echo:"+secret)
		}), vault.Credential{Name: "early1", Secret: secret, Dummy: dummy, Hosts: []string{"early.example.test"}, ApplyToHTTP: true, CleanResponse: true})

		conn := dialProxyPlain(t, env.proxyAddr)
		writeAllTest(t, conn, []byte("POST /early HTTP/1.1\r\nHost: early.example.test\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n7\r\nprefix-\r\n"))
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		tail := dummy + "-tail"
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n0\r\n\r\n", len(tail), tail)))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || string(respBody) != "echo:"+dummy || strings.Contains(string(respBody), secret) {
			t.Fatalf("提前响应清洗失败：%q err=%v", respBody, err)
		}
	})

	t.Run("h1-header-plus-second-cred-in-body", func(t *testing.T) {
		secA, dumA := "sec-a-short", mustDummy(t)
		secB, dumB := "sec-b-much-longer-secret-value-for-boundary-check", mustDummy(t)
		env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "a="+secA+"|")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.ReadAll(r.Body)
			_, _ = io.WriteString(w, "b="+secB)
		}),
			vault.Credential{Name: "a", Secret: secA, Dummy: dumA, Hosts: []string{"multi.example.test"}, ApplyToHTTP: true, CleanResponse: true},
			vault.Credential{Name: "b", Secret: secB, Dummy: dumB, Hosts: []string{"multi.example.test"}, ApplyToHTTP: true, CleanResponse: true},
		)

		conn := dialProxyPlain(t, env.proxyAddr)
		writeAllTest(t, conn, []byte(fmt.Sprintf(
			"POST /multi HTTP/1.1\r\nHost: multi.example.test\r\nX-A: %s\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n", dumA)))
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		writeAllTest(t, conn, []byte(fmt.Sprintf("%x\r\n%s\r\n0\r\n\r\n", len(dumB), dumB)))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || string(respBody) != "a="+dumA+"|b="+dumB {
			t.Fatalf("多凭据流式清洗不符：%q err=%v", respBody, err)
		}
	})

	t.Run("h1-gzip-body-and-trailer-early-response", func(t *testing.T) {
		secBody, dumBody := "early-gzip-secret", mustDummy(t)
		secTrailer, dumTrailer := "early-trailer-secret", mustDummy(t)
		env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.ReadAll(r.Body)
			_, _ = io.WriteString(w, "got="+secBody+"|tr="+r.Trailer.Get("X-Tr")+"|"+secTrailer)
		}),
			vault.Credential{Name: "gz", Secret: secBody, Dummy: dumBody, Hosts: []string{"gz.example.test"}, ApplyToHTTP: true, CleanResponse: true},
			vault.Credential{Name: "tr", Secret: secTrailer, Dummy: dumTrailer, Hosts: []string{"gz.example.test"}, ApplyToHTTP: true, CleanResponse: true},
		)

		gzPayload := compressData(t, "gzip", []byte("body="+dumBody))
		conn := dialProxyPlain(t, env.proxyAddr)
		writeAllTest(t, conn, []byte("POST /gz HTTP/1.1\r\nHost: gz.example.test\r\nContent-Type: text/plain\r\nContent-Encoding: gzip\r\nTrailer: X-Tr\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"))
		writeAllTest(t, conn, append(append([]byte(fmt.Sprintf("%x\r\n", 4)), gzPayload[:4]...), "\r\n"...))
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		rest := gzPayload[4:]
		writeAllTest(t, conn, append(append([]byte(fmt.Sprintf("%x\r\n", len(rest))), rest...), "\r\n0\r\nX-Tr: "+dumTrailer+"\r\n\r\n"...))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || string(respBody) != "got="+dumBody+"|tr="+dumTrailer+"|"+dumTrailer {
			t.Fatalf("gzip+trailer 清洗不符：%q err=%v", respBody, err)
		}
	})

	t.Run("h1-unsupported-br-returns-502", func(t *testing.T) {
		secret, dummy := "early-br-secret", mustDummy(t)
		env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Encoding", "br")
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "raw-br-"+secret)
		}), vault.Credential{Name: "br", Secret: secret, Dummy: dummy, Hosts: []string{"br.example.test"}, ApplyToHTTP: true, CleanResponse: true})

		resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
			"POST /br HTTP/1.1\r\nHost: br.example.test\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n%x\r\n%s\r\n0\r\n\r\n", len(dummy), dummy))
		if resp.StatusCode != http.StatusBadGateway || len(respBody) != 0 || bytes.Contains(respBody, []byte(secret)) || !resp.Close {
			t.Fatalf("不支持压缩编码应返回空正文 502 且关闭连接，实际 status=%d close=%v body=%q", resp.StatusCode, resp.Close, respBody)
		}
	})
}

func TestLocalH2EarlyResponseStreamingBodyCleaning(t *testing.T) {
	secret, dummy := "early-h2-secret-value-123456", mustDummy(t)
	headSent := make(chan struct{})
	var headOnce sync.Once
	env := newTLSProxyEnv(t, []string{"h2early.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		headOnce.Do(func() { close(headSent) })
		_, _ = io.ReadAll(r.Body)
		_, _ = io.WriteString(w, "h2echo="+secret)
	}), vault.Credential{Name: "h2early", Secret: secret, Dummy: dummy, Hosts: []string{"h2early.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "h2early.example.test", env.roots, true)
	pr, pw := io.Pipe()
	writeErrCh := make(chan error, 1)
	go func() {
		if _, err := io.WriteString(pw, "head-"); err != nil {
			writeErrCh <- err
			_ = pw.CloseWithError(err)
			return
		}
		<-headSent
		if _, err := io.WriteString(pw, dummy); err != nil {
			writeErrCh <- err
			_ = pw.CloseWithError(err)
			return
		}
		writeErrCh <- pw.Close()
	}()
	resp, body := doHTTPReq(t, client, "POST", "https://h2early.example.test/early", map[string]string{"Content-Type": "text/plain"}, pr)
	if err := <-writeErrCh; err != nil {
		t.Fatalf("H2 请求体写入失败：%v", err)
	}
	if resp.StatusCode != 200 || resp.ProtoMajor != 2 || string(body) != "h2echo="+dummy || strings.Contains(string(body), secret) {
		t.Fatalf("HTTP/2 提前响应清洗失败：status=%d proto=%d body=%q", resp.StatusCode, resp.ProtoMajor, body)
	}
}

func TestLocalH1KeepAliveSingleReaderAndUpgrade(t *testing.T) {
	secret, dummy := "keepalive-secret", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			conn, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			_ = rw.Flush()
			buf := make([]byte, 64)
			if n, _ := rw.Read(buf); n > 0 {
				_, _ = rw.WriteString("ws:" + string(buf[:n]))
				_ = rw.Flush()
			}
			return
		}
		b, _ := io.ReadAll(r.Body)
		_, _ = io.WriteString(w, "ok:"+string(b))
	}), vault.Credential{Name: "ka", Secret: secret, Dummy: dummy, Hosts: []string{"ka.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	br := bufio.NewReader(conn)
	for i := range 200 {
		body := fmt.Sprintf("req-%d-%s", i, dummy)
		writeAllTest(t, conn, []byte(fmt.Sprintf(
			"POST /ka HTTP/1.1\r\nHost: ka.example.test\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n\r\n%s", len(body), body)))
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != 200 || string(respBody) != fmt.Sprintf("ok:req-%d-%s", i, dummy) {
			t.Fatalf("第 %d 次 keep-alive 响应错误：%d %q", i, resp.StatusCode, respBody)
		}
	}

	writeAllTest(t, conn, []byte("GET /ws HTTP/1.1\r\nHost: ka.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\npipelined-ws"))
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("101 响应错误：%v %v", resp, err)
	}
	out := make([]byte, len("ws:pipelined-ws"))
	if _, err := io.ReadFull(br, out); err != nil || string(out) != "ws:pipelined-ws" {
		t.Fatalf("升级隧道预读字节错误：%q err=%v", out, err)
	}
}

func TestLocalDeflateResponseCleaningPreservesTrailers(t *testing.T) {
	secret, dummy := "deflate-trailer-secret", mustDummy(t)
	cred := vault.Credential{Name: "deflate-tr", Secret: secret, Dummy: dummy, Hosts: []string{"deftrail.example.test"}, ApplyToHTTP: true, CleanResponse: true}
	for _, kind := range []string{"zlib", "flate"} {
		for _, useH2 := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/h2=%v", kind, useH2), func(t *testing.T) {
				nextProtos := []string{"http/1.1"}
				if useH2 {
					nextProtos = []string{"h2"}
				}
				env := newTLSProxyEnv(t, []string{"deftrail.example.test"}, nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.Copy(io.Discard, r.Body)
					w.Header().Set("Content-Encoding", "deflate")
					w.Header().Set("Content-Type", "text/plain")
					w.Header().Set("Trailer", "X-Resp-Trailer")
					w.WriteHeader(200)
					_, _ = w.Write(compressData(t, kind, []byte("body-"+secret)))
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
					w.Header().Set("X-Resp-Trailer", "trailer-"+secret)
				}), cred)
				client := newProxyHTTPClient(t, env.proxyAddr, "deftrail.example.test", env.roots, useH2)
				resp, compressedBody := doHTTPReq(t, client, "GET", "https://deftrail.example.test/data",
					map[string]string{"X-Token": dummy, "Accept-Encoding": "deflate"}, nil)
				if plain := string(decompressData(t, kind, compressedBody)); plain != "body-"+dummy {
					t.Fatalf("清洗后响应正文 = %q", plain)
				}
				if got := resp.Trailer.Get("X-Resp-Trailer"); got != "trailer-"+dummy {
					t.Fatalf("响应 trailer = %q", got)
				}
			})
		}
	}
}

func TestLocalRequestTrailersReplacedWithoutBodyScan(t *testing.T) {
	pki := newTestPKI(t)
	secret, dummy := "trailer-only-secret", mustDummy(t)

	for _, placements := range [][]string{nil, {"header:X-Trailer"}, {"header:*"}} {
		snap := mustSnapshot(t, 1, vault.Credential{
			Name: "tr-cred", Secret: secret, Dummy: dummy,
			Hosts: []string{"tronly.example.test"}, Placements: placements, ApplyToHTTP: true,
		})
		var mu sync.Mutex
		var gotTrailers []string
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			mu.Lock()
			gotTrailers = append(gotTrailers, r.Trailer.Get("X-Trailer"))
			mu.Unlock()
			_, _ = io.WriteString(w, "ok")
		})
		plainUp := startHTTPUpstream(t, handler)
		tlsUp := startTLSHTTPUpstream(t, pki, []string{"tronly.example.test"}, []string{"h2", "http/1.1"}, handler)
		srv, roots := newProxyForTest(t, pki, snap, nil)
		plainAddr := startProxyFront(t, srv, plainUp.addr)
		tlsAddr := startProxyFront(t, srv, tlsUp.addr)

		for _, req := range []string{
			"POST /noct HTTP/1.1\r\nHost: tronly.example.test\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nConnection: close\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: " + dummy + "\r\n\r\n",
			"POST /bin HTTP/1.1\r\nHost: tronly.example.test\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nTrailer: X-Trailer\r\nConnection: close\r\n\r\n3\r\nxyz\r\n0\r\nX-Trailer: " + dummy + "\r\n\r\n",
		} {
			if resp, _ := sendPlainReq(t, plainAddr, "POST", req); resp.StatusCode != 200 {
				t.Fatalf("状态码 = %d", resp.StatusCode)
			}
		}

		h2Client := newProxyHTTPClient(t, tlsAddr, "tronly.example.test", roots, true)
		h2Req, _ := http.NewRequest("POST", "https://tronly.example.test/h2zero", io.NopCloser(bytes.NewReader(nil)))
		h2Req.ContentLength = 0
		h2Req.Trailer = http.Header{"X-Trailer": {dummy}}
		h2Resp, err := h2Client.Do(h2Req)
		if err != nil || h2Resp.StatusCode != 200 {
			t.Fatalf("H2 零长度带 trailer 请求失败：%v %v", h2Resp, err)
		}
		_, _ = io.Copy(io.Discard, h2Resp.Body)
		_ = h2Resp.Body.Close()

		mu.Lock()
		if len(gotTrailers) != 3 || gotTrailers[0] != secret || gotTrailers[1] != secret || gotTrailers[2] != secret {
			mu.Unlock()
			t.Fatalf("placements=%v trailers = %v", placements, gotTrailers)
		}
		mu.Unlock()
	}
}

func TestLocalCompressedMultiEventSSECleaning(t *testing.T) {
	type encCase struct {
		name, header, kind string
	}
	encodings := []encCase{
		{"gzip", "gzip", "gzip"},
		{"deflate-zlib", "deflate", "zlib"},
		{"deflate-raw", "deflate", "flate"},
	}
	for _, enc := range encodings {
		for _, useH2 := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/h2=%v", enc.name, useH2), func(t *testing.T) {
				secret, dummy := "sse-comp-secret-"+enc.name, mustDummy(t)
				releaseEvent2 := make(chan struct{})
				var releaseOnce sync.Once
				release := func() { releaseOnce.Do(func() { close(releaseEvent2) }) }
				defer release()

				nextProtos := []string{"http/1.1"}
				if useH2 {
					nextProtos = []string{"h2"}
				}
				env := newTLSProxyEnv(t, []string{"csse.example.test"}, nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "text/event-stream")
					w.Header().Set("Content-Encoding", enc.header)
					w.WriteHeader(200)
					fl, _ := w.(http.Flusher)

					var cw encoderFlusher
					var err error
					switch enc.kind {
					case "gzip":
						cw = gzip.NewWriter(w)
					case "zlib":
						cw = zlib.NewWriter(w)
					case "flate":
						cw, err = flate.NewWriter(w, flate.DefaultCompression)
						if err != nil {
							t.Errorf("flate.NewWriter: %v", err)
							return
						}
					}
					sendEvent := func(ev string) {
						_, _ = io.WriteString(cw, ev)
						_ = cw.Flush()
						if fl != nil {
							fl.Flush()
						}
					}
					sendEvent("data: ev1 " + secret + "\n\n")
					<-releaseEvent2
					sendEvent("data: ev2 " + secret + "\n\n")
					sendEvent("data: ev3 " + secret + "\n\n")
					_ = cw.Close()
					if fl != nil {
						fl.Flush()
					}
				}), vault.Credential{
					Name: "csse", Secret: secret, Dummy: dummy,
					Hosts: []string{"csse.example.test"}, CleanResponse: true,
				})

				client := newProxyHTTPClient(t, env.proxyAddr, "csse.example.test", env.roots, useH2)
				req, err := http.NewRequest("GET", "https://csse.example.test/events", nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("X-Token", dummy)
				req.Header.Set("Accept-Encoding", enc.header)
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("SSE 请求失败：%v", err)
				}
				defer resp.Body.Close()
				if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != enc.header {
					t.Fatalf("SSE 响应头错误：status=%d ce=%q", resp.StatusCode, resp.Header.Get("Content-Encoding"))
				}

				var decReader io.ReadCloser
				switch enc.kind {
				case "gzip":
					decReader, err = gzip.NewReader(resp.Body)
				case "zlib":
					decReader, err = zlib.NewReader(resp.Body)
				case "flate":
					decReader = flate.NewReader(resp.Body)
				}
				if err != nil {
					t.Fatalf("创建解压器失败：%v", err)
				}
				defer decReader.Close()

				br := bufio.NewReader(decReader)
				firstCh := make(chan string, 1)
				errCh := make(chan error, 1)
				go func() {
					line1, err := br.ReadString('\n')
					if err != nil {
						errCh <- err
						return
					}
					line2, err := br.ReadString('\n')
					if err != nil {
						errCh <- err
						return
					}
					firstCh <- line1 + line2
				}()

				select {
				case ev1 := <-firstCh:
					if ev1 != "data: ev1 "+dummy+"\n\n" {
						t.Fatalf("首个压缩 SSE 事件错误：%q", ev1)
					}
				case err := <-errCh:
					t.Fatalf("读取首个压缩 SSE 事件失败：%v", err)
				case <-time.After(3 * time.Second):
					t.Fatal("首个压缩 SSE 事件在流结束前未到达")
				}

				release()
				rest, err := io.ReadAll(br)
				if err != nil {
					t.Fatalf("读取剩余压缩 SSE 事件失败（可能流被破坏）：%v", err)
				}
				wantRest := "data: ev2 " + dummy + "\n\ndata: ev3 " + dummy + "\n\n"
				if string(rest) != wantRest || bytes.Contains(rest, []byte(secret)) {
					t.Fatalf("剩余压缩 SSE 事件 = %q，期望 %q", rest, wantRest)
				}
			})
		}
	}
}
