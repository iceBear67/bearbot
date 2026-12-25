package proto

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

type connectRecord struct{ target, auth string }

type testConnectProxy struct {
	addr        string
	mu          sync.Mutex
	records     []connectRecord
	requireAuth string
	failStatus  int
}

func startTestConnectProxy(t *testing.T, requireAuth string, failStatus int) *testConnectProxy {
	t.Helper()
	p := &testConnectProxy{requireAuth: requireAuth, failStatus: failStatus}
	u := startTCPUpstream(t, p.serve)
	p.addr = u.addr.String()
	return p
}

func (p *testConnectProxy) serve(conn net.Conn) {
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
	requireAuth, failStatus := p.requireAuth, p.failStatus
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
	return append([]connectRecord(nil), p.records...)
}

func TestLocalUpstreamProxyHTTPSMITMAndAuth(t *testing.T) {
	pki := newTestPKI(t)
	secret, dummy := "proxy-secret-123", mustDummy(t)
	proxy := startTestConnectProxy(t, "Basic "+base64.StdEncoding.EncodeToString([]byte("alice:p@ss:w/rd")), 0)

	var mu sync.Mutex
	var gotHeader, gotQuery string
	upstream := startTLSHTTPUpstream(t, pki, []string{"app.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotHeader, gotQuery = r.Header.Get("X-Api-Key"), r.URL.RawQuery
		mu.Unlock()
		w.Header().Set("X-Echo", secret)
		_, _ = io.WriteString(w, "body "+secret)
	}))
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, vault.Credential{
		Name: "proxy", Secret: secret, Dummy: dummy, Hosts: []string{"app.example.test"}, CleanResponse: true,
	}), nil, Options{UpstreamProxy: proxy.url("alice", "p@ss:w/rd")})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	resp, body := sendTLSReq(t, proxyAddr, "app.example.test", proxyRoots, "GET",
		"GET /v1?k="+dummy+" HTTP/1.1\r\nHost: app.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || string(body) != "body "+dummy || resp.Header.Get("X-Echo") != dummy {
		t.Fatalf("response = %d %q header=%q", resp.StatusCode, body, resp.Header.Get("X-Echo"))
	}
	mu.Lock()
	if gotHeader != secret || gotQuery != "k="+secret {
		t.Fatalf("upstream request header=%q query=%q", gotHeader, gotQuery)
	}
	mu.Unlock()
	records := proxy.recorded()
	if len(records) == 0 || records[0].target != upstream.addr.String() || records[0].auth == "" {
		t.Fatalf("proxy records = %+v", records)
	}
}

func TestLocalUpstreamProxyHTTP2(t *testing.T) {
	pki := newTestPKI(t)
	secret, dummy := "h2-proxy-secret", mustDummy(t)
	proxy := startTestConnectProxy(t, "", 0)
	var mu sync.Mutex
	var gotHeader, gotQuery string
	upstream := startTLSHTTPUpstream(t, pki, []string{"h2proxy.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotHeader, gotQuery = r.Header.Get("X-Token"), r.URL.RawQuery
		mu.Unlock()
		_, _ = io.WriteString(w, "resp "+secret)
	}))
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, vault.Credential{
		Name: "h2", Secret: secret, Dummy: dummy, Hosts: []string{"h2proxy.example.test"}, CleanResponse: true,
	}), nil, Options{UpstreamProxy: proxy.url("", "")})
	client := newProxyHTTPClient(t, startProxyFront(t, srv, upstream.addr), "h2proxy.example.test", proxyRoots, true)
	resp, body := doHTTPReq(t, client, "GET", "https://h2proxy.example.test/v2?k="+dummy, map[string]string{"X-Token": dummy}, nil)
	mu.Lock()
	defer mu.Unlock()
	records := proxy.recorded()
	if resp.ProtoMajor != 2 || resp.StatusCode != 200 || string(body) != "resp "+dummy ||
		gotHeader != secret || gotQuery != "k="+secret || len(records) == 0 || records[0].target != upstream.addr.String() {
		t.Fatalf("H2 proxy mismatch: proto=%d status=%d body=%q hdr=%q q=%q recs=%+v", resp.ProtoMajor, resp.StatusCode, body, gotHeader, gotQuery, records)
	}
}

func TestLocalUpstreamProxyPlainHTTPAndRawPassthrough(t *testing.T) {
	t.Run("plain http replacement", func(t *testing.T) {
		secret, dummy := "plain-proxy-secret", mustDummy(t)
		proxy := startTestConnectProxy(t, "", 0)
		var mu sync.Mutex
		var gotHeader string
		upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			gotHeader = r.Header.Get("X-Api-Key")
			mu.Unlock()
			_, _ = io.WriteString(w, "resp "+secret)
		}))
		srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
			Name: "plain", Secret: secret, Dummy: dummy, Hosts: []string{"http.example.test"}, ApplyToHTTP: true, CleanResponse: true,
		}), nil, Options{UpstreamProxy: proxy.url("", "")})
		resp, body := sendPlainReq(t, startProxyFront(t, srv, upstream.addr), "GET",
			"GET / HTTP/1.1\r\nHost: http.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n")
		mu.Lock()
		defer mu.Unlock()
		if records := proxy.recorded(); resp.StatusCode != 200 || string(body) != "resp "+dummy || gotHeader != secret ||
			len(records) == 0 || records[0].target != upstream.addr.String() {
			t.Fatalf("plain proxy mismatch: status=%d body=%q hdr=%q recs=%+v", resp.StatusCode, body, gotHeader, records)
		}
	})

	t.Run("tls passthrough", func(t *testing.T) {
		pki := newTestPKI(t)
		proxy := startTestConnectProxy(t, "", 0)
		upstream := startTLSHTTPUpstream(t, pki, []string{"raw.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, "raw-ok")
		}))
		srv, _, _ := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, vault.Credential{
			Name: "other", Secret: "unused", Dummy: mustDummy(t), Hosts: []string{"other.example.test"},
		}), nil, Options{UpstreamProxy: proxy.url("", "")})
		resp, body := sendTLSReq(t, startProxyFront(t, srv, upstream.addr), "raw.example.test", pki.roots, "GET",
			"GET / HTTP/1.1\r\nHost: raw.example.test\r\nConnection: close\r\n\r\n")
		if records := proxy.recorded(); resp.StatusCode != 200 || string(body) != "raw-ok" ||
			len(records) == 0 || records[0].target != upstream.addr.String() {
			t.Fatalf("passthrough proxy mismatch: status=%d body=%q recs=%+v", resp.StatusCode, body, records)
		}
	})
}

func TestLocalUpstreamProxyFailureDoesNotFallBack(t *testing.T) {
	for _, tc := range []struct {
		name, requireAuth, proxyUser, proxyPass string
		failStatus                              int
	}{
		{"authentication rejected", "Basic " + base64.StdEncoding.EncodeToString([]byte("right:secret")), "wrong", "secret", 0},
		{"proxy error status", "", "", "", http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			secret, dummy := "never-sent-secret", mustDummy(t)
			proxy := startTestConnectProxy(t, tc.requireAuth, tc.failStatus)
			var hits int
			upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits++
				_, _ = io.WriteString(w, "unexpected")
			}))
			srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
				Name: "fail", Secret: secret, Dummy: dummy, Hosts: []string{"fail.example.test"}, ApplyToHTTP: true,
			}), nil, Options{UpstreamProxy: proxy.url(tc.proxyUser, tc.proxyPass)})
			resp, body := sendPlainReq(t, startProxyFront(t, srv, upstream.addr), "GET",
				"GET / HTTP/1.1\r\nHost: fail.example.test\r\nX-Api-Key: "+dummy+"\r\nConnection: close\r\n\r\n")
			records := proxy.recorded()
			if resp.StatusCode != http.StatusBadGateway || strings.Contains(string(body), secret) || hits != 0 ||
				len(records) == 0 || (tc.proxyUser != "" && records[0].auth == "") {
				t.Fatalf("proxy failure mismatch: status=%d body=%q hits=%d recs=%+v", resp.StatusCode, body, hits, records)
			}
		})
	}

	t.Run("HTTPS MITM CONNECT failure returns 502 without fallback", func(t *testing.T) {
		pki := newTestPKI(t)
		secret, dummy := "mitm-proxy-fail-secret", mustDummy(t)
		proxy := startTestConnectProxy(t, "", http.StatusProxyAuthRequired)
		var hits atomic.Int32
		upstream := startTLSHTTPUpstream(t, pki, []string{"mitmfail.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			_, _ = io.WriteString(w, secret)
		}))
		srv, roots, _ := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, vault.Credential{
			Name: "mf", Secret: secret, Dummy: dummy, Hosts: []string{"mitmfail.example.test"}, CleanResponse: true,
		}), nil, Options{UpstreamProxy: proxy.url("", "")})
		resp, body := sendTLSReq(t, startProxyFront(t, srv, upstream.addr), "mitmfail.example.test", roots, "GET",
			"GET / HTTP/1.1\r\nHost: mitmfail.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
		if resp.StatusCode != http.StatusBadGateway || len(body) != 0 || bytes.Contains(body, []byte(secret)) ||
			hits.Load() != 0 || len(proxy.recorded()) == 0 {
			t.Fatalf("HTTPS MITM CONNECT failure: status=%d body=%q hits=%d recs=%+v", resp.StatusCode, body, hits.Load(), proxy.recorded())
		}
	})

	t.Run("raw TLS passthrough CONNECT failure does not fall back", func(t *testing.T) {
		pki := newTestPKI(t)
		proxy := startTestConnectProxy(t, "", http.StatusForbidden)
		var hits atomic.Int32
		upstream := startTLSHTTPUpstream(t, pki, []string{"rawfail.example.test"}, []string{"http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			_, _ = io.WriteString(w, "should-not-reach")
		}))
		srv, _, _ := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, vault.Credential{
			Name: "other", Secret: "unused", Dummy: mustDummy(t), Hosts: []string{"other.example.test"},
		}), nil, Options{UpstreamProxy: proxy.url("", "")})
		rawConn, err := net.DialTimeout("tcp4", startProxyFront(t, srv, upstream.addr), 5*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer rawConn.Close()
		tlsConn := tls.Client(rawConn, &tls.Config{ServerName: "rawfail.example.test", RootCAs: pki.roots})
		_ = tlsConn.SetDeadline(time.Now().Add(5 * time.Second))
		if err := tlsConn.Handshake(); err == nil {
			t.Fatal("raw TLS passthrough succeeded despite proxy CONNECT failure")
		}
		if hits.Load() != 0 || len(proxy.recorded()) == 0 {
			t.Fatalf("raw TLS passthrough fell back or bypassed proxy: hits=%d recs=%+v", hits.Load(), proxy.recorded())
		}
	})
}

func TestUpstreamProxyParseValidation(t *testing.T) {
	for _, raw := range []string{
		"socks5://127.0.0.1:1080", "https://127.0.0.1:8443", "http://",
		"http://host:0", "http://host:70000", "http://user:supersecret@host:bad",
		"http://host:3128/path", "http://host:3128?x=1", "http://host:3128#frag", " http://host:3128",
	} {
		srv, err := NewServer(Options{Snapshot: func() *vault.Snapshot { return nil }, CA: &CA{}, UpstreamProxy: raw})
		if err == nil || strings.Contains(err.Error(), "supersecret") {
			t.Fatalf("invalid upstream_proxy %q: srv=%+v err=%v", raw, srv, err)
		}
		if err := ValidateUpstreamProxy(raw); err == nil {
			t.Fatalf("ValidateUpstreamProxy accepted %q", raw)
		}
	}
	if p, err := parseUpstreamProxy(""); err != nil || p != nil {
		t.Fatalf("empty upstream_proxy = %+v, %v", p, err)
	}
	for _, tc := range []struct {
		raw, wantAddr string
	}{
		{"http://127.0.0.1:3128", "127.0.0.1:3128"},
		{"http://127.0.0.1:3128/", "127.0.0.1:3128"},
		{"http://proxy.example.test", "proxy.example.test:80"},
		{"http://[::1]:3128", "[::1]:3128"},
		{"http://[2001:db8::1]", "[2001:db8::1]:80"},
	} {
		p, err := parseUpstreamProxy(tc.raw)
		if err != nil || p == nil || p.addr != tc.wantAddr {
			t.Fatalf("parseUpstreamProxy(%q) = %+v err=%v, want addr %q", tc.raw, p, err, tc.wantAddr)
		}
	}
}

func TestUpstreamProxyReaderConnPipelinedBytesAndCloseWrite(t *testing.T) {
	peerGot := make(chan string, 1)
	peer := startTCPUpstream(t, func(conn net.Conn) {
		br := bufio.NewReader(conn)
		req, err := http.ReadRequest(br)
		if err != nil || req.Method != http.MethodConnect {
			return
		}
		// Send CONNECT 200 and initial tunneled bytes in a single write so bufio.Reader buffers pipelined bytes.
		_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\nPIPED-BANNER:")
		// Wait for client half-close (CloseWrite), then send trailing bytes before closing.
		clientData, _ := io.ReadAll(br)
		peerGot <- string(clientData)
		_, _ = io.WriteString(conn, "AFTER-HALF-CLOSE")
	})

	p, err := parseUpstreamProxy("http://" + peer.addr.String())
	if err != nil {
		t.Fatal(err)
	}
	conn, err := p.dial(context.Background(), &net.Dialer{Timeout: 5 * time.Second}, netip.MustParseAddrPort("198.51.100.1:443"), 5*time.Second)
	if err != nil {
		t.Fatalf("proxy.dial: %v", err)
	}
	defer conn.Close()
	rc, ok := conn.(*readerConn)
	if !ok {
		t.Fatalf("expected *readerConn when proxy pipelines bytes after 200, got %T", conn)
	}
	if _, err := io.WriteString(rc, "client-hello"); err != nil {
		t.Fatal(err)
	}
	if err := rc.CloseWrite(); err != nil {
		t.Fatalf("readerConn.CloseWrite: %v", err)
	}
	got, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("read from readerConn: %v", err)
	}
	if string(got) != "PIPED-BANNER:AFTER-HALF-CLOSE" {
		t.Fatalf("readerConn read = %q, want %q", got, "PIPED-BANNER:AFTER-HALF-CLOSE")
	}
	select {
	case fromClient := <-peerGot:
		if fromClient != "client-hello" {
			t.Fatalf("peer received %q after CloseWrite, want %q", fromClient, "client-hello")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("peer did not observe EOF after readerConn.CloseWrite")
	}

	// Non-closeWriter net.Conn (net.Pipe) returns nil from CloseWrite.
	p1, p2 := net.Pipe()
	defer p1.Close()
	defer p2.Close()
	pipeRC := &readerConn{Conn: p1, r: bufio.NewReader(p1)}
	if err := pipeRC.CloseWrite(); err != nil {
		t.Fatalf("non-closeWriter readerConn.CloseWrite = %v, want nil", err)
	}
}
