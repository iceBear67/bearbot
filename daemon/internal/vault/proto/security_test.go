package proto

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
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
	secret, dummy := "a/b?c=d&e=%20", mustDummy(t)
	pathEsc, queryEsc := url.PathEscape(secret), url.QueryEscape(secret)
	if pathEsc == queryEsc {
		t.Fatalf("test secret must produce distinct path/query encodings: %q", pathEsc)
	}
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
		host, path, wantURI string
		allow               bool
	}{
		{"api.example.test", "/api/" + dummy + "?q=" + dummy + "&x=1", "/api/" + pathEsc + "?q=" + queryEsc + "&x=1", true},
		{"example.test", "/api/item?q=" + dummy, "/api/item?q=" + queryEsc, true},
		{"api.example.test", "/other/" + dummy + "?q=" + dummy, "/other/" + dummy + "?q=" + dummy, false},
		{"badexample.test", "/api/" + dummy + "?q=" + dummy, "/api/" + dummy + "?q=" + dummy, false},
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
			if last.uri != tc.wantURI || last.header != secret || last.body != "body="+secret {
				t.Fatalf("允许的请求未按预期替换：got=%+v wantURI=%q", last, tc.wantURI)
			}
		} else if last.uri != tc.wantURI || last.header != dummy || last.body != "body="+dummy || strings.Contains(last.uri, secret) || !strings.Contains(last.uri, dummy) {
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
	secret := "reject-secret"
	var upstreamHits atomic.Int32
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "rej", Secret: secret, Dummy: mustDummy(t), Hosts: []string{"plain.example.test"}, ApplyToHTTP: true})

	for _, tc := range []struct {
		name       string
		raw        string
		wantStatus int
	}{
		{"duplicate host", "GET / HTTP/1.1\r\nHost: plain.example.test\r\nHost: other.example.test\r\nConnection: close\r\n\r\n", 400},
		{"missing host", "GET / HTTP/1.1\r\nConnection: close\r\n\r\n", 400},
		{"abs-form mismatch", "GET http://other.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n", 400},
		{"bad host port", "GET / HTTP/1.1\r\nHost: plain.example.test:bad\r\nConnection: close\r\n\r\n", 400},
		{"cl and te", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n", 400},
		{"conflicting cl", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nContent-Length: 4\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello", 400},
		{"obs-fold", "GET / HTTP/1.1\r\nHost: plain.example.test\r\nX-Fold: a\r\n continued\r\nConnection: close\r\n\r\n", 400},
		{"non-chunked te gzip", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nTransfer-Encoding: gzip\r\nConnection: close\r\n\r\n0\r\n\r\n", 400},
		{"non-chunked te gzip chunked", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nTransfer-Encoding: gzip, chunked\r\nConnection: close\r\n\r\n0\r\n\r\n", 400},
		{"duplicate te chunked", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n", 400},
		{"connect authority", "CONNECT plain.example.test:443 HTTP/1.1\r\nHost: plain.example.test:443\r\nConnection: close\r\n\r\n", 400},
		{"connect origin", "CONNECT / HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n", 400},
		{"invalid expect", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nExpect: something-else\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 417},
		{"mixed expect", "POST / HTTP/1.1\r\nHost: plain.example.test\r\nExpect: 100-continue, other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 417},
		{"bad header name", "GET / HTTP/1.1\r\nHost: plain.example.test\r\nBad Name: x\r\nConnection: close\r\n\r\n", 400},
		{"valid", "GET / HTTP/1.1\r\nHost: plain.example.test\r\n\r\n", 200},
	} {
		resp, respBody := sendPlainReq(t, env.proxyAddr, "GET", tc.raw)
		if resp.StatusCode != tc.wantStatus {
			t.Fatalf("%s: 状态码 = %d，期望 %d", tc.name, resp.StatusCode, tc.wantStatus)
		}
		if tc.wantStatus != 200 {
			if len(respBody) != 0 || bytes.Contains(respBody, []byte(secret)) || !resp.Close {
				t.Fatalf("%s: 错误响应不合法：status=%d body=%q close=%v", tc.name, resp.StatusCode, respBody, resp.Close)
			}
		}
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("被拒绝的请求不应发往上游，命中数 = %d", upstreamHits.Load())
	}

	// Truncated header (EOF before \r\n\r\n) returns 400 with empty body and Connection: close.
	truncConn, err := net.DialTimeout("tcp4", env.proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer truncConn.Close()
	writeAllTest(t, truncConn, []byte("GET / HTTP/1.1\r\nHost: plain.example.test\r\n"))
	if err := truncConn.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	truncResp, truncBody := readHTTPResponseRaw(t, bufio.NewReader(truncConn), "GET")
	if truncResp.StatusCode != 400 || len(truncBody) != 0 || bytes.Contains(truncBody, []byte(secret)) || !truncResp.Close {
		t.Fatalf("截断请求头应返回 400：status=%d body=%q close=%v", truncResp.StatusCode, truncBody, truncResp.Close)
	}

	huge := strings.Repeat("a", 70*1024)
	checkHuge := func(conn net.Conn, req string) {
		t.Helper()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		writeDone := make(chan struct{})
		go func() {
			defer close(writeDone)
			_, _ = io.WriteString(conn, req)
		}()
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "GET"})
		if err != nil {
			_ = conn.Close()
			<-writeDone
			t.Fatalf("超大请求未返回错误响应：%v", err)
		}
		body, rerr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		_ = conn.Close()
		<-writeDone
		if rerr != nil {
			t.Fatalf("读取超大请求错误响应正文失败：%v", rerr)
		}
		if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge || len(body) != 0 || bytes.Contains(body, []byte(secret)) || !resp.Close {
			t.Fatalf("超大请求响应错误：status=%d body=%q close=%v", resp.StatusCode, body, resp.Close)
		}
	}
	checkHuge(dialProxyPlain(t, env.proxyAddr), "GET / HTTP/1.1\r\nHost: plain.example.test\r\nX-Huge: "+huge+"\r\nConnection: close\r\n\r\n")

	c1, c2 := net.Pipe()
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = env.srv.serveH1(context.Background(), c2, c2, Addr{}, connParams{scheme: vault.SchemeHTTP})
		_ = c2.Close()
	}()
	checkHuge(c1, "GET /"+huge+" HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n")
	<-serveDone
	if upstreamHits.Load() != 1 {
		t.Fatalf("超大请求不应发往上游，命中数 = %d", upstreamHits.Load())
	}
}

func TestLocalH1EdgeCasesDuplicateCLOptionsHTTP10AndPipelining(t *testing.T) {
	secret, dummy := "edge-h1-secret", mustDummy(t)
	var mu sync.Mutex
	type rec struct {
		method, uri, token, body string
		cl                       int64
	}
	var recs []rec
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		recs = append(recs, rec{r.Method, r.RequestURI, r.Header.Get("X-Token"), string(b), r.ContentLength})
		mu.Unlock()
		_, _ = io.WriteString(w, "resp:"+r.RequestURI+":"+secret)
	}), vault.Credential{Name: "edge", Secret: secret, Dummy: dummy, Hosts: []string{"edge.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	// 1. Identical duplicate Content-Length is deduplicated cleanly without smuggling.
	dupBody := "b=" + dummy
	resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
		"POST /dupcl HTTP/1.1\r\nHost: edge.example.test\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		len(dupBody), len(dupBody), dupBody))
	if resp.StatusCode != 200 || string(respBody) != "resp:/dupcl:"+dummy {
		t.Fatalf("相同重复 CL 响应错误：%d %q", resp.StatusCode, respBody)
	}

	// 2. OPTIONS * succeeds and forwards '*' request target with replaced header.
	optCap, optReqs := startRawCaptureUpstream(t)
	optSrv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "opt", Secret: secret, Dummy: dummy, Hosts: []string{"edge.example.test"}, ApplyToHTTP: true,
	}), nil)
	resp, respBody = sendPlainReq(t, startProxyFront(t, optSrv, optCap.addr), "OPTIONS",
		"OPTIONS * HTTP/1.1\r\nHost: edge.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || string(respBody) != "ok" {
		t.Fatalf("OPTIONS * 响应错误：%d %q", resp.StatusCode, respBody)
	}
	allOpt := optReqs()
	if len(allOpt) != 1 || !strings.HasPrefix(allOpt[0], "OPTIONS * HTTP/1.1\r\n") ||
		!strings.Contains(allOpt[0], "X-Token: "+secret+"\r\n") || strings.Contains(allOpt[0], dummy) {
		t.Fatalf("OPTIONS * 上游报文不符：%q", allOpt)
	}

	// 3. Pipelined requests (br.Buffered() > 0) handled in order on same connection.
	pipeConn := dialProxyPlain(t, env.proxyAddr)
	_ = pipeConn.SetDeadline(time.Now().Add(5 * time.Second))
	writeAllTest(t, pipeConn, []byte(
		"GET /pipe1 HTTP/1.1\r\nHost: edge.example.test\r\nX-Token: "+dummy+"\r\n\r\n"+
			"GET /pipe2 HTTP/1.1\r\nHost: edge.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(pipeConn)
	r1, b1 := readHTTPResponseRaw(t, br, "GET")
	r2, b2 := readHTTPResponseRaw(t, br, "GET")
	if r1.StatusCode != 200 || string(b1) != "resp:/pipe1:"+dummy || r2.StatusCode != 200 || string(b2) != "resp:/pipe2:"+dummy {
		t.Fatalf("流水线请求响应错误：r1=%d %q r2=%d %q", r1.StatusCode, b1, r2.StatusCode, b2)
	}

	mu.Lock()
	if len(recs) != 3 ||
		recs[0].body != "b="+secret || recs[0].cl != int64(len("b="+secret)) ||
		recs[1].uri != "/pipe1" || recs[1].token != secret ||
		recs[2].uri != "/pipe2" || recs[2].token != secret {
		mu.Unlock()
		t.Fatalf("上游记录不符：%+v", recs)
	}
	mu.Unlock()

	// 4. HTTP/1.0 over plaintext falls through to rawForward; HTTP/1.0 over HTTPS MITM is rejected with 400.
	echo, received := startEchoUpstream(t)
	plainSrv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "h10", Secret: secret, Dummy: dummy, Hosts: []string{"h10.example.test"}, ApplyToHTTP: true,
	}), nil)
	h10Raw := "GET / HTTP/1.0\r\nHost: h10.example.test\r\nX-Token: " + dummy + "\r\n\r\n"
	c := dialProxyPlain(t, startProxyFront(t, plainSrv, echo.addr))
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, c, []byte(h10Raw))
	got := make([]byte, len(h10Raw))
	if _, err := io.ReadFull(c, got); err != nil || string(got) != h10Raw || string(received()) != h10Raw {
		t.Fatalf("明文 HTTP/1.0 应原样转发：got=%q err=%v", got, err)
	}

	var tlsHits atomic.Int32
	tlsEnv := newTLSProxyEnv(t, []string{"h10.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tlsHits.Add(1)
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "h10tls", Secret: secret, Dummy: dummy, Hosts: []string{"h10.example.test"}})
	tlsResp, tlsBody := sendTLSReq(t, tlsEnv.proxyAddr, "h10.example.test", tlsEnv.roots, "GET", h10Raw)
	if tlsResp.StatusCode != 400 || len(tlsBody) != 0 || !tlsResp.Close || tlsHits.Load() != 0 {
		t.Fatalf("HTTPS 下 HTTP/1.0 应返回 400：status=%d body=%q close=%v hits=%d", tlsResp.StatusCode, tlsBody, tlsResp.Close, tlsHits.Load())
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
	req, err := http.NewRequest("GET", "https://b.example.test/", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HTTP/2 :authority 与 SNI 不一致请求意外失败（应明确返回 400）：%v", err)
	}
	body, rerr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if rerr != nil {
		t.Fatalf("读取 HTTP/2 400 响应体失败：%v", rerr)
	}
	if resp.ProtoMajor != 2 || resp.StatusCode != 400 || len(body) != 0 || bytes.Contains(body, []byte(secret)) {
		t.Fatalf("HTTP/2 :authority 与 SNI 不一致应返回空正文 400：proto=%d status=%d body=%q", resp.ProtoMajor, resp.StatusCode, body)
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
			if resp.StatusCode != 502 || len(body) != 0 || bytes.Contains(body, []byte(secret)) || hits.Load() != 1 || (!h2 && !resp.Close) {
				t.Fatalf("不支持的上游编码应返回空正文 502：status=%d body=%q hits=%d close=%v", resp.StatusCode, body, hits.Load(), resp.Close)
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
	now := time.Now()
	expiredDER, expiredKey, err := signECDSACert(&x509.Certificate{
		Subject:               pkix.Name{CommonName: "verify.example.test"},
		DNSNames:              []string{"verify.example.test"},
		NotBefore:             now.Add(-48 * time.Hour),
		NotAfter:              now.Add(-time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}, trusted.caCert, trusted.caKey)
	if err != nil {
		t.Fatal(err)
	}
	expiredCert := tls.Certificate{Certificate: [][]byte{expiredDER}, PrivateKey: expiredKey}

	cases := []struct {
		name   string
		tlsCfg *tls.Config
	}{
		{
			name:   "untrusted CA",
			tlsCfg: &tls.Config{Certificates: []tls.Certificate{rogue.leaf(t, "verify.example.test")}, NextProtos: []string{"http/1.1"}},
		},
		{
			name:   "hostname mismatch",
			tlsCfg: &tls.Config{Certificates: []tls.Certificate{trusted.leaf(t, "wrong.example.test")}, NextProtos: []string{"http/1.1"}},
		},
		{
			name:   "expired certificate",
			tlsCfg: &tls.Config{Certificates: []tls.Certificate{expiredCert}, NextProtos: []string{"http/1.1"}},
		},
		{
			name: "TLS 1.1 downgrade",
			tlsCfg: &tls.Config{
				Certificates: []tls.Certificate{trusted.leaf(t, "verify.example.test")},
				MinVersion:   tls.VersionTLS10,
				MaxVersion:   tls.VersionTLS11,
				NextProtos:   []string{"http/1.1"},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			secret, dummy := "verify-secret", mustDummy(t)
			var hits atomic.Int32
			upstream := startHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				_, _ = io.WriteString(w, secret)
			}), tc.tlsCfg)
			srv, proxyRoots := newProxyForTest(t, trusted, mustSnapshot(t, 1, vault.Credential{
				Name: "verify", Secret: secret, Dummy: dummy, Hosts: []string{"verify.example.test"},
			}), nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			resp, body := sendTLSReq(t, proxyAddr, "verify.example.test", proxyRoots, "GET",
				"GET / HTTP/1.1\r\nHost: verify.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
			if resp.StatusCode != 502 || len(body) != 0 || bytes.Contains(body, []byte(secret)) || !resp.Close || hits.Load() != 0 {
				t.Fatalf("%s 应返回空正文 502：status=%d body=%q close=%v hits=%d", tc.name, resp.StatusCode, body, resp.Close, hits.Load())
			}
		})
	}
}

func TestLocalHeaderWildcardCombinedWithBasicAuth(t *testing.T) {
	secBoth, dumBoth := "both-header-basic-secret", mustDummy(t)
	secHdrOnly, dumHdrOnly := "header-only-secret", mustDummy(t)
	var mu sync.Mutex
	var gotAuth, gotCustom, gotHdrOnlyAuth string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = r.Header.Get("Authorization")
		gotCustom = r.Header.Get("X-Custom")
		gotHdrOnlyAuth = r.Header.Get("X-HdrOnly")
		mu.Unlock()
		_, _ = io.WriteString(w, "echo:"+r.Header.Get("Authorization")+"|"+r.Header.Get("X-Custom")+"|"+r.Header.Get("X-HdrOnly"))
	}),
		vault.Credential{
			Name: "both", Secret: secBoth, Dummy: dumBoth,
			Hosts: []string{"combo.example.test"}, Placements: []string{"header:*", "authorization:basic"},
			ApplyToHTTP: true, CleanResponse: true,
		},
		vault.Credential{
			Name: "hdronly", Secret: secHdrOnly, Dummy: dumHdrOnly,
			Hosts: []string{"combo.example.test"}, Placements: []string{"header:*"},
			ApplyToHTTP: true, CleanResponse: true,
		},
	)

	// 1. Credential with both header:* and authorization:basic replaces in X-Custom and inside Basic base64,
	// while header:*-only credential is replaced in raw header but NOT inside Basic base64.
	basicIn := base64.StdEncoding.EncodeToString([]byte(dumHdrOnly + ":" + dumBoth))
	wantBasicSent := base64.StdEncoding.EncodeToString([]byte(dumHdrOnly + ":" + secBoth))
	resp, body := sendPlainReq(t, env.proxyAddr, "GET", fmt.Sprintf(
		"GET / HTTP/1.1\r\nHost: combo.example.test\r\nAuthorization: Basic %s\r\nX-Custom: %s\r\nX-HdrOnly: %s\r\nConnection: close\r\n\r\n",
		basicIn, dumBoth, dumHdrOnly))
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d body = %q", resp.StatusCode, body)
	}
	mu.Lock()
	auth, custom, hdrOnly := gotAuth, gotCustom, gotHdrOnlyAuth
	mu.Unlock()
	if auth != "Basic "+wantBasicSent || custom != secBoth || hdrOnly != secHdrOnly {
		t.Fatalf("upstream headers mismatch: auth=%q (want %q) custom=%q hdrOnly=%q", auth, "Basic "+wantBasicSent, custom, hdrOnly)
	}
	if bytes.Contains(body, []byte(secBoth)) || bytes.Contains(body, []byte(secHdrOnly)) || bytes.Contains(body, []byte(wantBasicSent)) {
		t.Fatalf("response leaked secret or sent Basic payload: %q", body)
	}
	if string(body) != "echo:Basic "+dumBoth+"|"+dumBoth+"|"+dumHdrOnly {
		t.Fatalf("cleaned response body = %q", body)
	}
}

func TestWriteSortedHeadersRejectsResponseCRLF(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value string
	}{
		{"crlf injection", "ok\r\nX-Injected: evil"},
		{"lf injection", "ok\nX-Injected: evil"},
		{"cr injection", "ok\rX-Injected: evil"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			bw := bufio.NewWriter(&buf)
			err := writeH1ResponseHead(bw, http.StatusOK, http.Header{
				"X-Safe": {"good"},
				"X-Test": {tc.value},
			})
			if err == nil || !strings.Contains(err.Error(), "非法换行") {
				t.Fatalf("writeH1ResponseHead(%q) = %v, want CRLF error", tc.value, err)
			}
			_ = bw.Flush()
			if strings.Contains(buf.String(), "X-Injected") {
				t.Fatalf("injected header written despite CRLF rejection: %q", buf.String())
			}
		})
	}
}
