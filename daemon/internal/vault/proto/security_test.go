package proto

import (
	"bufio"
	"bytes"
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
	secret, dummy := "scope-secret", mustDummy(t)
	type seenReq struct{ uri, header, body string }
	var mu sync.Mutex
	var seen []seenReq
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, seenReq{r.RequestURI, r.Header.Get("X-Token"), string(b)})
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{
		Name: "scoped", Secret: secret, Dummy: dummy,
		Hosts: []string{"example.test"}, PathPrefixes: []string{"/api"},
		Placements: []string{"header:X-Token", "query:q", "path", "body"}, ApplyToHTTP: true,
	})

	cases := []struct {
		host, path string
		allow      bool
	}{
		{"api.example.test", "/api/" + dummy + "?q=" + dummy + "&x=1", true},
		{"example.test", "/api/item?q=" + dummy, true},
		{"api.example.test", "/other/" + dummy + "?q=" + dummy, false},
		{"badexample.test", "/api/" + dummy + "?q=" + dummy, false},
	}
	for _, tc := range cases {
		body := "body=" + dummy
		resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
			"POST %s HTTP/1.1\r\nHost: %s\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			tc.path, tc.host, dummy, len(body), body))
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("请求 %s %s 失败：%d %q", tc.host, tc.path, resp.StatusCode, respBody)
		}
		mu.Lock()
		last := seen[len(seen)-1]
		mu.Unlock()
		if tc.allow {
			if !strings.Contains(last.uri, url.PathEscape(secret)) || last.header != secret || last.body != "body="+secret {
				t.Fatalf("允许的请求未替换：%+v", last)
			}
		} else if last.header != dummy || last.body != "body="+dummy || strings.Contains(last.uri, secret) || !strings.Contains(last.uri, dummy) {
			t.Fatalf("拒绝的请求发生替换：%+v", last)
		}
	}
}

func TestLocalWildcardHostCredential(t *testing.T) {
	secret, dummy := "wild-secret", mustDummy(t)
	var got atomic.Value
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.Store(r.Header.Get("X-Token"))
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "wild", Secret: secret, Dummy: dummy, ApplyToHTTP: true})

	resp, _ := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: any.host.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || got.Load().(string) != secret {
		t.Fatalf("空 hosts 凭据未匹配任意主机：status=%d got=%v", resp.StatusCode, got.Load())
	}
}

func TestLocalUnsafeRawPathsDisableReplacement(t *testing.T) {
	secret, dummy := "unsafe-secret", mustDummy(t)
	capture, requests := startRawCaptureUpstream(t)
	srv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "unsafe", Secret: secret, Dummy: dummy, Hosts: []string{"unsafe.example.test"}, ApplyToHTTP: true,
	}), nil)
	proxyAddr := startProxyFront(t, srv, capture.addr)

	paths := []string{
		"/a/%2e%2e/" + dummy, "/a/%2E%2E/" + dummy, "/a/%2f/" + dummy,
		"/a/%5C/" + dummy, "/a/../" + dummy, "/./" + dummy, "/a/%00/" + dummy,
	}
	for i, path := range paths {
		body := "body-" + dummy
		resp, respBody := sendPlainReq(t, proxyAddr, "POST", fmt.Sprintf(
			"POST %s?q=%s HTTP/1.1\r\nHost: unsafe.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			path, dummy, dummy, len(body), body))
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("路径 %q 请求失败：%d %q", path, resp.StatusCode, respBody)
		}
		all := requests()
		if len(all) != i+1 {
			t.Fatalf("上游请求计数 %d，期望 %d", len(all), i+1)
		}
		raw := all[len(all)-1]
		head, bodyPart, _ := strings.Cut(raw, "\r\n\r\n")
		firstLine, _, _ := strings.Cut(head, "\r\n")
		if !strings.HasPrefix(firstLine, "POST "+path+"?q="+dummy+" HTTP/1.1") ||
			!strings.Contains(head, "X-Token: "+dummy) || strings.Contains(raw, secret) || bodyPart != body {
			t.Fatalf("不安全路径被修改或发生替换：%q", raw)
		}
	}
}

func TestLocalBackslashPathDisablesReplacement(t *testing.T) {
	secret, dummy := "backslash-secret", mustDummy(t)
	capture, requests := startRawCaptureUpstream(t)
	srv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "bs", Secret: secret, Dummy: dummy, Hosts: []string{"bs.example.test"}, PathPrefixes: []string{"/api"}, ApplyToHTTP: true,
	}), nil)
	proxyAddr := startProxyFront(t, srv, capture.addr)

	for i, target := range []string{"/api/..\\admin/" + dummy, "/api/x\\..\\admin/" + dummy, "http://bs.example.test/api/..\\admin/" + dummy} {
		body := "body-" + dummy
		resp, respBody := sendPlainReq(t, proxyAddr, "POST", fmt.Sprintf(
			"POST %s?q=%s HTTP/1.1\r\nHost: bs.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			target, dummy, dummy, len(body), body))
		if resp.StatusCode != 200 || string(respBody) != "ok" {
			t.Fatalf("目标 %q 请求失败：%d %q", target, resp.StatusCode, respBody)
		}
		all := requests()
		if len(all) != i+1 || strings.Contains(all[i], secret) || !strings.Contains(all[i], "X-Token: "+dummy) {
			t.Fatalf("含反斜杠路径 %q 不应替换：%q", target, all[i])
		}
	}
}

func TestLocalInvalidRequestsRejected(t *testing.T) {
	var upstreamHits atomic.Int32
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "rej", Secret: "reject-secret", Dummy: mustDummy(t), Hosts: []string{"plain.example.test"}, ApplyToHTTP: true})

	for _, tc := range []struct {
		raw        string
		wantStatus int
	}{
		{"GET / HTTP/1.1\r\nHost: plain.example.test\r\nHost: other.example.test\r\nConnection: close\r\n\r\n", 400},
		{"GET http://other.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n", 400},
		{"GET / HTTP/1.1\r\nHost: plain.example.test:bad\r\nConnection: close\r\n\r\n", 400},
		{"POST / HTTP/1.1\r\nHost: plain.example.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n", 400},
		{"GET / HTTP/1.1\r\nHost: plain.example.test\r\nBad Name: x\r\nConnection: close\r\n\r\n", 400},
		{"GET / HTTP/1.1\r\nHost: plain.example.test\r\n\r\n", 200},
	} {
		resp, _ := sendPlainReq(t, env.proxyAddr, "GET", tc.raw)
		if resp.StatusCode != tc.wantStatus {
			t.Fatalf("状态码 = %d，期望 %d", resp.StatusCode, tc.wantStatus)
		}
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("被拒绝的请求不应发往上游，命中数 = %d", upstreamHits.Load())
	}

	huge := strings.Repeat("a", 70*1024)
	checkHuge := func(conn net.Conn, req string) {
		t.Helper()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		go func() { _, _ = io.WriteString(conn, req) }()
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "GET"})
		if err != nil {
			t.Fatalf("超大请求未返回错误响应：%v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
			t.Fatalf("超大请求状态码 = %d，期望 431", resp.StatusCode)
		}
	}
	checkHuge(dialProxyPlain(t, env.proxyAddr), "GET / HTTP/1.1\r\nHost: plain.example.test\r\nX-Huge: "+huge+"\r\nConnection: close\r\n\r\n")

	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	go func() {
		_ = env.srv.serveH1(context.Background(), c2, c2, Addr{}, connParams{scheme: vault.SchemeHTTP})
		_ = c2.Close()
	}()
	checkHuge(c1, "GET /"+huge+" HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n")
	if upstreamHits.Load() != 1 {
		t.Fatalf("超大请求不应发往上游，命中数 = %d", upstreamHits.Load())
	}
}

func TestLocalHTTPSHostAndH2AuthorityMustMatchSNI(t *testing.T) {
	secret := "sni-secret"
	var upstreamHits atomic.Int32
	env := newTLSProxyEnv(t, []string{"a.example.test", "b.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		_, _ = io.WriteString(w, secret)
	}), vault.Credential{Name: "sni", Secret: secret, Dummy: mustDummy(t), Hosts: []string{"a.example.test", "b.example.test"}})

	for _, host := range []string{"b.example.test", "a.example.test:bad"} {
		resp, body := sendTLSReq(t, env.proxyAddr, "a.example.test", env.roots, "GET",
			"GET / HTTP/1.1\r\nHost: "+host+"\r\nConnection: close\r\n\r\n")
		if resp.StatusCode != 400 || len(body) != 0 {
			t.Fatalf("Host %q 与 SNI 不一致应返回 400：%d %q", host, resp.StatusCode, body)
		}
	}

	client := newProxyHTTPClient(t, env.proxyAddr, "a.example.test", env.roots, true)
	req, _ := http.NewRequest("GET", "https://b.example.test/", nil)
	if resp, err := client.Do(req); err == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 400 {
			t.Fatalf("HTTP/2 :authority 与 SNI 不一致应返回 400：%d", resp.StatusCode)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatal("Host/:authority 与 SNI 不一致的请求不应发往上游")
	}
}

func TestLocalResponseSpecialStatusesAndHEAD(t *testing.T) {
	secret, dummy := "resp-special-secret", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		}
	}), vault.Credential{Name: "resp", Secret: secret, Dummy: dummy, Hosts: []string{"resp.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	for _, tc := range []struct {
		method, path string
		want         int
	}{{"HEAD", "/head", 200}, {"GET", "/204", 204}, {"GET", "/304", 304}} {
		resp, body := sendPlainReq(t, env.proxyAddr, tc.method, fmt.Sprintf(
			"%s %s HTTP/1.1\r\nHost: resp.example.test\r\nX-Token: %s\r\nConnection: close\r\n\r\n", tc.method, tc.path, dummy))
		if resp.StatusCode != tc.want || len(body) != 0 || resp.Header.Get("Content-Length") != "" ||
			len(resp.TransferEncoding) != 0 || resp.Header.Get("X-Echo") != dummy {
			t.Fatalf("%s %s 响应错误：status=%d body=%q cl=%q te=%v echo=%q", tc.method, tc.path, resp.StatusCode, body, resp.Header.Get("Content-Length"), resp.TransferEncoding, resp.Header.Get("X-Echo"))
		}
	}
}

func TestLocalUnsupportedUpstreamEncodingReturns502(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("h2=%v", h2), func(t *testing.T) {
			secret, dummy := "br-secret-should-not-leak", mustDummy(t)
			var hits atomic.Int32
			env := newTLSProxyEnv(t, []string{"br.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Encoding", "br")
				w.WriteHeader(200)
				_, _ = io.WriteString(w, secret)
			}), vault.Credential{Name: "br", Secret: secret, Dummy: dummy, Hosts: []string{"br.example.test"}, CleanResponse: true})

			var resp *http.Response
			var body []byte
			if h2 {
				client := newProxyHTTPClient(t, env.proxyAddr, "br.example.test", env.roots, true)
				resp, body = doHTTPReq(t, client, "GET", "https://br.example.test/", map[string]string{"X-Token": dummy}, nil)
			} else {
				resp, body = sendTLSReq(t, env.proxyAddr, "br.example.test", env.roots, "GET",
					"GET / HTTP/1.1\r\nHost: br.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
			}
			if resp.StatusCode != 502 || bytes.Contains(body, []byte(secret)) || hits.Load() != 1 {
				t.Fatalf("不支持的上游编码应返回 502：status=%d body=%q hits=%d", resp.StatusCode, body, hits.Load())
			}
		})
	}
}

func TestLocalCompressedResponseCleaning(t *testing.T) {
	for _, tc := range []struct{ encoding, kind string }{{"gzip", "gzip"}, {"deflate", "zlib"}} {
		t.Run(tc.encoding, func(t *testing.T) {
			secret, dummy := "resp-"+tc.encoding+"-secret", mustDummy(t)
			encoded := compressData(t, tc.kind, []byte("prefix "+secret+" suffix"))
			env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Encoding", tc.encoding)
				w.Header().Set("Content-Type", "text/plain")
				_, _ = w.Write(encoded)
			}), vault.Credential{Name: "resp", Secret: secret, Dummy: dummy, Hosts: []string{"comp.example.test"}, ApplyToHTTP: true, CleanResponse: true})

			resp, rawBody := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: comp.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
			if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != tc.encoding ||
				resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
				t.Fatalf("重编码响应头错误：status=%d ce=%q cl=%q te=%v", resp.StatusCode, resp.Header.Get("Content-Encoding"), resp.Header.Get("Content-Length"), resp.TransferEncoding)
			}
			decoded := decompressData(t, tc.kind, rawBody)
			if string(decoded) != "prefix "+dummy+" suffix" || bytes.Contains(decoded, []byte(secret)) {
				t.Fatalf("重编码响应正文 = %q", decoded)
			}
		})
	}
}

func TestLocalUpstreamTLSVerificationFailure(t *testing.T) {
	trusted, rogue := newTestPKI(t), newTestPKI(t)
	secret, dummy := "verify-secret", mustDummy(t)
	var hits atomic.Int32
	upstream := startTLSHTTPUpstream(t, rogue, []string{"verify.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots := newProxyForTest(t, trusted, mustSnapshot(t, 1, vault.Credential{
		Name: "verify", Secret: secret, Dummy: dummy, Hosts: []string{"verify.example.test"},
	}), nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	resp, body := sendTLSReq(t, proxyAddr, "verify.example.test", proxyRoots, "GET",
		"GET / HTTP/1.1\r\nHost: verify.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 502 || bytes.Contains(body, []byte(secret)) || hits.Load() != 0 {
		t.Fatalf("上游证书校验失败应返回 502：status=%d body=%q hits=%d", resp.StatusCode, body, hits.Load())
	}
}
