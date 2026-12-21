package proto

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func TestLocalHostsSuffixPathPrefixesAndPlacements(t *testing.T) {
	pki := newTestPKI(t)
	secret := "scope-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "scoped", Secret: secret, Dummy: dummy,
		Hosts:        []string{"example.test"},
		PathPrefixes: []string{"/api"},
		Placements:   []string{"header:X-Token", "query:q", "path", "body"},
		ApplyToHTTP:  true,
	}
	snap := mustSnapshot(t, 1, cred)

	type seenReq struct {
		uri    string
		header string
		body   string
	}
	var mu sync.Mutex
	var seen []seenReq
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, seenReq{uri: r.RequestURI, header: r.Header.Get("X-Token"), body: string(b)})
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	do := func(host, path string) {
		conn := dialProxyPlain(t, proxyAddr)
		body := "body=" + dummy
		req := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", path, host, dummy, len(body), body)
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("请求 %s %s 失败：%d %q", host, path, resp.StatusCode, respBody)
		}
		mu.Lock()
		if len(seen) == 0 {
			mu.Unlock()
			t.Fatal("上游没有收到请求")
		}
		last := seen[len(seen)-1]
		mu.Unlock()
		allow := (host == "api.example.test" || host == "example.test") && strings.HasPrefix(path, "/api/")
		switch {
		case allow:
			if !strings.Contains(last.uri, url.PathEscape(secret)) || last.header != secret || last.body != "body="+secret {
				t.Fatalf("允许的请求未替换：%+v", last)
			}
		default:
			if last.header != dummy || last.body != "body="+dummy || strings.Contains(last.uri, secret) || !strings.Contains(last.uri, dummy) {
				t.Fatalf("拒绝的请求发生替换：%+v", last)
			}
		}
	}

	do("api.example.test", "/api/"+dummy+"?q="+dummy+"&x=1")
	do("example.test", "/api/item?q="+dummy)
	do("api.example.test", "/other/"+dummy+"?q="+dummy)
	do("badexample.test", "/api/"+dummy+"?q="+dummy)
}

func TestLocalWildcardHostCredential(t *testing.T) {
	pki := newTestPKI(t)
	secret := "wild-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "wild", Secret: secret, Dummy: dummy, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	var got string
	var mu sync.Mutex
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = r.Header.Get("X-Token")
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: any.host.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, _ := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 {
		t.Fatal("请求失败")
	}
	mu.Lock()
	defer mu.Unlock()
	if got != secret {
		t.Fatalf("空 hosts 凭据未匹配任意主机：%q", got)
	}
}

func TestLocalUnsafeRawPathsDisableReplacement(t *testing.T) {
	pki := newTestPKI(t)
	secret := "unsafe-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "unsafe", Secret: secret, Dummy: dummy, Hosts: []string{"unsafe.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	capture, requests := startRawCaptureUpstream(t)
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, capture.addr)

	paths := []string{
		"/a/%2e%2e/" + dummy,
		"/a/%2E%2E/" + dummy,
		"/a/%2f/" + dummy,
		"/a/%5C/" + dummy,
		"/a/../" + dummy,
		"/./" + dummy,
		"/a/%00/" + dummy,
	}
	before := len(requests())
	for i, path := range paths {
		conn := dialProxyPlain(t, proxyAddr)
		body := "body-" + dummy
		req := fmt.Sprintf("POST %s?q=%s HTTP/1.1\r\nHost: unsafe.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", path, dummy, dummy, len(body), body)
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("路径 %q 的请求应被转发：%d %q", path, resp.StatusCode, respBody)
		}
		all := requests()
		if len(all) != before+i+1 {
			t.Fatalf("上游请求计数 %d，期望 %d", len(all), before+i+1)
		}
		raw := all[len(all)-1]
		head, bodyPart, _ := strings.Cut(raw, "\r\n\r\n")
		lines := strings.Split(head, "\r\n")
		wantTarget := path + "?q=" + dummy
		if !strings.HasPrefix(lines[0], "POST "+wantTarget+" HTTP/1.1") {
			t.Fatalf("不安全路径未原样转发：%q，期望目标 %q", lines[0], wantTarget)
		}
		if !strings.Contains(head, "X-Token: "+dummy) || strings.Contains(head, secret) || strings.Contains(head, "X-Token: "+secret) {
			t.Fatalf("不安全路径下请求头被替换：%q", head)
		}
		if strings.Contains(head, secret) || strings.Contains(bodyPart, secret) {
			t.Fatalf("不安全路径下出现真实凭据：%q", raw)
		}
		if bodyPart != body {
			t.Fatalf("不安全路径下正文被修改：%q，期望 %q", bodyPart, body)
		}
	}
}

func TestLocalBackslashPathDisablesReplacement(t *testing.T) {
	pki := newTestPKI(t)
	secret := "backslash-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name:         "bs",
		Secret:       secret,
		Dummy:        dummy,
		Hosts:        []string{"bs.example.test"},
		PathPrefixes: []string{"/api"},
		ApplyToHTTP:  true,
	}
	snap := mustSnapshot(t, 1, cred)

	capture, requests := startRawCaptureUpstream(t)
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, capture.addr)

	targets := []string{
		"/api/..\\admin/" + dummy,
		"/api/x\\..\\admin/" + dummy,
		"http://bs.example.test/api/..\\admin/" + dummy,
	}
	before := len(requests())
	for i, target := range targets {
		conn := dialProxyPlain(t, proxyAddr)
		body := "body-" + dummy
		req := fmt.Sprintf("POST %s?q=%s HTTP/1.1\r\nHost: bs.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", target, dummy, dummy, len(body), body)
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, respBody := readHTTPResponseRaw(t, br, "POST")
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("目标 %q 请求失败：%d %q", target, resp.StatusCode, respBody)
		}
		all := requests()
		if len(all) != before+i+1 {
			t.Fatalf("上游请求计数 %d，期望 %d", len(all), before+i+1)
		}
		raw := all[len(all)-1]
		if strings.Contains(raw, secret) {
			t.Fatalf("含反斜杠路径 %q 不应替换凭据：%q", target, raw)
		}
		if !strings.Contains(raw, "X-Token: "+dummy) {
			t.Fatalf("含反斜杠路径 %q 应保留占位符：%q", target, raw)
		}
	}
}

func TestLocalInvalidRequestsRejected(t *testing.T) {
	pki := newTestPKI(t)
	secret := "reject-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "rej", Secret: secret, Dummy: dummy, Hosts: []string{"plain.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	var upstreamHits atomic.Int32
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	do := func(raw string, wantStatus int) {
		t.Helper()
		conn := dialProxyPlain(t, proxyAddr)
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		writeAllTest(t, conn, []byte(raw))
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
		if err != nil {
			t.Fatalf("未收到拒绝响应：%v", err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != wantStatus {
			t.Fatalf("状态码 = %d，期望 %d", resp.StatusCode, wantStatus)
		}
	}

	do("GET / HTTP/1.1\r\nHost: plain.example.test\r\nHost: other.example.test\r\nConnection: close\r\n\r\n", 400)
	do("GET http://other.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n", 400)
	do("GET / HTTP/1.1\r\nHost: plain.example.test:bad\r\nConnection: close\r\n\r\n", 400)
	do("POST / HTTP/1.1\r\nHost: plain.example.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n", 400)
	do("GET / HTTP/1.1\r\nHost: plain.example.test\r\nBad Name: x\r\nConnection: close\r\n\r\n", 400)
	do("GET / HTTP/1.1\r\nHost: plain.example.test\r\n\r\n", 200)
	if upstreamHits.Load() != 1 {
		t.Fatalf("被拒绝的请求不应发往上游，命中数 = %d", upstreamHits.Load())
	}

	// Header larger than 64 KiB.
	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	huge := strings.Repeat("a", 70*1024)
	go func() {
		_, _ = fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: plain.example.test\r\nX-Huge: %s\r\nConnection: close\r\n\r\n", huge)
	}()
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		t.Fatalf("超大请求头未返回错误响应：%v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("超大请求头状态码 = %d，期望 431", resp.StatusCode)
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("超大请求头不应发往上游，命中数 = %d", upstreamHits.Load())
	}

	// Request line larger than 64 KiB on an intercepted H1 connection returns 431.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	go func() {
		_ = srv.serveH1(context.Background(), c2, c2, Addr{}, connParams{scheme: vault.SchemeHTTP})
		_ = c2.Close()
	}()
	_ = c1.SetDeadline(time.Now().Add(5 * time.Second))
	go func() {
		_, _ = fmt.Fprintf(c1, "GET /%s HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n", huge)
	}()
	resp2, err := http.ReadResponse(bufio.NewReader(c1), &http.Request{Method: "GET"})
	if err != nil {
		t.Fatalf("超大请求行未返回错误响应：%v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("超大请求行状态码 = %d，期望 431", resp2.StatusCode)
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("超大请求行不应发往上游，命中数 = %d", upstreamHits.Load())
	}
}

func TestLocalHTTPSHostAndH2AuthorityMustMatchSNI(t *testing.T) {
	pki := newTestPKI(t)
	secret := "sni-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "sni", Secret: secret, Dummy: dummy,
		Hosts: []string{"a.example.test", "b.example.test"},
	}
	snap := mustSnapshot(t, 1, cred)
	var upstreamHits atomic.Int32
	upstream := startTLSHTTPUpstream(t, pki, []string{"a.example.test", "b.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	// HTTP/1.1 Host does not match TLS SNI.
	conn := dialProxyTLS(t, proxyAddr, "a.example.test", proxyRoots, []string{"http/1.1"})
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: b.example.test\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "GET")
	_ = conn.Close()
	if resp.StatusCode != 400 || string(respBody) != "" {
		t.Fatalf("Host 与 SNI 不一致应返回 400：%d %q", resp.StatusCode, respBody)
	}
	if upstreamHits.Load() != 0 {
		t.Fatal("Host 与 SNI 不一致的请求不应发往上游")
	}

	// HTTP/1.1 Host carries an invalid port.
	conn = dialProxyTLS(t, proxyAddr, "a.example.test", proxyRoots, []string{"http/1.1"})
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: a.example.test:bad\r\nConnection: close\r\n\r\n"))
	br = bufio.NewReader(conn)
	resp, _ = readHTTPResponseRaw(t, br, "GET")
	_ = conn.Close()
	if resp.StatusCode != 400 {
		t.Fatalf("Host 含无效端口应返回 400：%d", resp.StatusCode)
	}

	// HTTP/2 :authority does not match TLS SNI.
	client := newProxyHTTPClient(t, proxyAddr, "a.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://b.example.test/", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err = client.Do(req)
	if err == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 400 {
			t.Fatalf("HTTP/2 :authority 与 SNI 不一致应返回 400：%d", resp.StatusCode)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatal("HTTP/2 :authority 与 SNI 不一致的请求不应发往上游")
	}
}

func TestLocalResponseSpecialStatusesAndHEAD(t *testing.T) {
	pki := newTestPKI(t)
	secret := "resp-special-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "resp", Secret: secret, Dummy: dummy, Hosts: []string{"resp.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Echo", secret)
		switch r.URL.Path {
		case "/head":
			w.Header().Set("Content-Length", "5")
			w.WriteHeader(200)
		case "/204":
			w.WriteHeader(204)
		case "/304":
			w.Header().Set("Content-Length", "10")
			w.WriteHeader(304)
		default:
			w.WriteHeader(200)
		}
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	readResp := func(method, path string, want []int) *http.Response {
		t.Helper()
		conn := dialProxyPlain(t, proxyAddr)
		writeAllTest(t, conn, []byte(fmt.Sprintf("%s %s HTTP/1.1\r\nHost: resp.example.test\r\nX-Token: %s\r\nConnection: close\r\n\r\n", method, path, dummy)))
		br := bufio.NewReader(conn)
		resp, respBody := readHTTPResponseRaw(t, br, method)
		for _, s := range want {
			if resp.StatusCode == s {
				if len(respBody) != 0 {
					t.Fatalf("%s %s 不应有响应正文：%q", method, path, respBody)
				}
				if resp.Header.Get("Content-Length") != "" {
					t.Fatalf("%s %s 清洗后应删除 Content-Length：%q", method, path, resp.Header.Get("Content-Length"))
				}
				if len(resp.TransferEncoding) != 0 {
					t.Fatalf("%s %s 无正文响应不应使用 chunked：%v", method, path, resp.TransferEncoding)
				}
				if resp.Header.Get("X-Echo") != dummy {
					t.Fatalf("%s %s 响应头未清洗：%q", method, path, resp.Header.Get("X-Echo"))
				}
				return resp
			}
		}
		t.Fatalf("%s %s 状态码 %d 不在期望中 %v", method, path, resp.StatusCode, want)
		return nil
	}
	readResp("HEAD", "/head", []int{200})
	readResp("GET", "/204", []int{204})
	readResp("GET", "/304", []int{304})
}

func TestLocalUnsupportedUpstreamEncodingReturns502(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("h2=%v", h2), func(t *testing.T) {
			pki := newTestPKI(t)
			secret := "br-secret-should-not-leak"
			dummy := mustDummy(t)
			cred := vault.Credential{Name: "br", Secret: secret, Dummy: dummy, Hosts: []string{"br.example.test"}}
			snap := mustSnapshot(t, 1, cred)
			var mu sync.Mutex
			var hits int
			upstream := startTLSHTTPUpstream(t, pki, []string{"br.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				hits++
				mu.Unlock()
				w.Header().Set("Content-Encoding", "br")
				w.WriteHeader(200)
				_, _ = io.WriteString(w, secret)
			}))
			srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			if h2 {
				client := newProxyHTTPClient(t, proxyAddr, "br.example.test", proxyRoots, true)
				req, err := http.NewRequest("GET", "https://br.example.test/", nil)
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
				if resp.StatusCode != 502 || bytes.Contains(body, []byte(secret)) {
					t.Fatalf("不支持的上游编码应返回无正文 502：%d %q", resp.StatusCode, body)
				}
			} else {
				conn := dialProxyTLS(t, proxyAddr, "br.example.test", proxyRoots, []string{"http/1.1"})
				writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: br.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
				br := bufio.NewReader(conn)
				resp, body := readHTTPResponseRaw(t, br, "GET")
				if resp.StatusCode != 502 || bytes.Contains(body, []byte(secret)) {
					t.Fatalf("不支持的上游编码应返回无正文 502：%d %q", resp.StatusCode, body)
				}
			}
			mu.Lock()
			if hits != 1 {
				t.Fatalf("上游请求次数 = %d", hits)
			}
			mu.Unlock()
		})
	}
}

func TestLocalCompressedResponseCleaning(t *testing.T) {
	for _, encoding := range []string{"gzip", "deflate"} {
		t.Run(encoding, func(t *testing.T) {
			pki := newTestPKI(t)
			secret := "resp-" + encoding + "-secret"
			dummy := mustDummy(t)
			cred := vault.Credential{Name: "resp", Secret: secret, Dummy: dummy, Hosts: []string{"comp.example.test"}, ApplyToHTTP: true}
			snap := mustSnapshot(t, 1, cred)
			plain := "prefix " + secret + " suffix"
			var encoded []byte
			if encoding == "gzip" {
				encoded = compressGzip(t, []byte(plain))
			} else {
				encoded = compressZlib(t, []byte(plain))
			}
			upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Encoding", encoding)
				w.Header().Set("Content-Type", "text/plain")
				_, _ = w.Write(encoded)
			}))
			srv, _ := newProxyForTest(t, pki, snap, nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)
			conn := dialProxyPlain(t, proxyAddr)
			writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: comp.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
			br := bufio.NewReader(conn)
			resp, rawBody := readHTTPResponseRaw(t, br, "GET")
			if resp.StatusCode != 200 {
				t.Fatalf("状态码 = %d", resp.StatusCode)
			}
			if resp.Header.Get("Content-Encoding") != encoding {
				t.Fatalf("Content-Encoding = %q", resp.Header.Get("Content-Encoding"))
			}
			if resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
				t.Fatalf("重编码响应应删除 Content-Length 并使用 chunked：cl=%q te=%v", resp.Header.Get("Content-Length"), resp.TransferEncoding)
			}
			var decoded []byte
			if encoding == "gzip" {
				gr, err := gzip.NewReader(bytes.NewReader(rawBody))
				if err != nil {
					t.Fatal(err)
				}
				decoded, err = io.ReadAll(gr)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				zr, err := zlib.NewReader(bytes.NewReader(rawBody))
				if err != nil {
					t.Fatal(err)
				}
				decoded, err = io.ReadAll(zr)
				if err != nil {
					t.Fatal(err)
				}
			}
			want := "prefix " + dummy + " suffix"
			if string(decoded) != want || bytes.Contains(decoded, []byte(secret)) {
				t.Fatalf("重编码响应正文 = %q，期望 %q", decoded, want)
			}
		})
	}
}

func TestLocalUpstreamTLSVerificationFailure(t *testing.T) {
	trusted := newTestPKI(t)
	rogue := newTestPKI(t)
	secret := "verify-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "verify", Secret: secret, Dummy: dummy, Hosts: []string{"verify.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	var hits atomic.Int32
	upstream := startTLSHTTPUpstream(t, rogue, []string{"verify.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, secret)
	}))
	// Proxy trusts only the trusted test CA, not rogue.
	opts := Options{}
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, trusted, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyTLS(t, proxyAddr, "verify.example.test", proxyRoots, []string{"http/1.1"})
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: verify.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	_ = conn.Close()
	if resp.StatusCode != 502 || bytes.Contains(body, []byte(secret)) {
		t.Fatalf("上游证书校验失败应返回 502 且不转发正文：%d %q", resp.StatusCode, body)
	}
	if hits.Load() != 0 {
		t.Fatalf("证书校验失败时上游 HTTP 处理器不应被调用，命中 %d", hits.Load())
	}
}
