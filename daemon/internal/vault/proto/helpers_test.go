package proto

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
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

type testPKI struct {
	caCert *x509.Certificate
	caKey  *ecdsa.PrivateKey
	roots  *x509.CertPool
}

func newTestPKI(t *testing.T) *testPKI {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "test upstream CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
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
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: hosts[0]},
		DNSNames:              hosts,
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, p.caCert, &key.PublicKey, p.caKey)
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

func startHTTPUpstream(t *testing.T, handler http.Handler) *testUpstream {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	ap := ln.Addr().(*net.TCPAddr)
	addr, err := netip.ParseAddrPort(ap.String())
	if err != nil {
		t.Fatal(err)
	}
	return &testUpstream{addr: addr, server: srv, listener: ln}
}

func startTLSHTTPUpstream(t *testing.T, pki *testPKI, hosts []string, nextProtos []string, handler http.Handler) *testUpstream {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cert := pki.leaf(t, hosts...)
	tlsCfg := &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: nextProtos}
	tlsLn := tls.NewListener(ln, tlsCfg)
	srv := &http.Server{Handler: handler, TLSConfig: tlsCfg}
	go func() { _ = srv.Serve(tlsLn) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	ap := ln.Addr().(*net.TCPAddr)
	addr, err := netip.ParseAddrPort(ap.String())
	if err != nil {
		t.Fatal(err)
	}
	return &testUpstream{addr: addr, server: srv, listener: ln}
}

func newProxyForTest(t *testing.T, pki *testPKI, snap *vault.Snapshot, audit func(string, string)) (*Server, *x509.CertPool) {
	srv, roots, _ := newProxyForTestWithCA(t, pki, snap, audit, nil)
	return srv, roots
}

func newProxyForTestWithOptions(t *testing.T, pki *testPKI, snap *vault.Snapshot, audit func(string, string), opts Options) (*Server, *x509.CertPool, *CA) {
	certPEM, keyPEM, err := GenerateCA()
	if err != nil {
		t.Fatal(err)
	}
	ca, err := ParseCA(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		t.Fatal("无法解析代理根 CA PEM")
	}
	rootCert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	proxyRoots := x509.NewCertPool()
	proxyRoots.AddCert(rootCert)
	opts.Snapshot = func() *vault.Snapshot { return snap }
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

func newProxyForTestWithCA(t *testing.T, pki *testPKI, snap *vault.Snapshot, audit func(string, string), opts *Options) (*Server, *x509.CertPool, *CA) {
	var o Options
	if opts != nil {
		o = *opts
	}
	return newProxyForTestWithOptions(t, pki, snap, audit, o)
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
	block, _ := pem.Decode(certPEM)
	if block == nil {
		t.Fatal("无法解析代理根 CA PEM")
	}
	rootCert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	proxyRoots := x509.NewCertPool()
	proxyRoots.AddCert(rootCert)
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

func startRawCaptureUpstream(t *testing.T) (*testUpstream, func() []string) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var requests []string
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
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
						fmt.Sscanf(strings.TrimSpace(trimmed[len("content-length:"):]), "%d", &cl)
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
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	ap := ln.Addr().(*net.TCPAddr)
	addr, _ := netip.ParseAddrPort(ap.String())
	u := &testUpstream{addr: addr, listener: ln}
	return u, func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := make([]string, len(requests))
		copy(out, requests)
		return out
	}
}

func startEchoUpstream(t *testing.T) (*testUpstream, func() []byte) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var received []byte
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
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
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	ap := ln.Addr().(*net.TCPAddr)
	addr, _ := netip.ParseAddrPort(ap.String())
	u := &testUpstream{addr: addr, listener: ln}
	return u, func() []byte {
		mu.Lock()
		defer mu.Unlock()
		out := make([]byte, len(received))
		copy(out, received)
		return out
	}
}

func startTLSEchoUpstream(t *testing.T, cert tls.Certificate, nextProtos []string) (*testUpstream, *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var handshakes atomic.Int32
	cfg := &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: nextProtos}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				tc := tls.Server(conn, cfg)
				if err := tc.Handshake(); err != nil {
					return
				}
				handshakes.Add(1)
				buf := make([]byte, 16*1024)
				for {
					n, err := tc.Read(buf)
					if n > 0 {
						if _, werr := tc.Write(buf[:n]); werr != nil {
							return
						}
					}
					if err != nil {
						return
					}
				}
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	ap := ln.Addr().(*net.TCPAddr)
	addr, _ := netip.ParseAddrPort(ap.String())
	return &testUpstream{addr: addr, listener: ln}, &handshakes
}

func startProxyFront(t *testing.T, srv *Server, dst netip.AddrPort) string {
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
				_ = srv.ServeConn(context.Background(), conn, dst)
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return ln.Addr().String()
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
	cfg := &tls.Config{ServerName: sni, RootCAs: roots, NextProtos: alpn}
	conn := tls.Client(raw, cfg)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := conn.Handshake(); err != nil {
		_ = conn.Close()
		t.Fatalf("TLS 握手失败：%v", err)
	}
	_ = conn.SetDeadline(time.Time{})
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
		t.Fatalf("读取响应正文失败：%v", err)
	}
	_ = resp.Body.Close()
	return resp, body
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
