package proto

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func startCountingUpstream(t *testing.T, pki *testPKI, hosts []string, handler http.Handler) (*testUpstream, *atomic.Int64) {
	t.Helper()
	var accepts atomic.Int64
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serveLn := ln
	var tlsCfg *tls.Config
	if pki != nil {
		tlsCfg = &tls.Config{Certificates: []tls.Certificate{pki.leaf(t, hosts...)}, NextProtos: []string{"http/1.1"}}
		serveLn = tls.NewListener(ln, tlsCfg)
	}
	srv := &http.Server{
		Handler:   handler,
		TLSConfig: tlsCfg,
		ConnState: func(_ net.Conn, st http.ConnState) {
			if st == http.StateNew {
				accepts.Add(1)
			}
		},
	}
	go func() { _ = srv.Serve(serveLn) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	return &testUpstream{addr: netip.MustParseAddrPort(ln.Addr().String()), server: srv, listener: ln}, &accepts
}

func proxyHTTPSRequest(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, dummy string) (int, string) {
	t.Helper()
	resp, body := sendTLSReq(t, proxyAddr, sni, roots, "GET",
		"GET / HTTP/1.1\r\nHost: "+sni+"\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	return resp.StatusCode, string(body)
}

func TestLocalUpstreamPoolKeyIsolationAndCloseIdleConnections(t *testing.T) {
	pki := newTestPKI(t)
	dummy := mustDummy(t)
	snap := mustSnapshot(t, 1, vault.Credential{Name: "pool", Secret: "pool-secret", Dummy: dummy, Hosts: []string{"a.example.test", "b.example.test"}})
	upstream, accepts := startCountingUpstream(t, pki, []string{"a.example.test", "b.example.test"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	check := func(sni string, want int64) {
		t.Helper()
		if status, body := proxyHTTPSRequest(t, proxyAddr, sni, proxyRoots, dummy); status != 200 || body != "ok" {
			t.Fatalf("%s 请求失败：%d %q", sni, status, body)
		}
		if accepts.Load() != want {
			t.Fatalf("%s 后连接数 = %d，期望 %d", sni, accepts.Load(), want)
		}
	}
	check("a.example.test", 1)
	check("b.example.test", 2)
	check("a.example.test", 2)
	srv.CloseIdleConnectionsForHosts([]string{"a.example.test"})
	check("a.example.test", 3)
	check("b.example.test", 3)
	srv.CloseIdleConnections()
	check("b.example.test", 4)
}

func TestLocalPlainHTTPCloseIdleConnectionsForHosts(t *testing.T) {
	pki := newTestPKI(t)
	dummyA, dummyB := mustDummy(t), mustDummy(t)
	snap := mustSnapshot(t, 1,
		vault.Credential{Name: "a", Secret: "plain-pool-secret", Dummy: dummyA, Hosts: []string{"a.example.test"}, ApplyToHTTP: true},
		vault.Credential{Name: "b", Secret: "plain-pool-secret", Dummy: dummyB, Hosts: []string{"b.example.test"}, ApplyToHTTP: true},
	)
	upstream, accepts := startCountingUpstream(t, nil, nil, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	check := func(host, tok string, want int64) {
		t.Helper()
		resp, body := sendPlainReq(t, proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: "+host+"\r\nX-Token: "+tok+"\r\nConnection: close\r\n\r\n")
		if resp.StatusCode != 200 || string(body) != "ok" {
			t.Fatalf("%s 请求失败：%d %q", host, resp.StatusCode, body)
		}
		if accepts.Load() != want {
			t.Fatalf("%s 后连接数 = %d，期望 %d", host, accepts.Load(), want)
		}
	}
	check("a.example.test", dummyA, 1)
	check("b.example.test", dummyB, 2)
	check("a.example.test", dummyA, 2)
	srv.CloseIdleConnectionsForHosts([]string{"a.example.test"})
	check("a.example.test", dummyA, 3)
	check("b.example.test", dummyB, 3)
}

func TestLocalUpstreamPoolBounded(t *testing.T) {
	pki := newTestPKI(t)
	dummy := mustDummy(t)
	hosts := make([]string, 10)
	for i := range hosts {
		hosts[i] = fmt.Sprintf("p%d.example.test", i)
	}
	snap := mustSnapshot(t, 1, vault.Credential{Name: "poolb", Secret: "bounded-secret", Dummy: dummy})
	upstream, _ := startCountingUpstream(t, pki, hosts, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	srv, proxyRoots, ca := newProxyForTestWithOptions(t, pki, snap, nil, Options{MaxPoolEntries: 3})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	for _, h := range hosts {
		if status, body := proxyHTTPSRequest(t, proxyAddr, h, proxyRoots, dummy); status != 200 || body != "ok" {
			t.Fatalf("%s 请求失败：%d %q", h, status, body)
		}
	}
	srv.pool.mu.Lock()
	n := srv.pool.cache.Len()
	srv.pool.mu.Unlock()
	if n > 3 || ca.leafCacheLen() > leafCacheCapacity {
		t.Fatalf("缓存超出上限：pool=%d leaf=%d", n, ca.leafCacheLen())
	}
}

func TestLocalConcurrentConnections(t *testing.T) {
	pki := newTestPKI(t)
	secret, dummy := "concurrent-secret", mustDummy(t)
	const workers = 12
	hosts := make([]string, workers)
	for i := range hosts {
		hosts[i] = fmt.Sprintf("c%d.example.test", i)
	}
	snap := mustSnapshot(t, 1, vault.Credential{Name: "conc", Secret: secret, Dummy: dummy, CleanResponse: true})
	upstream, _ := startCountingUpstream(t, pki, hosts, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(15 * time.Millisecond)
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := range workers {
		wg.Add(1)
		go func(host string) {
			defer wg.Done()
			raw, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
			if err != nil {
				errCh <- err
				return
			}
			defer raw.Close()
			tlsConn := tls.Client(raw, &tls.Config{ServerName: host, RootCAs: proxyRoots, NextProtos: []string{"http/1.1"}})
			_ = tlsConn.SetDeadline(time.Now().Add(8 * time.Second))
			if err := tlsConn.Handshake(); err != nil {
				errCh <- err
				return
			}
			if _, err := io.WriteString(tlsConn, "GET / HTTP/1.1\r\nHost: "+host+"\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"); err != nil {
				errCh <- err
				return
			}
			resp, err := http.ReadResponse(bufio.NewReader(tlsConn), &http.Request{Method: "GET"})
			if err != nil {
				errCh <- err
				return
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil || resp.StatusCode != 200 || string(body) != dummy {
				errCh <- fmt.Errorf("%s 响应错误：err=%v status=%d body=%q", host, err, resp.StatusCode, body)
			}
		}(hosts[i])
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestLocalLargeResponseCleaningNotTruncated(t *testing.T) {
	secret, dummy := "large-response-secret", mustDummy(t)
	prefix, suffix := strings.Repeat("x", 300*1024), strings.Repeat("y", 300*1024)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, prefix+secret+suffix+secret)
	}), vault.Credential{Name: "bigresp", Secret: secret, Dummy: dummy, Hosts: []string{"bigresp.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: bigresp.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	want := prefix + dummy + suffix + dummy
	if resp.StatusCode != 200 || string(body) != want || strings.Contains(string(body), secret) ||
		len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" || resp.Header.Get("Content-Length") != "" {
		t.Fatalf("大响应清洗错误：status=%d len=%d want=%d te=%v cl=%q", resp.StatusCode, len(body), len(want), resp.TransferEncoding, resp.Header.Get("Content-Length"))
	}
}

func TestLocalCloseIdleConnectionsSuffixMatching(t *testing.T) {
	pki := newTestPKI(t)
	dummy := mustDummy(t)
	hosts := []string{"sub.a.example.test", "deep.sub.a.example.test", "b.example.test", "nota.example.test"}
	snap := mustSnapshot(t, 1, vault.Credential{Name: "suf", Secret: "suf-secret", Dummy: dummy, Hosts: hosts})
	upstream, accepts := startCountingUpstream(t, pki, hosts, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	check := func(sni string, want int64) {
		t.Helper()
		if status, body := proxyHTTPSRequest(t, proxyAddr, sni, proxyRoots, dummy); status != 200 || body != "ok" {
			t.Fatalf("%s 请求失败：%d %q", sni, status, body)
		}
		if accepts.Load() != want {
			t.Fatalf("%s 后连接数 = %d，期望 %d", sni, accepts.Load(), want)
		}
	}
	check("sub.a.example.test", 1)
	check("deep.sub.a.example.test", 2)
	check("b.example.test", 3)
	check("nota.example.test", 4)

	// Closing "a.example.test" must close sub.a.example.test and deep.sub.a.example.test,
	// while keeping b.example.test and nota.example.test pooled!
	srv.CloseIdleConnectionsForHosts([]string{"a.example.test"})
	check("b.example.test", 4)
	check("nota.example.test", 4)
	check("sub.a.example.test", 5)
	check("deep.sub.a.example.test", 6)
}
