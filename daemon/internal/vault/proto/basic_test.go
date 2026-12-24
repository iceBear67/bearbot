package proto

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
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
	otherCert, otherKey, err := GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2][]byte{{[]byte("bad"), keyPEM}, {certPEM, otherKey}, {otherCert, keyPEM}} {
		if _, err := ParseCA(pair[0], pair[1]); err == nil {
			t.Fatal("非法或不匹配的 CA PEM 应返回错误")
		}
	}

	// Additional ParseCA negative cases: multi-cert chain, non-P256 (RSA & P-384), IsCA=false, missing KeyUsageCertSign.
	if _, err := ParseCA(append(append([]byte{}, certPEM...), otherCert...), keyPEM); err == nil {
		t.Fatal("包含多个证书的 CA 链应返回错误")
	}
	now := time.Now().UTC()
	// RSA key CA rejected.
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "rsa-ca"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		KeyUsage: x509.KeyUsageCertSign, BasicConstraintsValid: true, IsCA: true,
	}
	rsaDER, err := x509.CreateCertificate(rand.Reader, rsaTmpl, rsaTmpl, &rsaKey.PublicKey, rsaKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rsaDER}),
		pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(rsaKey)}),
	); err == nil {
		t.Fatal("RSA 私钥 CA 应返回错误")
	}
	// ECDSA P-384 CA rejected.
	p384Key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p384DER, err := x509.CreateCertificate(rand.Reader, rsaTmpl, rsaTmpl, &p384Key.PublicKey, p384Key)
	if err != nil {
		t.Fatal(err)
	}
	p384KeyDER, err := x509.MarshalECPrivateKey(p384Key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: p384DER}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: p384KeyDER}),
	); err == nil {
		t.Fatal("P-384 私钥 CA 应返回错误")
	}
	// IsCA=false rejected.
	nonCADER, nonCAKey, err := signECDSACert(&x509.Certificate{
		Subject: pkix.Name{CommonName: "leaf-only"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, BasicConstraintsValid: true, IsCA: false,
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	nonCAKeyDER, err := x509.MarshalECPrivateKey(nonCAKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: nonCADER}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: nonCAKeyDER}),
	); err == nil {
		t.Fatal("IsCA=false 证书应返回错误")
	}
	// IsCA=true without KeyUsageCertSign rejected.
	noSignDER, noSignKey, err := signECDSACert(&x509.Certificate{
		Subject: pkix.Name{CommonName: "no-certsign"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, BasicConstraintsValid: true, IsCA: true,
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	noSignKeyDER, err := x509.MarshalECPrivateKey(noSignKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCA(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: noSignDER}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: noSignKeyDER}),
	); err == nil {
		t.Fatal("缺少 KeyUsageCertSign 的 CA 证书应返回错误")
	}

	// Nil CA and invalid SNI rejected by LeafCertificate.
	var nilCA *CA
	if nilCA.Certificate() != nil {
		t.Fatal("nil CA Certificate() should be nil")
	}
	if _, err := nilCA.LeafCertificate("example.com"); err == nil {
		t.Fatal("nil CA LeafCertificate should error")
	}
	for _, badSNI := range []string{"", "example.com:443", "bad host", "[::1]"} {
		if _, err := ca.LeafCertificate(badSNI); err == nil {
			t.Fatalf("LeafCertificate accepted invalid SNI %q", badSNI)
		}
	}

	leaf1, err := ca.LeafCertificate("Example.COM.")
	if err != nil {
		t.Fatal(err)
	}
	leaf2, err := ca.LeafCertificate("example.com")
	if err != nil || leaf1 != leaf2 {
		t.Fatalf("相同 SNI 应复用缓存的叶证书：%v", err)
	}
	parsed := leaf1.Leaf
	pub, ok := parsed.PublicKey.(*ecdsa.PublicKey)
	if parsed == nil || len(parsed.DNSNames) != 1 || parsed.DNSNames[0] != "example.com" ||
		parsed.IsCA || parsed.PublicKeyAlgorithm != x509.ECDSA || !ok || pub.Curve != elliptic.P256() ||
		parsed.NotAfter.Sub(parsed.NotBefore) != 7*24*time.Hour {
		t.Fatalf("叶证书属性不正确：%+v", parsed)
	}
	if err := parsed.CheckSignatureFrom(ca.Certificate()); err != nil {
		t.Fatalf("叶证书签名无效：%v", err)
	}
	if err := parsed.VerifyHostname("example.com"); err != nil {
		t.Fatalf("叶证书主机名校验失败：%v", err)
	}

	setExpiry := func(at time.Time) {
		ca.mu.Lock()
		entry, _ := ca.cache.Peek("example.com")
		entry.expiresAt = at
		ca.mu.Unlock()
	}
	setExpiry(time.Now().UTC().Add(-time.Minute))
	renewedExpired, err := ca.LeafCertificate("example.com")
	if err != nil || renewedExpired == leaf1 || !renewedExpired.Leaf.NotAfter.After(time.Now().UTC().Add(6*24*time.Hour)) {
		t.Fatalf("已过期的叶证书应重新签发：%v", err)
	}
	setExpiry(time.Now().UTC().Add(leafRenewBefore / 2))
	renewedSoon, err := ca.LeafCertificate("example.com")
	if err != nil || renewedSoon == renewedExpired {
		t.Fatalf("进入续期窗口的叶证书应重新签发：%v", err)
	}
	if validAgain, err := ca.LeafCertificate("example.com"); err != nil || validAgain != renewedSoon {
		t.Fatalf("有效叶证书应继续复用缓存：%v", err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 64*40)
	for w := range 64 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := range 40 {
				if _, err := ca.LeafCertificate(fmt.Sprintf("h%d-%d.example.test", id, i%5)); err != nil {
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
	for i := range leafCacheCapacity + 200 {
		if _, err := ca.LeafCertificate(fmt.Sprintf("many-%d.example.test", i)); err != nil {
			t.Fatal(err)
		}
	}
	if ca.leafCacheLen() > leafCacheCapacity {
		t.Fatalf("叶证书缓存超过上限：%d", ca.leafCacheLen())
	}
}

func TestLocalPlainHTTPReplacementAndResponseCleaning(t *testing.T) {
	pki := newTestPKI(t)
	secret := "p@ss word/+=?"
	dummy := mustDummy(t)
	cred := vault.Credential{
		Name: "plain", Secret: secret, Dummy: dummy,
		Hosts: []string{"plain.example.test"}, ApplyToHTTP: true, CleanResponse: true,
	}

	basicSent := base64.StdEncoding.EncodeToString([]byte(secret + ":pass"))
	jsonRaw, _ := json.Marshal(secret)
	jsonSecret := strings.Trim(string(jsonRaw), `"`)
	leakForms := []string{
		secret, url.QueryEscape(secret), url.PathEscape(secret), jsonSecret,
		base64.StdEncoding.EncodeToString([]byte(secret)),
		base64.RawStdEncoding.EncodeToString([]byte(secret)),
		base64.URLEncoding.EncodeToString([]byte(secret)),
		base64.RawURLEncoding.EncodeToString([]byte(secret)),
		basicSent,
	}

	var mu sync.Mutex
	var seen struct{ path, rawQuery, token, authBasic, body string }
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen.path, seen.rawQuery, seen.token, seen.authBasic, seen.body =
			r.URL.EscapedPath(), r.URL.RawQuery, r.Header.Get("X-Token"), r.Header.Get("Authorization"), string(body)
		mu.Unlock()
		w.Header().Set("X-Secret", secret)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "raw="+strings.Join(leakForms, "\n")+"\nbasic="+basicSent)
	}))

	var auditMu sync.Mutex
	var audited []vault.AuditEvent
	srv, _ := newProxyForTest(t, pki, mustSnapshot(t, 1, cred), func(credName, h string) {
		auditMu.Lock()
		audited = append(audited, vault.AuditEvent{Credential: credName, Host: h})
		auditMu.Unlock()
	})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	reqBody := fmt.Sprintf(`{"secret":"%s"}`, dummy)
	req := fmt.Sprintf("POST /api/v1/%s/item?first=1&q=%s&last=2 HTTP/1.1\r\n"+
		"Host: plain.example.test\r\nAuthorization: Basic %s\r\nX-Token: %s\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		dummy, dummy, base64.StdEncoding.EncodeToString([]byte(dummy+":pass")), dummy, len(reqBody), reqBody)

	resp, body := sendPlainReq(t, proxyAddr, "POST", req)
	if resp.StatusCode != 200 || resp.Header.Get("X-Secret") != dummy {
		t.Fatalf("响应错误：status=%d X-Secret=%q", resp.StatusCode, resp.Header.Get("X-Secret"))
	}
	if !strings.Contains(string(body), "raw="+dummy) || !strings.Contains(string(body), "basic="+dummy) {
		t.Fatalf("响应正文未替换为占位令牌：%s", body)
	}
	for _, form := range leakForms {
		if form != "" && bytes.Contains(body, []byte(form)) {
			t.Fatalf("响应正文仍包含凭据编码形式 %q：%s", form, body)
		}
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" || resp.Header.Get("Content-Length") != "" {
		t.Fatalf("清洗后的响应应为 chunked 且删除 CL：te=%v cl=%q", resp.TransferEncoding, resp.Header.Get("Content-Length"))
	}

	mu.Lock()
	defer mu.Unlock()
	if seen.path != "/api/v1/"+url.PathEscape(secret)+"/item" ||
		seen.rawQuery != "first=1&q="+url.QueryEscape(secret)+"&last=2" ||
		seen.token != secret || seen.authBasic != "Basic "+basicSent ||
		seen.body != fmt.Sprintf(`{"secret":"%s"}`, jsonSecret) {
		t.Fatalf("上游请求不匹配：%+v", seen)
	}
	auditMu.Lock()
	if len(audited) == 0 || audited[0] != (vault.AuditEvent{Credential: "plain", Host: "plain.example.test"}) {
		t.Fatalf("审计记录不正确：%v", audited)
	}
	auditMu.Unlock()
}

func TestLocalPlainHTTPDefaultDeniesApplyToHTTP(t *testing.T) {
	dummy := mustDummy(t)
	var gotHeader, gotBody atomic.Value
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotHeader.Store(r.Header.Get("X-Token"))
		gotBody.Store(string(b))
		_, _ = io.WriteString(w, string(b))
	}), vault.Credential{Name: "http", Secret: "http-secret", Dummy: dummy, Hosts: []string{"deny.example.test"}})

	body := "token=" + dummy
	resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
		"POST / HTTP/1.1\r\nHost: deny.example.test\r\nX-Token: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		dummy, len(body), body))
	if resp.StatusCode != 200 || gotHeader.Load().(string) != dummy || gotBody.Load().(string) != body || string(respBody) != body {
		t.Fatalf("apply_to_http=false 不应替换：status=%d h=%v b=%v resp=%q", resp.StatusCode, gotHeader.Load(), gotBody.Load(), respBody)
	}
}

func TestLocalHTTPSHTTP1ReplacementAndCleaning(t *testing.T) {
	secret, dummy := "tls-secret-123", mustDummy(t)
	var mu sync.Mutex
	var gotProto int
	var gotHost, gotHeader, gotPath, gotQuery, gotBody string
	env := newTLSProxyEnv(t, []string{"app.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotProto, gotHost, gotHeader, gotPath, gotQuery, gotBody =
			r.ProtoMajor, r.Host, r.Header.Get("X-Api-Key"), r.URL.EscapedPath(), r.URL.RawQuery, string(b)
		mu.Unlock()
		w.Header().Set("X-Echo", secret)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "echo "+secret+" "+dummy+" end")
	}), vault.Credential{Name: "tls", Secret: secret, Dummy: dummy, Hosts: []string{"app.example.test"}, CleanResponse: true})

	body := "payload=" + dummy
	resp, respBody := sendTLSReq(t, env.proxyAddr, "app.example.test", env.roots, "POST", fmt.Sprintf(
		"POST /v1/items/abc?token=%s HTTP/1.1\r\nHost: app.example.test\r\nX-Api-Key: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		dummy, dummy, len(body), body))
	if resp.StatusCode != 200 || resp.Header.Get("X-Echo") != dummy ||
		string(respBody) != "echo "+dummy+" "+dummy+" end" ||
		len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("HTTPS HTTP/1.1 响应错误：status=%d echo=%q body=%q te=%v", resp.StatusCode, resp.Header.Get("X-Echo"), respBody, resp.TransferEncoding)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotProto != 1 || gotHost != "app.example.test" || gotHeader != secret || gotPath != "/v1/items/abc" || gotQuery != "token="+secret || gotBody != "payload="+secret {
		t.Fatalf("上游请求不符合预期：proto=%d host=%q header=%q path=%q query=%q body=%q", gotProto, gotHost, gotHeader, gotPath, gotQuery, gotBody)
	}
}

func TestLocalHTTPSHTTP2ClientToHTTP2AndHTTP1Upstreams(t *testing.T) {
	for _, tc := range []struct {
		name       string
		nextProtos []string
		wantProto  int
	}{
		{"upstream-h2", []string{"h2", "http/1.1"}, 2},
		{"upstream-h1", []string{"http/1.1"}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			secret, dummy := "h2-secret-"+tc.name, mustDummy(t)
			var mu sync.Mutex
			var protoMajor int
			var gotHeader, gotQuery, gotBody string
			env := newTLSProxyEnv(t, []string{"h2.example.test"}, tc.nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				protoMajor, gotHeader, gotQuery, gotBody = r.ProtoMajor, r.Header.Get("X-Token"), r.URL.RawQuery, string(b)
				mu.Unlock()
				w.Header().Set("X-Echo", secret)
				w.Header().Set("Content-Type", "text/plain")
				_, _ = io.WriteString(w, "resp "+secret)
			}), vault.Credential{Name: "h2", Secret: secret, Dummy: dummy, Hosts: []string{"h2.example.test"}, CleanResponse: true})

			client := newProxyHTTPClient(t, env.proxyAddr, "h2.example.test", env.roots, true)
			resp, respBody := doHTTPReq(t, client, "POST", "https://h2.example.test/v2/x?k="+dummy,
				map[string]string{"X-Token": dummy, "Content-Type": "text/plain"}, strings.NewReader("body="+dummy))
			if resp.ProtoMajor != 2 || resp.StatusCode != 200 || resp.Header.Get("X-Echo") != dummy ||
				string(respBody) != "resp "+dummy || resp.Header.Get("Content-Length") != "" {
				t.Fatalf("HTTP/2 响应错误：proto=%d status=%d echo=%q body=%q cl=%q", resp.ProtoMajor, resp.StatusCode, resp.Header.Get("X-Echo"), respBody, resp.Header.Get("Content-Length"))
			}
			mu.Lock()
			defer mu.Unlock()
			if protoMajor != tc.wantProto || gotHeader != secret || gotQuery != "k="+secret || gotBody != "body="+secret {
				t.Fatalf("上游替换结果不符：proto=%d %q %q %q", protoMajor, gotHeader, gotQuery, gotBody)
			}
		})
	}
}

func TestLocalHTTPSHTTP1ClientToHTTP2Upstream(t *testing.T) {
	secret, dummy := "up-h2-secret", mustDummy(t)
	var protoSeen atomic.Int64
	env := newTLSProxyEnv(t, []string{"mix.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		protoSeen.Store(int64(r.ProtoMajor))
		_, _ = io.WriteString(w, secret)
	}), vault.Credential{Name: "u", Secret: secret, Dummy: dummy, Hosts: []string{"mix.example.test"}, CleanResponse: true})

	resp, body := sendTLSReq(t, env.proxyAddr, "mix.example.test", env.roots, "GET",
		"GET / HTTP/1.1\r\nHost: mix.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || string(body) != dummy || protoSeen.Load() != 2 {
		t.Fatalf("响应错误：status=%d body=%q proto=%d", resp.StatusCode, body, protoSeen.Load())
	}
}
