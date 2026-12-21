// Package proto implements the transparent credential proxy protocol handling
// from VAULT_DESIGN 6, 7, 10 and 11: protocol dispatch, TLS termination with
// dynamic leaf certificates, HTTP/1.1 and HTTP/2 request replacement, response
// cleaning and original byte forwarding.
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
	"sync"
	"time"

	"bearbot/daemon/internal/vault"
)

// Addr is the original destination address and port of an accepted connection.
type Addr = netip.AddrPort

// ErrNotHandled may be returned by a ProtocolHandler before it writes anything
// to the client. The dispatcher then tries the next handler or falls back to
// original byte forwarding (VAULT_DESIGN 7.3).
var ErrNotHandled = errors.New("protocol not handled")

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

// Options configures a Server. Snapshot, CA and Audit implement the interfaces
// from VAULT_DESIGN 5.2, 6.2, 6.6 and 7.2.
type Options struct {
	// Snapshot returns the current compiled credential snapshot. The server
	// takes a new snapshot at the start of each request.
	Snapshot func() *vault.Snapshot
	// CA signs leaf certificates for TLS termination.
	CA *CA
	// Audit receives normalized host names observed on TLS and plaintext HTTP
	// connections.
	Audit func(host string)
	// UpstreamRootCAs verifies upstream TLS certificates. Nil uses the system
	// roots.
	UpstreamRootCAs *x509.CertPool
	// UpstreamProxy is an optional HTTP proxy URL ("http://[user:pass@]host[:port]")
	// for every upstream connection; empty connects directly (VAULT_DESIGN 7.4).
	UpstreamProxy string
	// Handlers are extra protocol handlers tried before the built-in HTTP and
	// HTTPS handlers.
	Handlers []ProtocolHandler

	ProbeTimeout          time.Duration
	HeaderTimeout         time.Duration
	IdleTimeout           time.Duration
	DialTimeout           time.Duration
	HandshakeTimeout      time.Duration
	ResponseHeaderTimeout time.Duration
	MaxHeaderBytes        int
	MaxClientHelloSize    int
	MaxSmallBody          int
	MaxSSEEventSize       int
	MaxPoolEntries        int
}

// Context is passed to ProtocolHandler.Serve. It embeds context.Context and
// exposes the connection snapshot and audit callback (VAULT_DESIGN 7.3).
type Context interface {
	context.Context
	Snapshot() *vault.Snapshot
	Audit(host string)
}

// Stream exposes the bytes already read from the client and the connection to
// a ProtocolHandler (VAULT_DESIGN 7.3).
type Stream interface {
	Prefix() []byte
	ClientConn() net.Conn
	OriginalDst() Addr
	Reader() io.Reader
	Writer() io.Writer
	Dial(ctx context.Context, dst Addr) (net.Conn, error)
	Matcher(host string, scheme vault.Scheme) (*vault.Matcher, error)
	Snapshot() *vault.Snapshot
}

// ProtocolHandler is the extension interface from VAULT_DESIGN 7.3.
type ProtocolHandler interface {
	Name() string
	Detect(prefix []byte, dst Addr) bool
	Serve(ctx Context, stream Stream) error
}

// Dispatcher tries registered protocol handlers in order and falls back to raw
// byte forwarding when none accepts a connection.
type Dispatcher struct {
	mu       sync.RWMutex
	handlers []ProtocolHandler
}

// NewDispatcher returns a dispatcher with handlers registered in order.
func NewDispatcher(handlers ...ProtocolHandler) *Dispatcher {
	d := &Dispatcher{}
	for _, h := range handlers {
		if err := d.Register(h); err != nil {
			panic(err)
		}
	}
	return d
}

// Register adds a protocol handler. Names must be non-empty and unique.
func (d *Dispatcher) Register(h ProtocolHandler) error {
	if h == nil {
		return errors.New("协议处理器不能为空")
	}
	name := h.Name()
	if name == "" {
		return errors.New("协议处理器名称不能为空")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, existing := range d.handlers {
		if existing.Name() == name {
			return fmt.Errorf("协议处理器 %q 重复注册", name)
		}
	}
	d.handlers = append(d.handlers, h)
	return nil
}

func (d *Dispatcher) snapshotHandlers() []ProtocolHandler {
	d.mu.RLock()
	defer d.mu.RUnlock()
	out := make([]ProtocolHandler, len(d.handlers))
	copy(out, d.handlers)
	return out
}

// Serve runs the first handler whose Detect accepts prefix and dst. A handler
// returning ErrNotHandled is skipped; if no handler handles the connection,
// the prefix and remaining bytes are forwarded unchanged to dst.
func (d *Dispatcher) Serve(ctx Context, stream Stream) error {
	if ctx == nil {
		return errors.New("协议处理上下文不能为空")
	}
	if stream == nil {
		return errors.New("协议处理流不能为空")
	}
	prefix := stream.Prefix()
	dst := stream.OriginalDst()
	for _, h := range d.snapshotHandlers() {
		if !h.Detect(prefix, dst) {
			continue
		}
		err := h.Serve(ctx, stream)
		if errors.Is(err, ErrNotHandled) {
			continue
		}
		return err
	}
	return rawForward(ctx, stream.ClientConn(), prefix, dst, stream.Dial)
}

// Server accepts transparent-proxy connections and runs protocol dispatch,
// TLS termination and HTTP handling (VAULT_DESIGN 6, 7, 10).
type Server struct {
	opts       Options
	rootCAs    *x509.CertPool
	dispatcher *Dispatcher
	tlsConfig  *tls.Config
	pool       *upstreamPools
	proxy      *upstreamProxy

	probeTimeout          time.Duration
	headerTimeout         time.Duration
	idleTimeout           time.Duration
	dialTimeout           time.Duration
	handshakeTimeout      time.Duration
	responseHeaderTimeout time.Duration
	maxHeaderBytes        int
	maxClientHelloSize    int
	maxSmallBody          int
	maxSSEEventSize       int
}

// NewServer validates opts and creates a transparent proxy server.
func NewServer(opts Options) (*Server, error) {
	if opts.Snapshot == nil {
		return nil, errors.New("Options.Snapshot 不能为空")
	}
	if opts.CA == nil {
		return nil, errors.New("Options.CA 不能为空")
	}
	s := &Server{
		opts:                  opts,
		rootCAs:               opts.UpstreamRootCAs,
		probeTimeout:          opts.ProbeTimeout,
		headerTimeout:         opts.HeaderTimeout,
		idleTimeout:           opts.IdleTimeout,
		dialTimeout:           opts.DialTimeout,
		handshakeTimeout:      opts.HandshakeTimeout,
		responseHeaderTimeout: opts.ResponseHeaderTimeout,
		maxHeaderBytes:        opts.MaxHeaderBytes,
		maxClientHelloSize:    opts.MaxClientHelloSize,
		maxSmallBody:          opts.MaxSmallBody,
		maxSSEEventSize:       opts.MaxSSEEventSize,
	}
	if s.probeTimeout == 0 {
		s.probeTimeout = defaultProbeTimeout
	}
	if s.headerTimeout == 0 {
		s.headerTimeout = defaultHeaderTimeout
	}
	if s.idleTimeout == 0 {
		s.idleTimeout = defaultIdleTimeout
	}
	if s.dialTimeout == 0 {
		s.dialTimeout = defaultDialTimeout
	}
	if s.handshakeTimeout == 0 {
		s.handshakeTimeout = defaultHandshakeTimeout
	}
	if s.responseHeaderTimeout == 0 {
		s.responseHeaderTimeout = defaultResponseHeaderTimeout
	}
	if s.maxHeaderBytes == 0 {
		s.maxHeaderBytes = defaultMaxHeaderBytes
	}
	if s.maxClientHelloSize == 0 {
		s.maxClientHelloSize = defaultMaxClientHelloSize
	}
	if s.maxSmallBody == 0 {
		s.maxSmallBody = defaultMaxSmallBody
	}
	if s.maxSSEEventSize == 0 {
		s.maxSSEEventSize = defaultMaxSSEEventSize
	}
	if s.probeTimeout < 0 || s.headerTimeout < 0 || s.idleTimeout < 0 || s.dialTimeout < 0 ||
		s.handshakeTimeout < 0 || s.responseHeaderTimeout < 0 || s.maxHeaderBytes < 0 ||
		s.maxClientHelloSize < 0 || s.maxSmallBody < 0 || s.maxSSEEventSize < 0 || opts.MaxPoolEntries < 0 {
		return nil, errors.New("Options 中的超时和容量不能为负")
	}
	if s.maxHeaderBytes < 1024 {
		return nil, fmt.Errorf("MaxHeaderBytes 必须至少为 1024，当前为 %d", s.maxHeaderBytes)
	}
	if s.maxClientHelloSize < 1024 {
		return nil, fmt.Errorf("MaxClientHelloSize 必须至少为 1024，当前为 %d", s.maxClientHelloSize)
	}
	if s.maxSmallBody < 1 {
		return nil, fmt.Errorf("MaxSmallBody 必须大于 0，当前为 %d", s.maxSmallBody)
	}
	if s.maxSSEEventSize < 1024 {
		return nil, fmt.Errorf("MaxSSEEventSize 必须至少为 1024，当前为 %d", s.maxSSEEventSize)
	}

	proxy, err := parseUpstreamProxy(opts.UpstreamProxy)
	if err != nil {
		return nil, err
	}
	s.proxy = proxy
	s.dispatcher = NewDispatcher()
	for _, h := range opts.Handlers {
		if err := s.dispatcher.Register(h); err != nil {
			return nil, err
		}
	}
	if err := s.dispatcher.Register(&httpsHandler{server: s}); err != nil {
		return nil, err
	}
	if err := s.dispatcher.Register(&httpHandler{server: s}); err != nil {
		return nil, err
	}
	s.tlsConfig = &tls.Config{
		MinVersion: tls.VersionTLS12,
		NextProtos: []string{"h2", "http/1.1"},
		GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if hello == nil || hello.ServerName == "" {
				return nil, errors.New("TLS 客户端未提供 SNI")
			}
			return s.opts.CA.LeafCertificate(hello.ServerName)
		},
	}
	s.pool = newUpstreamPools(s, opts.MaxPoolEntries)
	return s, nil
}

// Dispatcher returns the server's protocol dispatcher.
func (s *Server) Dispatcher() *Dispatcher { return s.dispatcher }

// Snapshot returns the current credential snapshot or nil.
func (s *Server) snapshot() *vault.Snapshot {
	return s.opts.Snapshot()
}

func (s *Server) auditHost(host string) {
	if s.opts.Audit == nil || host == "" {
		return
	}
	normalized, err := vault.NormalizeHost(host)
	if err != nil {
		return
	}
	s.opts.Audit(normalized)
}

func (s *Server) dialRaw(ctx context.Context, dst Addr) (net.Conn, error) {
	if !dst.IsValid() {
		return nil, errors.New("目标地址无效")
	}
	addr := dst.Addr().Unmap()
	port := dst.Port()
	if port == 0 {
		return nil, errors.New("目标端口为 0")
	}
	network := "tcp4"
	if addr.Is6() {
		network = "tcp6"
	}
	return s.dialTarget(ctx, network, netip.AddrPortFrom(addr, port))
}

type serverContext struct {
	context.Context
	server   *Server
	snapshot *vault.Snapshot
}

func (c *serverContext) Snapshot() *vault.Snapshot { return c.snapshot }
func (c *serverContext) Audit(host string)         { c.server.auditHost(host) }

type serverStream struct {
	server   *Server
	prefix   []byte
	conn     net.Conn
	dst      Addr
	snapshot *vault.Snapshot
}

func (st *serverStream) Prefix() []byte            { return st.prefix }
func (st *serverStream) ClientConn() net.Conn      { return st.conn }
func (st *serverStream) OriginalDst() Addr         { return st.dst }
func (st *serverStream) Snapshot() *vault.Snapshot { return st.snapshot }

func (st *serverStream) Reader() io.Reader {
	if len(st.prefix) == 0 {
		return st.conn
	}
	return io.MultiReader(bytes.NewReader(st.prefix), st.conn)
}

func (st *serverStream) Writer() io.Writer { return st.conn }

func (st *serverStream) Dial(ctx context.Context, dst Addr) (net.Conn, error) {
	return st.server.dialRaw(ctx, dst)
}

func (st *serverStream) Matcher(host string, scheme vault.Scheme) (*vault.Matcher, error) {
	if st.snapshot == nil {
		return nil, errors.New("连接没有凭据快照")
	}
	return st.snapshot.Matcher(host, scheme)
}

// ServeConn handles one connection accepted at the transparent proxy port. dst
// is the original destination read from the kernel. ServeConn closes client
// before returning (VAULT_DESIGN 3.2, 7.1).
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
	connDone := make(chan struct{})
	defer close(connDone)
	go func() {
		select {
		case <-ctx.Done():
			_ = client.Close()
		case <-connDone:
		}
	}()

	snap := s.snapshot()
	if snap == nil {
		return errors.New("凭据快照为空")
	}
	prefix := make([]byte, 0, 512)
	first := make([]byte, 1)
	if err := client.SetReadDeadline(time.Now().Add(s.probeTimeout)); err != nil {
		return fmt.Errorf("设置探测超时失败：%w", err)
	}
	n, err := client.Read(first)
	if n == 0 {
		if err == io.EOF {
			return nil
		}
		return err
	}
	firstByte := first[0]
	prefix = append(prefix, firstByte)

	if firstByte == tlsRecordTypeHandshake {
		raw, hello, _ := readTLSClientHello(client, firstByte, s.maxClientHelloSize)
		prefix = raw
		if hello != nil {
			if sni := hello.normalizedSNI(); sni != "" {
				s.auditHost(sni)
			}
		}
	} else if firstByte >= 'A' && firstByte <= 'Z' {
		lineBuf := make([]byte, 4096)
		foundLine := false
		for !foundLine {
			m, rerr := client.Read(lineBuf)
			if m > 0 {
				prefix = append(prefix, lineBuf[:m]...)
				if bytes.IndexByte(prefix, '\n') >= 0 {
					foundLine = true
				} else {
					for _, b := range lineBuf[:m] {
						if b != '\r' && b != '\n' && (b < 0x20 || b > 0x7e) {
							rerr = io.EOF
							break
						}
					}
				}
				if len(prefix) > s.maxHeaderBytes && !foundLine {
					break
				}
			}
			if rerr != nil {
				break
			}
			if m == 0 {
				break
			}
		}
	}

	if err := client.SetReadDeadline(time.Time{}); err != nil {
		return err
	}
	stream := &serverStream{
		server:   s,
		prefix:   prefix,
		conn:     client,
		dst:      dst,
		snapshot: snap,
	}
	sctx := &serverContext{Context: ctx, server: s, snapshot: snap}
	return s.dispatcher.Serve(sctx, stream)
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if n > 0 {
			data = data[n:]
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

type closeWriter interface {
	CloseWrite() error
}

func relayBidirectional(ctx context.Context, client, upstream net.Conn) error {
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = client.Close()
			_ = upstream.Close()
		case <-done:
		}
	}()
	errCh := make(chan error, 2)
	go func() {
		_, err := io.Copy(upstream, client)
		if err == nil {
			if cw, ok := upstream.(closeWriter); ok {
				_ = cw.CloseWrite()
			}
		}
		errCh <- err
	}()
	go func() {
		_, err := io.Copy(client, upstream)
		if err == nil {
			if cw, ok := client.(closeWriter); ok {
				_ = cw.CloseWrite()
			}
		}
		errCh <- err
	}()
	err1 := <-errCh
	if err1 != nil {
		_ = client.Close()
		_ = upstream.Close()
	}
	err2 := <-errCh
	if err1 != nil {
		return err1
	}
	return err2
}

func rawForward(ctx context.Context, client net.Conn, prefix []byte, dst Addr, dial func(context.Context, Addr) (net.Conn, error)) error {
	if client == nil {
		return errors.New("客户端连接不能为空")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if dial == nil {
		return errors.New("缺少上游拨号函数")
	}
	upstream, err := dial(ctx, dst)
	if err != nil {
		return fmt.Errorf("连接原始目标 %s 失败：%w", dst, err)
	}
	defer upstream.Close()
	if len(prefix) > 0 {
		if err := writeAll(upstream, prefix); err != nil {
			return fmt.Errorf("写回已读取的客户端字节失败：%w", err)
		}
	}
	return relayBidirectional(ctx, client, upstream)
}
