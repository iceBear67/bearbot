package proto

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

type testPKI struct {
	caCert *x509.Certificate
	caKey  *ecdsa.PrivateKey
	roots  *x509.CertPool
}

func newTestPKI(t *testing.T) *testPKI {
	t.Helper()
	now := time.Now()
	der, key, err := signECDSACert(&x509.Certificate{
		Subject:               pkix.Name{CommonName: "test upstream CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return &testPKI{caCert: cert, caKey: key, roots: pool}
}

func (p *testPKI) leaf(t *testing.T, hosts ...string) tls.Certificate {
	t.Helper()
	now := time.Now()
	der, key, err := signECDSACert(&x509.Certificate{
		Subject:               pkix.Name{CommonName: hosts[0]},
		DNSNames:              hosts,
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}, p.caCert, p.caKey)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

type testUpstream struct {
	addr     netip.AddrPort
	server   *http.Server
	listener net.Listener
}

func startHTTPServer(t *testing.T, handler http.Handler, tlsCfg *tls.Config) *testUpstream {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serveLn := ln
	if tlsCfg != nil {
		serveLn = tls.NewListener(ln, tlsCfg)
	}
	srv := &http.Server{Handler: handler, TLSConfig: tlsCfg}
	go func() { _ = srv.Serve(serveLn) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	return &testUpstream{addr: netip.MustParseAddrPort(ln.Addr().String()), server: srv, listener: ln}
}

func startHTTPUpstream(t *testing.T, handler http.Handler) *testUpstream {
	t.Helper()
	return startHTTPServer(t, handler, nil)
}

func startTLSHTTPUpstream(t *testing.T, pki *testPKI, hosts, nextProtos []string, handler http.Handler) *testUpstream {
	t.Helper()
	tlsCfg := &tls.Config{Certificates: []tls.Certificate{pki.leaf(t, hosts...)}, NextProtos: nextProtos}
	return startHTTPServer(t, handler, tlsCfg)
}

func newProxyWithSnapshotFunc(t *testing.T, pki *testPKI, snapshot func() *vault.Snapshot, audit func(string, string), opts Options) (*Server, *x509.CertPool, *CA) {
	t.Helper()
	certPEM, keyPEM, err := GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	ca, err := ParseCA(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	proxyRoots := x509.NewCertPool()
	proxyRoots.AddCert(ca.Certificate())
	opts.Snapshot = snapshot
	opts.CA = ca
	opts.Audit = audit
	if pki != nil && opts.UpstreamRootCAs == nil {
		opts.UpstreamRootCAs = pki.roots
	}
	srv, err := NewServer(opts)
	if err != nil {
		t.Fatal(err)
	}
	return srv, proxyRoots, ca
}

func newProxyForTestWithOptions(t *testing.T, pki *testPKI, snap *vault.Snapshot, audit func(string, string), opts Options) (*Server, *x509.CertPool, *CA) {
	t.Helper()
	return newProxyWithSnapshotFunc(t, pki, func() *vault.Snapshot { return snap }, audit, opts)
}

func newProxyForTest(t *testing.T, pki *testPKI, snap *vault.Snapshot, audit func(string, string)) (*Server, *x509.CertPool) {
	t.Helper()
	srv, roots, _ := newProxyForTestWithOptions(t, pki, snap, audit, Options{})
	return srv, roots
}

type testProxyEnv struct {
	pki       *testPKI
	srv       *Server
	roots     *x509.CertPool
	ca        *CA
	upstream  *testUpstream
	proxyAddr string
}

func newHTTPProxyEnv(t *testing.T, handler http.Handler, creds ...vault.Credential) *testProxyEnv {
	t.Helper()
	pki := newTestPKI(t)
	up := startHTTPUpstream(t, handler)
	srv, roots, ca := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, creds...), nil, Options{})
	return &testProxyEnv{pki: pki, srv: srv, roots: roots, ca: ca, upstream: up, proxyAddr: startProxyFront(t, srv, up.addr)}
}

func newTLSProxyEnv(t *testing.T, hosts, nextProtos []string, handler http.Handler, creds ...vault.Credential) *testProxyEnv {
	t.Helper()
	pki := newTestPKI(t)
	up := startTLSHTTPUpstream(t, pki, hosts, nextProtos, handler)
	srv, roots, ca := newProxyForTestWithOptions(t, pki, mustSnapshot(t, 1, creds...), nil, Options{})
	return &testProxyEnv{pki: pki, srv: srv, roots: roots, ca: ca, upstream: up, proxyAddr: startProxyFront(t, srv, up.addr)}
}

func startTCPUpstream(t *testing.T, serve func(net.Conn)) *testUpstream {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				serve(conn)
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return &testUpstream{addr: netip.MustParseAddrPort(ln.Addr().String()), listener: ln}
}

func startRawCaptureUpstream(t *testing.T) (*testUpstream, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var requests []string
	u := startTCPUpstream(t, func(conn net.Conn) {
		br := bufio.NewReader(conn)
		var raw []byte
		cl := 0
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return
			}
			raw = append(raw, line...)
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				break
			}
			if lower := strings.ToLower(trimmed); strings.HasPrefix(lower, "content-length:") {
				v, perr := strconv.Atoi(strings.TrimSpace(trimmed[len("content-length:"):]))
				if perr != nil {
					return
				}
				cl = v
			}
		}
		if cl > 0 {
			body := make([]byte, cl)
			if _, err := io.ReadFull(br, body); err != nil {
				return
			}
			raw = append(raw, body...)
		}
		mu.Lock()
		requests = append(requests, string(raw))
		mu.Unlock()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
	})
	return u, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), requests...)
	}
}

func startEchoUpstream(t *testing.T) (*testUpstream, func() []byte) {
	t.Helper()
	var mu sync.Mutex
	var received []byte
	u := startTCPUpstream(t, func(conn net.Conn) {
		buf := make([]byte, 16*1024)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				mu.Lock()
				received = append(received, buf[:n]...)
				mu.Unlock()
				if _, werr := conn.Write(buf[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	})
	return u, func() []byte {
		mu.Lock()
		defer mu.Unlock()
		return append([]byte(nil), received...)
	}
}

func startTLSEchoUpstream(t *testing.T, cert tls.Certificate, nextProtos []string) (*testUpstream, *atomic.Int32) {
	t.Helper()
	var handshakes atomic.Int32
	cfg := &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: nextProtos}
	u := startTCPUpstream(t, func(conn net.Conn) {
		tc := tls.Server(conn, cfg)
		if err := tc.Handshake(); err != nil {
			return
		}
		handshakes.Add(1)
		_, _ = io.Copy(tc, tc)
	})
	return u, &handshakes
}

func startProxyFront(t *testing.T, srv *Server, dst netip.AddrPort) string {
	t.Helper()
	return startTCPUpstream(t, func(conn net.Conn) {
		_ = srv.ServeConn(context.Background(), conn, dst)
	}).addr.String()
}

func mustDummy(t *testing.T) string {
	t.Helper()
	d, err := vault.NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func mustSnapshot(t *testing.T, version int64, creds ...vault.Credential) *vault.Snapshot {
	t.Helper()
	s, err := vault.NewSnapshot(version, creds)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func dialProxyTLS(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, alpn []string) *tls.Conn {
	t.Helper()
	raw, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn := tls.Client(raw, &tls.Config{ServerName: sni, RootCAs: roots, NextProtos: alpn})
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	if err := conn.Handshake(); err != nil {
		_ = conn.Close()
		t.Fatalf("TLS 握手失败：%v", err)
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	return conn
}

func dialProxyPlain(t *testing.T, proxyAddr string) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func writeAllTest(t *testing.T, w io.Writer, data []byte) {
	t.Helper()
	if _, err := w.Write(data); err != nil {
		t.Fatalf("写入失败：%v", err)
	}
}

func readHTTPResponseRaw(t *testing.T, br *bufio.Reader, method string) (*http.Response, []byte) {
	t.Helper()
	resp, err := http.ReadResponse(br, &http.Request{Method: method})
	if err != nil {
		t.Fatalf("解析响应失败：%v", err)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		_ = resp.Body.Close()
		t.Fatalf("读取响应正文失败：%v", err)
	}
	if err := resp.Body.Close(); err != nil {
		t.Fatalf("关闭响应正文失败：%v", err)
	}
	return resp, body
}

func sendPlainReq(t *testing.T, proxyAddr, method, rawReq string) (*http.Response, []byte) {
	t.Helper()
	conn := dialProxyPlain(t, proxyAddr)
	writeAllTest(t, conn, []byte(rawReq))
	return readHTTPResponseRaw(t, bufio.NewReader(conn), method)
}

func sendTLSReq(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, method, rawReq string) (*http.Response, []byte) {
	t.Helper()
	conn := dialProxyTLS(t, proxyAddr, sni, roots, []string{"http/1.1"})
	defer conn.Close()
	writeAllTest(t, conn, []byte(rawReq))
	return readHTTPResponseRaw(t, bufio.NewReader(conn), method)
}

func newProxyHTTPClient(t *testing.T, proxyAddr, sni string, roots *x509.CertPool, h2 bool) *http.Client {
	t.Helper()
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp4", proxyAddr)
		},
		TLSClientConfig:    &tls.Config{ServerName: sni, RootCAs: roots},
		ForceAttemptHTTP2:  h2,
		DisableCompression: true,
	}
	if !h2 {
		tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}
}

func doHTTPReq(t *testing.T, client *http.Client, method, rawURL string, headers map[string]string, body io.Reader) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		_ = resp.Body.Close()
		t.Fatal(err)
	}
	if err := resp.Body.Close(); err != nil {
		t.Fatal(err)
	}
	return resp, data
}

func compressData(t *testing.T, kind string, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	var w io.WriteCloser
	var err error
	switch kind {
	case "gzip":
		w = gzip.NewWriter(&buf)
	case "zlib":
		w = zlib.NewWriter(&buf)
	case "flate":
		w, err = flate.NewWriter(&buf, flate.DefaultCompression)
	default:
		t.Fatalf("unknown compression kind %q", kind)
	}
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func decompressData(t *testing.T, kind string, data []byte) []byte {
	t.Helper()
	var r io.ReadCloser
	var err error
	switch kind {
	case "gzip":
		r, err = gzip.NewReader(bytes.NewReader(data))
	case "zlib":
		r, err = zlib.NewReader(bytes.NewReader(data))
	case "flate":
		r = flate.NewReader(bytes.NewReader(data))
	default:
		t.Fatalf("unknown compression kind %q", kind)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("等待条件超时")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
