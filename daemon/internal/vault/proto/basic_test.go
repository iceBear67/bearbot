package proto

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func TestLocalGenericCAAndLeafCertificates(t *testing.T) {
	certPEM, keyPEM, err := GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	ca, err := ParseCA(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA([]byte("bad"), keyPEM); err == nil {
		t.Fatal("无效证书 PEM 应返回错误")
	}
	otherCert, otherKey, err := GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA(certPEM, otherKey); err == nil {
		t.Fatal("不匹配的私钥应返回错误")
	}
	if _, err := ParseCA(otherCert, keyPEM); err == nil {
		t.Fatal("不匹配的证书应返回错误")
	}

	leaf1, err := ca.LeafCertificate("Example.COM.")
	if err != nil {
		t.Fatal(err)
	}
	leaf2, err := ca.LeafCertificate("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if leaf1 != leaf2 {
		t.Fatal("相同 SNI 应复用缓存的叶证书")
	}
	parsed := leaf1.Leaf
	if parsed == nil {
		t.Fatal("缺少解析后的叶证书")
	}
	if len(parsed.DNSNames) != 1 || parsed.DNSNames[0] != "example.com" {
		t.Fatalf("DNS SAN 不正确：%v", parsed.DNSNames)
	}
	if parsed.IsCA {
		t.Fatal("叶证书不能是 CA")
	}
	if parsed.PublicKeyAlgorithm != x509.ECDSA {
		t.Fatalf("叶证书不是 ECDSA：%v", parsed.PublicKeyAlgorithm)
	}
	pub, ok := parsed.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		t.Fatalf("叶证书公钥不是 ECDSA P-256")
	}
	if parsed.NotAfter.Sub(parsed.NotBefore) != 7*24*time.Hour {
		t.Fatalf("叶证书有效期不是 7 天：%v", parsed.NotAfter.Sub(parsed.NotBefore))
	}
	if err := parsed.CheckSignatureFrom(ca.Certificate()); err != nil {
		t.Fatalf("叶证书签名无效：%v", err)
	}
	if err := parsed.VerifyHostname("example.com"); err != nil {
		t.Fatalf("叶证书主机名校验失败：%v", err)
	}

	// Expired and near-expiry entries are reissued while valid entries stay cached.
	ca.mu.Lock()
	el := ca.entries["example.com"]
	el.Value.(*leafEntry).expiresAt = time.Now().UTC().Add(-time.Minute)
	ca.mu.Unlock()
	renewedExpired, err := ca.LeafCertificate("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if renewedExpired == leaf1 {
		t.Fatal("已过期的叶证书应重新签发")
	}
	if !renewedExpired.Leaf.NotAfter.After(time.Now().UTC().Add(6 * 24 * time.Hour)) {
		t.Fatalf("重新签发的叶证书有效期不足：%v", renewedExpired.Leaf.NotAfter)
	}

	ca.mu.Lock()
	el = ca.entries["example.com"]
	el.Value.(*leafEntry).expiresAt = time.Now().UTC().Add(leafRenewBefore / 2)
	ca.mu.Unlock()
	renewedSoon, err := ca.LeafCertificate("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if renewedSoon == renewedExpired {
		t.Fatal("进入续期窗口的叶证书应重新签发")
	}
	validAgain, err := ca.LeafCertificate("example.com")
	if err != nil {
		t.Fatal(err)
	}
	if validAgain != renewedSoon {
		t.Fatal("有效叶证书应继续复用缓存")
	}

	// Concurrent issuance and bounded cache eviction.
	const workers = 64
	const perWorker = 40
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				host := fmt.Sprintf("h%d-%d.example.test", id, i%5)
				if _, err := ca.LeafCertificate(host); err != nil {
					errCh <- err
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	if ca.leafCacheLen() > leafCacheCapacity {
		t.Fatalf("叶证书缓存超过上限：%d", ca.leafCacheLen())
	}
	for i := 0; i < leafCacheCapacity+200; i++ {
		if _, err := ca.LeafCertificate(fmt.Sprintf("many-%d.example.test", i)); err != nil {
			t.Fatal(err)
		}
	}
	if ca.leafCacheLen() > leafCacheCapacity {
		t.Fatalf("叶证书缓存未保持有界：%d", ca.leafCacheLen())
	}
}

func TestLocalPlainHTTPReplacementAndResponseCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "p@ss word/+=?"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "plain", Secret: secret, Dummy: dummy,
		Hosts: []string{"plain.example.test"}, ApplyToHTTP: true,
	}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var seen struct {
		path      string
		rawQuery  string
		token     string
		authBasic string
		body      string
	}
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen.path = r.URL.EscapedPath()
		seen.rawQuery = r.URL.RawQuery
		seen.token = r.Header.Get("X-Token")
		seen.authBasic = r.Header.Get("Authorization")
		seen.body = string(body)
		mu.Unlock()
		w.Header().Set("X-Secret", secret)
		w.Header().Set("Content-Type", "text/plain")
		basicSent := base64.StdEncoding.EncodeToString([]byte(secret + ":pass"))
		std := base64.StdEncoding.EncodeToString([]byte(secret))
		rawStd := base64.RawStdEncoding.EncodeToString([]byte(secret))
		urlStd := base64.URLEncoding.EncodeToString([]byte(secret))
		rawURL := base64.RawURLEncoding.EncodeToString([]byte(secret))
		jsonEsc, _ := json.Marshal(secret)
		jsonSecret := strings.Trim(string(jsonEsc), `"`)
		respText := strings.Join([]string{
			"raw=" + secret,
			"q=" + url.QueryEscape(secret),
			"path=" + url.PathEscape(secret),
			"json=" + jsonSecret,
			"std=" + std,
			"rawStd=" + rawStd,
			"url=" + urlStd,
			"rawURL=" + rawURL,
			"basic=" + basicSent,
		}, "\n")
		_, _ = io.WriteString(w, respText)
	}))

	auditCh := make(chan string, 10)
	var auditMu sync.Mutex
	var audited []string
	audit := func(h string) {
		auditMu.Lock()
		audited = append(audited, h)
		auditMu.Unlock()
		select {
		case auditCh <- h:
		default:
		}
	}
	srv, _ := newProxyForTest(t, pki, snap, audit)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	rawPathSecret := url.PathEscape(secret)
	querySecret := url.QueryEscape(secret)
	jsonRaw, _ := json.Marshal(secret)
	jsonSecret := strings.Trim(string(jsonRaw), `"`)
	basicSent := base64.StdEncoding.EncodeToString([]byte(secret + ":pass"))
	reqBody := fmt.Sprintf(`{"secret":%q}`, dummy)
	// The placeholder is substituted as a JSON string value by the vault
	// JSON encoder.
	reqBody = fmt.Sprintf(`{"secret":"%s"}`, dummy)
	req := fmt.Sprintf("POST /api/v1/%s/item?first=1&q=%s&last=2 HTTP/1.1\r\n"+
		"Host: plain.example.test\r\n"+
		"Authorization: Basic %s\r\n"+
		"X-Token: %s\r\n"+
		"Content-Type: application/json\r\n"+
		"Content-Length: %d\r\n"+
		"Connection: close\r\n\r\n%s",
		dummy, dummy, base64.StdEncoding.EncodeToString([]byte(dummy+":pass")), dummy, len(reqBody), reqBody)

	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte(req))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	if resp.Header.Get("X-Secret") != dummy {
		t.Fatalf("响应头未清洗：%q", resp.Header.Get("X-Secret"))
	}
	if strings.Contains(string(body), secret) {
		t.Fatalf("响应正文仍包含真实凭据：%s", body)
	}
	if !strings.Contains(string(body), "raw="+dummy) || !strings.Contains(string(body), "basic="+dummy) {
		t.Fatalf("响应正文未替换为占位令牌：%s", body)
	}
	leakForms := []string{
		url.QueryEscape(secret),
		url.PathEscape(secret),
		jsonSecret,
		base64.StdEncoding.EncodeToString([]byte(secret)),
		base64.RawStdEncoding.EncodeToString([]byte(secret)),
		base64.URLEncoding.EncodeToString([]byte(secret)),
		base64.RawURLEncoding.EncodeToString([]byte(secret)),
		basicSent,
	}
	for _, form := range leakForms {
		if form != "" && bytes.Contains(body, []byte(form)) {
			t.Fatalf("响应正文仍包含凭据编码形式 %q：%s", form, body)
		}
	}
	if got := resp.TransferEncoding; len(got) == 0 || got[0] != "chunked" {
		t.Fatalf("清洗后的响应应为 chunked：%v", got)
	}
	if resp.Header.Get("Content-Length") != "" {
		t.Fatalf("清洗后的响应应删除 Content-Length：%q", resp.Header.Get("Content-Length"))
	}

	mu.Lock()
	defer mu.Unlock()
	wantPath := "/api/v1/" + rawPathSecret + "/item"
	if seen.path != wantPath {
		t.Fatalf("上游路径 = %q，期望 %q", seen.path, wantPath)
	}
	wantQuery := "first=1&q=" + querySecret + "&last=2"
	if seen.rawQuery != wantQuery {
		t.Fatalf("上游查询 = %q，期望 %q", seen.rawQuery, wantQuery)
	}
	if seen.token != secret {
		t.Fatalf("上游 X-Token = %q", seen.token)
	}
	if seen.authBasic != "Basic "+basicSent {
		t.Fatalf("上游 Authorization = %q，期望 Basic %s", seen.authBasic, basicSent)
	}
	expectedBody := fmt.Sprintf("{\"secret\":\"%s\"}", jsonSecret)
	if seen.body != expectedBody {
		t.Fatalf("上游正文 = %q，期望 %q", seen.body, expectedBody)
	}
	auditMu.Lock()
	if len(audited) == 0 || audited[0] != "plain.example.test" {
		t.Fatalf("审计主机名不正确：%v", audited)
	}
	auditMu.Unlock()
}

func TestLocalPlainHTTPDefaultDeniesApplyToHTTP(t *testing.T) {
	pki := newTestPKI(t)
	secret := "http-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "http", Secret: secret, Dummy: dummy,
		Hosts: []string{"deny.example.test"}, ApplyToHTTP: false,
	}
	snap := mustSnapshot(t, 1, cred)
	var gotHeader, gotBody atomic.Value
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotHeader.Store(r.Header.Get("X-Token"))
		gotBody.Store(string(b))
		_, _ = io.WriteString(w, string(b))
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	body := "token=" + dummy
	writeAllTest(t, conn, []byte(fmt.Sprintf("POST / HTTP/1.1\r\nHost: deny.example.test\r\nX-Token: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", dummy, len(body), body)))
	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	if gotHeader.Load().(string) != dummy || gotBody.Load().(string) != body {
		t.Fatalf("apply_to_http=false 时不应替换：%v %v", gotHeader.Load(), gotBody.Load())
	}
	if string(respBody) != body {
		t.Fatalf("响应应原样返回：%q", respBody)
	}
}

func TestLocalHTTPSHTTP1ReplacementAndCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "tls-secret-123"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "tls", Secret: secret, Dummy: dummy,
		Hosts: []string{"app.example.test"},
	}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var gotProto int
	var gotHost, gotHeader, gotPath, gotQuery string
	var gotBody string
	upstream := startTLSHTTPUpstream(t, pki, []string{"app.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotProto = r.ProtoMajor
		gotHost = r.Host
		gotHeader = r.Header.Get("X-Api-Key")
		gotPath = r.URL.EscapedPath()
		gotQuery = r.URL.RawQuery
		gotBody = string(b)
		mu.Unlock()
		w.Header().Set("X-Echo", secret)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "echo "+secret+" "+dummy+" end")
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyTLS(t, proxyAddr, "app.example.test", proxyRoots, []string{"http/1.1"})
	defer conn.Close()
	body := "payload=" + dummy
	req := fmt.Sprintf("POST /v1/items/abc?token=%s HTTP/1.1\r\nHost: app.example.test\r\nX-Api-Key: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", dummy, dummy, len(body), body)
	writeAllTest(t, conn, []byte(req))
	br := bufio.NewReader(conn)
	resp, respBody := readHTTPResponseRaw(t, br, "POST")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	if resp.Header.Get("X-Echo") != dummy {
		t.Fatalf("响应头未清洗：%q", resp.Header.Get("X-Echo"))
	}
	wantBody := "echo " + dummy + " " + dummy + " end"
	if string(respBody) != wantBody {
		t.Fatalf("响应正文 = %q，期望 %q", respBody, wantBody)
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("清洗后的响应应为 chunked：%v", resp.TransferEncoding)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotProto != 1 || gotHost != "app.example.test" || gotHeader != secret || gotPath != "/v1/items/abc" || gotQuery != "token="+secret || gotBody != "payload="+secret {
		t.Fatalf("上游请求不符合预期：proto=%d host=%q header=%q path=%q query=%q body=%q", gotProto, gotHost, gotHeader, gotPath, gotQuery, gotBody)
	}
}

func TestLocalHTTPSHTTP2ClientToHTTP2AndHTTP1Upstreams(t *testing.T) {
	for _, upstreamH2 := range []bool{true, false} {
		name := "upstream-h1"
		nextProtos := []string{"http/1.1"}
		if upstreamH2 {
			name = "upstream-h2"
			nextProtos = []string{"h2", "http/1.1"}
		}
		t.Run(name, func(t *testing.T) {
			pki := newTestPKI(t)
			secret := "h2-secret-" + name
			dummy := mustDummy(t)
			cred := vault.Credential{Name: "h2", Secret: secret, Dummy: dummy, Hosts: []string{"h2.example.test"}}
			snap := mustSnapshot(t, 1, cred)
			var mu sync.Mutex
			var protoMajor int
			var gotHeader, gotQuery, gotBody string
			upstream := startTLSHTTPUpstream(t, pki, []string{"h2.example.test"}, nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				protoMajor = r.ProtoMajor
				gotHeader = r.Header.Get("X-Token")
				gotQuery = r.URL.RawQuery
				gotBody = string(b)
				mu.Unlock()
				w.Header().Set("X-Echo", secret)
				w.Header().Set("Content-Type", "text/plain")
				_, _ = io.WriteString(w, "resp "+secret)
			}))
			srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			client := newProxyHTTPClient(t, proxyAddr, "h2.example.test", proxyRoots, true)
			body := "body=" + dummy
			req, err := http.NewRequest("POST", "https://h2.example.test/v2/x?k="+dummy, strings.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("X-Token", dummy)
			req.Header.Set("Content-Type", "text/plain")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			respBody, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			if resp.ProtoMajor != 2 {
				t.Fatalf("客户端协议 = %d，期望 HTTP/2", resp.ProtoMajor)
			}
			if resp.StatusCode != 200 {
				t.Fatalf("状态码 = %d", resp.StatusCode)
			}
			if resp.Header.Get("X-Echo") != dummy {
				t.Fatalf("响应头未清洗：%q", resp.Header.Get("X-Echo"))
			}
			if string(respBody) != "resp "+dummy {
				t.Fatalf("响应正文 = %q", respBody)
			}
			if resp.Header.Get("Content-Length") != "" {
				t.Fatalf("HTTP/2 清洗响应不应有 content-length：%q", resp.Header.Get("Content-Length"))
			}
			mu.Lock()
			defer mu.Unlock()
			wantProto := 1
			if upstreamH2 {
				wantProto = 2
			}
			if protoMajor != wantProto {
				t.Fatalf("上游协议 = %d，期望 %d", protoMajor, wantProto)
			}
			if gotHeader != secret || gotQuery != "k="+secret || gotBody != "body="+secret {
				t.Fatalf("上游替换结果：%q %q %q", gotHeader, gotQuery, gotBody)
			}
		})
	}
}

func TestLocalHTTPSHTTP1ClientToHTTP2Upstream(t *testing.T) {
	pki := newTestPKI(t)
	secret := "up-h2-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "u", Secret: secret, Dummy: dummy, Hosts: []string{"mix.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	var protoSeen atomic.Int64
	upstream := startTLSHTTPUpstream(t, pki, []string{"mix.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		protoSeen.Store(int64(r.ProtoMajor))
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyTLS(t, proxyAddr, "mix.example.test", proxyRoots, []string{"http/1.1"})
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: mix.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 || string(body) != dummy {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, body)
	}
	if protoSeen.Load() != 2 {
		t.Fatalf("上游协议 = %d，期望 HTTP/2", protoSeen.Load())
	}
}
