package proto

import (
	"bufio"
	"bytes"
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

type countingListener struct {
	net.Listener
	count atomic.Int32
}

func (l *countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		l.count.Add(1)
	}
	return c, err
}

func startCountingTLSHTTPUpstream(t *testing.T, pki *testPKI, hosts []string, handler http.Handler) (*testUpstream, *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cert := pki.leaf(t, hosts...)
	tlsCfg := &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"http/1.1"}}
	tlsLn := tls.NewListener(ln, tlsCfg)
	cl := &countingListener{Listener: tlsLn}
	srv := &http.Server{Handler: handler, TLSConfig: tlsCfg}
	go func() { _ = srv.Serve(cl) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	ap := ln.Addr().(*net.TCPAddr)
	addr, _ := netip.ParseAddrPort(ap.String())
	return &testUpstream{addr: addr, server: srv, listener: ln}, &cl.count
}

func proxyHTTPSRequest(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, dummy string) (int, string) {
	t.Helper()
	conn := dialProxyTLS(t, proxyAddr, sni, roots, []string{"http/1.1"})
	defer conn.Close()
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: "+sni+"\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	return resp.StatusCode, string(body)
}

func TestLocalUpstreamPoolKeyIsolationAndCloseIdleConnections(t *testing.T) {
	pki := newTestPKI(t)
	secret := "pool-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "pool", Secret: secret, Dummy: dummy, Hosts: []string{"a.example.test", "b.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	upstream, accepts := startCountingTLSHTTPUpstream(t, pki, []string{"a.example.test", "b.example.test"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "ok")
	}))
	srv, proxyRoots := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	do := func(sni string) {
		t.Helper()
		status, body := proxyHTTPSRequest(t, proxyAddr, sni, proxyRoots, dummy)
		if status != 200 || body != "ok" {
			t.Fatalf("%s 请求失败：%d %q", sni, status, body)
		}
	}

	do("a.example.test")
	if accepts.Load() != 1 {
		t.Fatalf("a 首次请求后上游连接数 = %d，期望 1", accepts.Load())
	}
	do("b.example.test")
	if accepts.Load() != 2 {
		t.Fatalf("b 首次请求后上游连接数 = %d，期望 2（按 SNI 隔离）", accepts.Load())
	}
	do("a.example.test")
	if accepts.Load() != 2 {
		t.Fatalf("a 第二次请求应复用连接，连接数 = %d", accepts.Load())
	}

	srv.CloseIdleConnectionsForHosts([]string{"a.example.test"})
	do("a.example.test")
	if accepts.Load() != 3 {
		t.Fatalf("关闭 a 空闲连接后应新建连接，连接数 = %d", accepts.Load())
	}
	do("b.example.test")
	if accepts.Load() != 3 {
		t.Fatalf("关闭 a 的空闲连接不应影响 b 的复用，连接数 = %d", accepts.Load())
	}

	srv.CloseIdleConnections()
	do("b.example.test")
	if accepts.Load() != 4 {
		t.Fatalf("全部关闭空闲连接后 b 应新建连接，连接数 = %d", accepts.Load())
	}
}

func TestLocalPlainHTTPCloseIdleConnectionsForHosts(t *testing.T) {
	pki := newTestPKI(t)
	secret := "plain-pool-secret"
	dummyA := mustDummy(t)
	dummyB := mustDummy(t)
	credA := vault.Credential{Name: "a", Secret: secret, Dummy: dummyA, Hosts: []string{"a.example.test"}, ApplyToHTTP: true}
	credB := vault.Credential{Name: "b", Secret: secret, Dummy: dummyB, Hosts: []string{"b.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, credA, credB)

	var accepts atomic.Int64
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr := netip.MustParseAddrPort(ln.Addr().String())
	httpSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			_, _ = io.WriteString(w, "ok")
		}),
		ConnState: func(_ net.Conn, st http.ConnState) {
			if st == http.StateNew {
				accepts.Add(1)
			}
		},
	}
	go func() { _ = httpSrv.Serve(ln) }()
	defer httpSrv.Close()

	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, addr)

	do := func(host, tok string) {
		t.Helper()
		conn := dialProxyPlain(t, proxyAddr)
		req := "GET / HTTP/1.1\r\nHost: " + host + "\r\nX-Token: " + tok + "\r\nConnection: close\r\n\r\n"
		writeAllTest(t, conn, []byte(req))
		br := bufio.NewReader(conn)
		resp, body := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 || string(body) != "ok" {
			t.Fatalf("%s 请求失败：%d %q", host, resp.StatusCode, body)
		}
	}

	do("a.example.test", dummyA)
	if accepts.Load() != 1 {
		t.Fatalf("a 首次请求后上游连接数 = %d，期望 1", accepts.Load())
	}
	do("b.example.test", dummyB)
	if accepts.Load() != 2 {
		t.Fatalf("b 首次请求后上游连接数 = %d，期望 2", accepts.Load())
	}
	do("a.example.test", dummyA)
	if accepts.Load() != 2 {
		t.Fatalf("a 第二次请求应复用连接，连接数 = %d", accepts.Load())
	}

	srv.CloseIdleConnectionsForHosts([]string{"a.example.test"})
	do("a.example.test", dummyA)
	if accepts.Load() != 3 {
		t.Fatalf("关闭 a 明文空闲连接后应新建连接，连接数 = %d", accepts.Load())
	}
	do("b.example.test", dummyB)
	if accepts.Load() != 3 {
		t.Fatalf("关闭 a 明文空闲连接不应影响 b 的复用，连接数 = %d", accepts.Load())
	}
}

func TestLocalUpstreamPoolBounded(t *testing.T) {
	pki := newTestPKI(t)
	secret := "bounded-secret"
	dummy := mustDummy(t)
	var hosts []string
	for i := 0; i < 10; i++ {
		hosts = append(hosts, fmt.Sprintf("p%d.example.test", i))
	}
	cred := vault.Credential{Name: "poolb", Secret: secret, Dummy: dummy}
	snap := mustSnapshot(t, 1, cred)
	upstream, _ := startCountingTLSHTTPUpstream(t, pki, hosts, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	opts := Options{MaxPoolEntries: 3}
	srv, proxyRoots, ca := newProxyForTestWithOptions(t, pki, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	for _, h := range hosts {
		status, body := proxyHTTPSRequest(t, proxyAddr, h, proxyRoots, dummy)
		if status != 200 || body != "ok" {
			t.Fatalf("%s 请求失败：%d %q", h, status, body)
		}
	}
	srv.pool.mu.Lock()
	n := len(srv.pool.entries)
	srv.pool.mu.Unlock()
	if n > 3 {
		t.Fatalf("上游连接池条目未受限于 3：%d", n)
	}
	if ca.leafCacheLen() > leafCacheCapacity {
		t.Fatalf("叶证书缓存未受限：%d", ca.leafCacheLen())
	}
}

func TestLocalConcurrentConnections(t *testing.T) {
	pki := newTestPKI(t)
	secret := "concurrent-secret"
	dummy := mustDummy(t)
	const workers = 12
	var hosts []string
	for i := 0; i < workers; i++ {
		hosts = append(hosts, fmt.Sprintf("c%d.example.test", i))
	}
	cred := vault.Credential{Name: "conc", Secret: secret, Dummy: dummy}
	snap := mustSnapshot(t, 1, cred)
	upstream, _ := startCountingTLSHTTPUpstream(t, pki, hosts, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(15 * time.Millisecond)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, secret)
	}))
	srv, proxyRoots, _ := newProxyForTestWithCA(t, pki, snap, nil, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			host := fmt.Sprintf("c%d.example.test", i)
			raw, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
			if err != nil {
				errCh <- err
				return
			}
			defer raw.Close()
			tlsConn := tls.Client(raw, &tls.Config{ServerName: host, RootCAs: proxyRoots, NextProtos: []string{"http/1.1"}})
			_ = tlsConn.SetDeadline(time.Now().Add(8 * time.Second))
			if err := tlsConn.Handshake(); err != nil {
				errCh <- fmt.Errorf("%s 握手失败：%w", host, err)
				return
			}
			_, err = io.WriteString(tlsConn, "GET / HTTP/1.1\r\nHost: "+host+"\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
			if err != nil {
				errCh <- err
				return
			}
			resp, err := http.ReadResponse(bufio.NewReader(tlsConn), &http.Request{Method: "GET"})
			if err != nil {
				errCh <- fmt.Errorf("%s 读取响应失败：%w", host, err)
				return
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				errCh <- err
				return
			}
			if resp.StatusCode != 200 || string(body) != dummy {
				errCh <- fmt.Errorf("%s 响应错误：%d %q", host, resp.StatusCode, body)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

type testHandlerFunc struct {
	name   string
	detect func(prefix []byte, dst Addr) bool
	serve  func(ctx Context, stream Stream) error
}

func (h *testHandlerFunc) Name() string { return h.name }
func (h *testHandlerFunc) Detect(prefix []byte, dst Addr) bool {
	return h.detect(prefix, dst)
}
func (h *testHandlerFunc) Serve(ctx Context, stream Stream) error {
	return h.serve(ctx, stream)
}

func TestLocalDispatcherCustomHandlerAndRawFallback(t *testing.T) {
	pki := newTestPKI(t)
	snap := mustSnapshot(t, 1)
	echo, received := startEchoUpstream(t)

	// 1) Custom handler accepts 'Z' and writes a response itself.
	writeHandler := &testHandlerFunc{
		name: "custom-z",
		detect: func(prefix []byte, dst Addr) bool {
			return len(prefix) > 0 && prefix[0] == 'Z'
		},
		serve: func(ctx Context, stream Stream) error {
			_, err := stream.Writer().Write([]byte("CUSTOM"))
			return err
		},
	}
	opts := Options{Handlers: []ProtocolHandler{writeHandler}}
	srv, proxyRoots, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, echo.addr)
	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn, []byte("ZHELLO"))
	got := make([]byte, 6)
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatal(err)
	}
	if string(got) != "CUSTOM" {
		t.Fatalf("自定义处理器响应 = %q", got)
	}
	_ = conn.Close()
	if len(received()) != 0 {
		t.Fatal("自定义处理器处理时不应转发到上游")
	}

	// 2) A handler that returns ErrNotHandled before writing allows the next
	// handler to run.
	errNotHandled := &testHandlerFunc{
		name: "not-handled",
		detect: func(prefix []byte, dst Addr) bool {
			return len(prefix) > 0 && prefix[0] == 'Y'
		},
		serve: func(ctx Context, stream Stream) error {
			return ErrNotHandled
		},
	}
	second := &testHandlerFunc{
		name: "second-y",
		detect: func(prefix []byte, dst Addr) bool {
			return len(prefix) > 0 && prefix[0] == 'Y'
		},
		serve: func(ctx Context, stream Stream) error {
			_, err := stream.Writer().Write([]byte("SECOND"))
			return err
		},
	}
	opts2 := Options{Handlers: []ProtocolHandler{errNotHandled, second}}
	srv2, _, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts2)
	proxyAddr2 := startProxyFront(t, srv2, echo.addr)
	conn2 := dialProxyPlain(t, proxyAddr2)
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn2, []byte("YHELLO"))
	got2 := make([]byte, 6)
	if _, err := io.ReadFull(conn2, got2); err != nil {
		t.Fatal(err)
	}
	if string(got2) != "SECOND" {
		t.Fatalf("ErrNotHandled 后未尝试下一个处理器：%q", got2)
	}
	_ = conn2.Close()

	// 3) ErrNotHandled with no further handler falls back to original raw
	// forwarding, preserving the consumed prefix.
	opts3 := Options{Handlers: []ProtocolHandler{errNotHandled}}
	srv3, _, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts3)
	proxyAddr3 := startProxyFront(t, srv3, echo.addr)
	conn3 := dialProxyPlain(t, proxyAddr3)
	_ = conn3.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn3, []byte("YHELLO-RAW"))
	want := []byte("YHELLO-RAW")
	back := make([]byte, len(want))
	if _, err := io.ReadFull(conn3, back); err != nil {
		t.Fatalf("回退原始转发失败：%v", err)
	}
	if !bytes.Equal(back, want) {
		t.Fatalf("回退原始转发 = %q", back)
	}
	_ = conn3.Close()
	_ = proxyRoots
	if err := srv.Dispatcher().Register(writeHandler); err == nil {
		t.Fatal("重复注册处理器应返回错误")
	}
}

func TestLocalLargeResponseCleaningNotTruncated(t *testing.T) {
	pki := newTestPKI(t)
	secret := "large-response-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "bigresp", Secret: secret, Dummy: dummy, Hosts: []string{"bigresp.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)
	prefix := strings.Repeat("x", 300*1024)
	suffix := strings.Repeat("y", 300*1024)
	plain := prefix + secret + suffix + secret
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, plain)
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)
	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte("GET / HTTP/1.1\r\nHost: bigresp.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, body := readHTTPResponseRaw(t, br, "GET")
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 = %d", resp.StatusCode)
	}
	want := prefix + dummy + suffix + dummy
	if string(body) != want || strings.Contains(string(body), secret) {
		t.Fatalf("大响应清洗不完整：len=%d want=%d", len(body), len(want))
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" || resp.Header.Get("Content-Length") != "" {
		t.Fatalf("清洗后应改为 chunked：te=%v cl=%q", resp.TransferEncoding, resp.Header.Get("Content-Length"))
	}
}
