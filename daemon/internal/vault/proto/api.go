package proto

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http/httpguts"
)

type Addr = netip.AddrPort

const (
	defaultProbeTimeout          = 2 * time.Second
	defaultHeaderTimeout         = 15 * time.Second
	defaultIdleTimeout           = 120 * time.Second
	defaultDialTimeout           = 10 * time.Second
	defaultHandshakeTimeout      = 10 * time.Second
	defaultResponseHeaderTimeout = 60 * time.Second
	defaultMaxHeaderBytes        = 64 << 10
	defaultMaxClientHelloSize    = 64 << 10
	defaultMaxSmallBody          = 256 << 10
	defaultMaxSSEEventSize       = 256 << 10
	defaultPoolCapacity          = 512
)

type Options struct {
	Snapshot        func() *vault.Snapshot
	CA              *CA
	Audit           func(credential, host string)
	UpstreamRootCAs *x509.CertPool
	UpstreamProxy   string
	ProbeTimeout    time.Duration
	MaxPoolEntries  int
}

type Server struct {
	opts         Options
	rootCAs      *x509.CertPool
	tlsConfig    *tls.Config
	pool         *upstreamPools
	proxy        *upstreamProxy
	probeTimeout time.Duration
}

func NewServer(opts Options) (*Server, error) {
	if opts.Snapshot == nil {
		return nil, errors.New("Options.Snapshot 不能为空")
	}
	if opts.CA == nil {
		return nil, errors.New("Options.CA 不能为空")
	}
	if opts.ProbeTimeout < 0 || opts.MaxPoolEntries < 0 {
		return nil, errors.New("Options 中的超时和容量不能为负")
	}
	proxy, err := parseUpstreamProxy(opts.UpstreamProxy)
	if err != nil {
		return nil, err
	}
	probeTimeout := opts.ProbeTimeout
	if probeTimeout == 0 {
		probeTimeout = defaultProbeTimeout
	}
	s := &Server{
		opts:         opts,
		rootCAs:      opts.UpstreamRootCAs,
		proxy:        proxy,
		probeTimeout: probeTimeout,
		tlsConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"h2", "http/1.1"},
			GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
				if hello == nil || hello.ServerName == "" {
					return nil, errors.New("TLS 客户端未提供 SNI")
				}
				return opts.CA.LeafCertificate(hello.ServerName)
			},
		},
	}
	s.pool = newUpstreamPools(s, opts.MaxPoolEntries)
	return s, nil
}

func (s *Server) snapshot() *vault.Snapshot { return s.opts.Snapshot() }

func (s *Server) auditReplaced(host string, replaced *vault.ReplacedSet) {
	if s.opts.Audit == nil || host == "" || replaced == nil {
		return
	}
	normalized, err := vault.NormalizeHost(host)
	if err != nil {
		return
	}
	for _, name := range replaced.Names() {
		if name != "" {
			s.opts.Audit(name, normalized)
		}
	}
}

func (s *Server) ServeConn(ctx context.Context, client net.Conn, dst netip.AddrPort) error {
	if client == nil {
		return errors.New("客户端连接不能为空")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if !dst.IsValid() {
		return errors.New("原始目标地址无效")
	}
	defer client.Close()
	defer context.AfterFunc(ctx, func() { _ = client.Close() })()

	snap := s.snapshot()
	if snap == nil {
		return errors.New("凭据快照为空")
	}
	var first [1]byte
	if err := client.SetReadDeadline(time.Now().Add(s.probeTimeout)); err != nil {
		return fmt.Errorf("设置探测超时失败：%w", err)
	}
	n, err := client.Read(first[:])
	if n == 0 {
		if err == io.EOF {
			return nil
		}
		return err
	}
	firstByte := first[0]
	prefix := []byte{firstByte}
	var hello *clientHello
	var sniffedHost string

	if firstByte == tlsRecordTypeHandshake {
		prefix, hello, _ = readTLSClientHello(client, firstByte, defaultMaxClientHelloSize)
		sniffedHost = hello.normalizedSNI()
	} else if firstByte >= 'A' && firstByte <= 'Z' {
		lineBuf := make([]byte, 4096)
		for bytes.IndexByte(prefix, '\n') < 0 && len(prefix) <= defaultMaxHeaderBytes {
			m, rerr := client.Read(lineBuf)
			if m > 0 {
				prefix = append(prefix, lineBuf[:m]...)
				if bytes.IndexByte(prefix, '\n') >= 0 || slices.ContainsFunc(lineBuf[:m], func(b byte) bool {
					return b != '\r' && b != '\n' && (b < 0x20 || b > 0x7e)
				}) {
					break
				}
			}
			if rerr != nil || m == 0 {
				break
			}
		}
	}

	if err := client.SetReadDeadline(time.Time{}); err != nil {
		return err
	}
	var serveErr error
	switch {
	case sniffedHost != "" && hello.allowsALPN():
		if m, merr := snap.Matcher(sniffedHost, vault.SchemeHTTPS); merr == nil && m.HasCandidates() {
			serveErr = s.serveHTTPS(ctx, client, prefix, dst, sniffedHost)
			break
		}
		serveErr = s.rawForward(ctx, client, prefix, dst)
	case isHTTP1Prefix(prefix):
		serveErr = s.serveH1(ctx, client, io.MultiReader(bytes.NewReader(prefix), client), dst, connParams{scheme: vault.SchemeHTTP})
	default:
		serveErr = s.rawForward(ctx, client, prefix, dst)
	}
	if serveErr != nil && sniffedHost != "" {
		return fmt.Errorf("主机 %s：%w", sniffedHost, serveErr)
	}
	return serveErr
}

func (s *Server) serveHTTPS(ctx context.Context, rawConn net.Conn, prefix []byte, dst Addr, sni string) error {
	pc := &readerConn{Conn: rawConn, r: io.MultiReader(bytes.NewReader(prefix), rawConn)}
	tlsConn := tls.Server(pc, s.tlsConfig)
	handshakeCtx, cancel := context.WithTimeout(ctx, defaultHandshakeTimeout)
	defer cancel()
	if err := tlsConn.HandshakeContext(handshakeCtx); err != nil {
		return fmt.Errorf("TLS 握手失败：%w", err)
	}
	_ = tlsConn.SetDeadline(time.Time{})
	state := tlsConn.ConnectionState()
	connSNI, err := normalizeSNI(state.ServerName)
	if err != nil || connSNI != sni {
		_ = tlsConn.Close()
		return errors.New("TLS 握手后的 SNI 与 ClientHello 不一致")
	}
	defer tlsConn.Close()

	switch state.NegotiatedProtocol {
	case "h2":
		return s.serveH2(ctx, tlsConn, dst, sni)
	case "", "http/1.1":
		return s.serveH1(ctx, tlsConn, tlsConn, dst, connParams{scheme: vault.SchemeHTTPS, sni: sni})
	default:
		return fmt.Errorf("协商出未支持的 ALPN 协议 %q", state.NegotiatedProtocol)
	}
}

func isHTTP1Prefix(prefix []byte) bool {
	idx := bytes.IndexByte(prefix, '\n')
	if idx < 0 {
		return false
	}
	_, _, ok := parseRequestLine(strings.TrimSuffix(string(prefix[:idx]), "\r"))
	return ok
}

func parseRequestLine(line string) (method, target string, ok bool) {
	if line == "" || strings.ContainsRune(line, '\r') {
		return "", "", false
	}
	method, rest, found1 := strings.Cut(line, " ")
	target, proto, found2 := strings.Cut(rest, " ")
	if !found1 || !found2 || !httpguts.ValidHeaderFieldName(method) || target == "" || proto != "HTTP/1.1" {
		return "", "", false
	}
	for i := range len(target) {
		if c := target[i]; c < 0x21 || c == 0x7f {
			return "", "", false
		}
	}
	return method, target, true
}

type closeWriter interface {
	CloseWrite() error
}

func relayConns(ctx context.Context, client net.Conn, clientReader io.Reader, upstream io.ReadWriteCloser) error {
	defer context.AfterFunc(ctx, func() {
		_ = client.Close()
		_ = upstream.Close()
	})()
	copySide := func(dst io.Writer, src io.Reader) error {
		_, err := io.Copy(dst, src)
		if err == nil {
			if cw, ok := dst.(closeWriter); ok {
				_ = cw.CloseWrite()
			}
		}
		return err
	}
	errCh := make(chan error, 2)
	go func() { errCh <- copySide(upstream, clientReader) }()
	go func() { errCh <- copySide(client, upstream) }()
	err1 := <-errCh
	if err1 != nil {
		_ = client.Close()
		_ = upstream.Close()
	}
	if err2 := <-errCh; err1 == nil {
		return err2
	}
	return err1
}

func (s *Server) rawForward(ctx context.Context, client net.Conn, prefix []byte, dst Addr) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !dst.IsValid() || dst.Port() == 0 {
		return errors.New("目标地址或端口无效")
	}
	upstream, err := s.dialTarget(ctx, netip.AddrPortFrom(dst.Addr().Unmap(), dst.Port()))
	if err != nil {
		return fmt.Errorf("连接原始目标 %s 失败：%w", dst, err)
	}
	defer upstream.Close()
	if len(prefix) > 0 {
		if _, err := io.Copy(upstream, bytes.NewReader(prefix)); err != nil {
			return fmt.Errorf("写回已读取的客户端字节失败：%w", err)
		}
	}
	return relayConns(ctx, client, client, upstream)
}
