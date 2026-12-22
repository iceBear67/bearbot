package proto

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

type connectRecord struct {
	target string
	auth   string
}

type testConnectProxy struct {
	addr string

	mu          sync.Mutex
	records     []connectRecord
	requireAuth string
	failStatus  int
}

func startTestConnectProxy(t *testing.T, requireAuth string, failStatus int) *testConnectProxy {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &testConnectProxy{addr: ln.Addr().String(), requireAuth: requireAuth, failStatus: failStatus}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go p.serve(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return p
}

func (p *testConnectProxy) serve(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if req.Method != http.MethodConnect {
		_, _ = io.WriteString(conn, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
		return
	}
	target := req.RequestURI
	if target == "" {
		target = req.Host
	}
	auth := req.Header.Get("Proxy-Authorization")
	p.mu.Lock()
	p.records = append(p.records, connectRecord{target: target, auth: auth})
	requireAuth := p.requireAuth
	failStatus := p.failStatus
	p.mu.Unlock()
	if failStatus != 0 {
		_, _ = fmt.Fprintf(conn, "HTTP/1.1 %d Proxy Error\r\nContent-Length: 0\r\n\r\n", failStatus)
		return
	}
	if requireAuth != "" && auth != requireAuth {
		_, _ = io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
		return
	}
	upstream, err := net.DialTimeout("tcp4", target, 5*time.Second)
	if err != nil {
		_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	defer upstream.Close()
	if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = io.Copy(upstream, br)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	_, _ = io.Copy(conn, upstream)
	<-done
}

func (p *testConnectProxy) url(user, pass string) string {
	u := url.URL{Scheme: "http", Host: p.addr}
	if user != "" || pass != "" {
		u.User = url.UserPassword(user, pass)
	}
	return u.String()
}

func (p *testConnectProxy) recorded() []connectRecord {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]connectRecord, len(p.records))
	copy(out, p.records)
	return out
}

func TestLocalUpstreamProxyHTTPSMITMAndAuth(t *testing.T) {
	pki := newTestPKI(t)
	secret := "proxy-secret-123"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "proxy", Secret: secret, Dummy: dummy, Hosts: []string{"app.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)
	proxy := startTestConnectProxy(t, "Basic "+base64.StdEncoding.EncodeToString([]byte("alice:p@ss:w/rd")), 0)

	var mu sync.Mutex
	var gotHeader, gotQuery string
	upstream := startTLSHTTPUpstream(t, pki, []string{"app.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotHeader = r.Header.Get("X-Api-Key")
		gotQuery = r.URL.RawQuery
		mu.Unlock()
		w.Header().Set("X-Echo", secret)
		_, _ = io.WriteString(w, "body "+secret)
	}))
	opts := Options{UpstreamProxy: proxy.url("alice", "p@ss:w/rd")}
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyTLS(t, proxyAddr, "app.example.test", proxyRoots, []string{"http/1.1"})
	writeAllTest(t, conn, []byte("GET /v1?k="+dummy+" HTTP/1.1\r\nHost: app.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	_ = conn.Close()
	if resp.StatusCode != 200 || string(body) != "body "+dummy || resp.Header.Get("X-Echo") != dummy {
		t.Fatalf("response = %d %q header=%q", resp.StatusCode, body, resp.Header.Get("X-Echo"))
	}
	mu.Lock()
	if gotHeader != secret || gotQuery != "k="+secret {
		t.Fatalf("upstream request header=%q query=%q", gotHeader, gotQuery)
	}
	mu.Unlock()
	records := proxy.recorded()
	if len(records) == 0 {
		t.Fatal("upstream request did not use the HTTP proxy")
	}
	for _, rec := range records {
		if rec.target != upstream.addr.String() {
			t.Fatalf("CONNECT target = %q, want %q", rec.target, upstream.addr)
		}
		if rec.auth == "" {
			t.Fatal("missing Proxy-Authorization header")
		}
	}
}

func TestLocalUpstreamProxyHTTP2(t *testing.T) {
	pki := newTestPKI(t)
	secret := "h2-proxy-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "h2", Secret: secret, Dummy: dummy, Hosts: []string{"h2proxy.example.test"}, CleanResponse: true}
	snap := mustSnapshot(t, 1, cred)
	proxy := startTestConnectProxy(t, "", 0)
	var mu sync.Mutex
	var gotHeader, gotQuery string
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2proxy.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotHeader = r.Header.Get("X-Token")
		gotQuery = r.URL.RawQuery
		mu.Unlock()
		_, _ = io.WriteString(w, "resp "+secret)
	}))
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, pki, snap, nil, Options{UpstreamProxy: proxy.url("", "")})
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	client := newProxyHTTPClient(t, proxyAddr, "h2proxy.example.test", proxyRoots, true)
	req, err := http.NewRequest("GET", "https://h2proxy.example.test/v2?k="+dummy, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.ProtoMajor != 2 || resp.StatusCode != http.StatusOK || string(body) != "resp "+dummy {
		t.Fatalf("response = proto %d status %d body %q", resp.ProtoMajor, resp.StatusCode, body)
	}
	mu.Lock()
	if gotHeader != secret || gotQuery != "k="+secret {
		t.Fatalf("upstream request header=%q query=%q", gotHeader, gotQuery)
	}
	mu.Unlock()
	records := proxy.recorded()
	if len(records) == 0 {
		t.Fatal("HTTP/2 request did not use the upstream proxy")
	}
	for _, rec := range records {
		if rec.target != upstream.addr.String() {
			t.Fatalf("CONNECT target = %q, want %q", rec.target, upstream.addr)
		}
	}
}

func TestLocalUpstreamProxyPlainHTTPAndRawPassthrough(t *testing.T) {
	t.Run("plain http replacement", func(t *testing.T) {
		secret := "plain-proxy-secret"
		dummy := mustDummy(t)
		cred := vault.Credential{Name: "plain", Secret: secret, Dummy: dummy, Hosts: []string{"http.example.test"}, ApplyToHTTP: true, CleanResponse: true}
		snap := mustSnapshot(t, 1, cred)
		proxy := startTestConnectProxy(t, "", 0)
		var mu sync.Mutex
		var gotHeader string
		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			gotHeader = r.Header.Get("X-Api-Key")
			mu.Unlock()
			_, _ = io.WriteString(w, "resp "+secret)
		}))
		srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), snap, nil, Options{UpstreamProxy: proxy.url("", "")})
		proxyAddr := startProxyFront(t, srv, upstream.addr)
		conn := dialProxyPlain(t, proxyAddr)
		writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: http.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n"))
		resp, body := readHTTPResponseRaw(t, bufio.NewReader(conn), "GET")
		if resp.StatusCode != 200 || string(body) != "resp "+dummy {
			t.Fatalf("response = %d %q", resp.StatusCode, body)
		}
		mu.Lock()
		if gotHeader != secret {
			t.Fatalf("upstream header = %q, want secret", gotHeader)
		}
		mu.Unlock()
		records := proxy.recorded()
		if len(records) == 0 || records[0].target != upstream.addr.String() {
			t.Fatalf("proxy records = %+v", records)
		}
	})

	t.Run("tls passthrough", func(t *testing.T) {
		pki := newTestPKI(t)
		cred := vault.Credential{Name: "other", Secret: "unused", Dummy: mustDummy(t), Hosts: []string{"other.example.test"}}
		snap := mustSnapshot(t, 1, cred)
		proxy := startTestConnectProxy(t, "", 0)
		upstream := startTLSHTTPUpstream(t, pki, []string{"raw.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, "raw-ok")
		}))
		srv, _, _ := newProxyForTestWithOptions(t, pki, snap, nil, Options{UpstreamProxy: proxy.url("", "")})
		proxyAddr := startProxyFront(t, srv, upstream.addr)
		conn := dialProxyTLS(t, proxyAddr, "raw.example.test", pki.roots, []string{"http/1.1"})
		defer conn.Close()
		writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: raw.example.test\r\nConnection: close\r\n\r\n"))
		resp, body := readHTTPResponseRaw(t, bufio.NewReader(conn), "GET")
		if resp.StatusCode != 200 || string(body) != "raw-ok" {
			t.Fatalf("response = %d %q", resp.StatusCode, body)
		}
		records := proxy.recorded()
		if len(records) == 0 || records[0].target != upstream.addr.String() {
			t.Fatalf("proxy records = %+v", records)
		}
	})
}

func TestLocalUpstreamProxyFailureDoesNotFallBack(t *testing.T) {
	cases := []struct {
		name         string
		requireAuth  string
		proxyUser    string
		proxyPass    string
		failStatus   int
		wantAuthSent bool
	}{
		{name: "authentication rejected", requireAuth: "Basic " + base64.StdEncoding.EncodeToString([]byte("right:secret")), proxyUser: "wrong", proxyPass: "secret"},
		{name: "proxy error status", failStatus: http.StatusBadGateway},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			secret := "never-sent-secret"
			dummy := mustDummy(t)
			cred := vault.Credential{Name: "fail", Secret: secret, Dummy: dummy, Hosts: []string{"fail.example.test"}, ApplyToHTTP: true}
			snap := mustSnapshot(t, 1, cred)
			proxy := startTestConnectProxy(t, tc.requireAuth, tc.failStatus)
			var hits int
			upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits++
				_, _ = io.WriteString(w, "unexpected")
			}))
			srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), snap, nil, Options{UpstreamProxy: proxy.url(tc.proxyUser, tc.proxyPass)})
			proxyAddr := startProxyFront(t, srv, upstream.addr)
			conn := dialProxyPlain(t, proxyAddr)
			writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: fail.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n"))
			resp, body := readHTTPResponseRaw(t, bufio.NewReader(conn), "GET")
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("status = %d body=%q, want 502", resp.StatusCode, body)
			}
			if strings.Contains(string(body), secret) {
				t.Fatalf("response leaked secret: %q", body)
			}
			if hits != 0 {
				t.Fatalf("upstream was reached %d times despite proxy failure", hits)
			}
			records := proxy.recorded()
			if len(records) == 0 {
				t.Fatal("proxy did not receive CONNECT")
			}
			if tc.proxyUser != "" && records[0].auth == "" {
				t.Fatal("missing Proxy-Authorization header")
			}
		})
	}
}

func TestUpstreamProxyParseValidation(t *testing.T) {
	bad := []string{
		"socks5://127.0.0.1:1080",
		"https://127.0.0.1:8443",
		"http://",
		"http://host:70000",
		"http://user:supersecret@host:bad",
		"http://host:3128/path",
		"http://host:3128?x=1",
		" http://host:3128",
	}
	for _, raw := range bad {
		srv, err := NewServer(Options{Snapshot: func() *vault.Snapshot { return nil }, CA: &CA{}, UpstreamProxy: raw})
		if err == nil {
			t.Fatalf("NewServer accepted invalid upstream_proxy %q: %+v", raw, srv)
		}
		if strings.Contains(err.Error(), "supersecret") {
			t.Fatalf("error leaked proxy password: %v", err)
		}
	}
	if _, err := NewServer(Options{Snapshot: func() *vault.Snapshot { return nil }, CA: &CA{}, UpstreamProxy: "http://127.0.0.1:3128"}); err != nil {
		t.Fatalf("valid upstream_proxy rejected: %v", err)
	}
}
