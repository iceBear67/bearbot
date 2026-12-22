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
	"sync"
	"time"

	"bearbot/daemon/internal/vault"
)

type Addr = netip.AddrPort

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

type Options struct {
	Snapshot        func() *vault.Snapshot
	CA              *CA
	Audit           func(credential, host string)
	UpstreamRootCAs *x509.CertPool
	UpstreamProxy   string
	Handlers        []ProtocolHandler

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

type Context interface {
	context.Context
	Snapshot() *vault.Snapshot
	Audit(credential, host string)
}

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

type ProtocolHandler interface {
	Name() string
	Detect(prefix []byte, dst Addr) bool
	Serve(ctx Context, stream Stream) error
}

type Dispatcher struct {
	mu       sync.RWMutex
	handlers []ProtocolHandler
}

func NewDispatcher(handlers ...ProtocolHandler) *Dispatcher {
	d := &Dispatcher{}
	for _, h := range handlers {
		if err := d.Register(h); err != nil {
			panic(err)
		}
	}
	return d
}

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
	if slices.ContainsFunc(d.handlers, func(e ProtocolHandler) bool { return e.Name() == name }) {
		return fmt.Errorf("协议处理器 %q 重复注册", name)
	}
	d.handlers = append(d.handlers, h)
	return nil
}

func (d *Dispatcher) Serve(ctx Context, stream Stream) error {
	if ctx == nil || stream == nil {
		return errors.New("协议处理上下文或流不能为空")
	}
	d.mu.RLock()
	handlers := slices.Clone(d.handlers)
	d.mu.RUnlock()
	prefix, dst := stream.Prefix(), stream.OriginalDst()
	for _, h := range handlers {
		if !h.Detect(prefix, dst) {
			continue
		}
		if err := h.Serve(ctx, stream); !errors.Is(err, ErrNotHandled) {
			return err
		}
	}
	return rawForward(ctx, stream.ClientConn(), prefix, dst, stream.Dial)
}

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

func withDefault[T comparable](v, def T) T {
	var zero T
	if v == zero {
		return def
	}
	return v
}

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
		probeTimeout:          withDefault(opts.ProbeTimeout, defaultProbeTimeout),
		headerTimeout:         withDefault(opts.HeaderTimeout, defaultHeaderTimeout),
		idleTimeout:           withDefault(opts.IdleTimeout, defaultIdleTimeout),
		dialTimeout:           withDefault(opts.DialTimeout, defaultDialTimeout),
		handshakeTimeout:      withDefault(opts.HandshakeTimeout, defaultHandshakeTimeout),
		responseHeaderTimeout: withDefault(opts.ResponseHeaderTimeout, defaultResponseHeaderTimeout),
		maxHeaderBytes:        withDefault(opts.MaxHeaderBytes, defaultMaxHeaderBytes),
		maxClientHelloSize:    withDefault(opts.MaxClientHelloSize, defaultMaxClientHelloSize),
		maxSmallBody:          withDefault(opts.MaxSmallBody, defaultMaxSmallBody),
		maxSSEEventSize:       withDefault(opts.MaxSSEEventSize, defaultMaxSSEEventSize),
	}
	if min(s.probeTimeout, s.headerTimeout, s.idleTimeout, s.dialTimeout, s.handshakeTimeout, s.responseHeaderTimeout) < 0 ||
		min(s.maxHeaderBytes, s.maxClientHelloSize, s.maxSmallBody, s.maxSSEEventSize, opts.MaxPoolEntries) < 0 {
		return nil, errors.New("Options 中的超时和容量不能为负")
	}
	for _, lim := range []struct {
		name     string
		val, min int
	}{
		{"MaxHeaderBytes", s.maxHeaderBytes, 1024},
		{"MaxClientHelloSize", s.maxClientHelloSize, 1024},
		{"MaxSmallBody", s.maxSmallBody, 1},
		{"MaxSSEEventSize", s.maxSSEEventSize, 1024},
	} {
		if lim.val < lim.min {
			return nil, fmt.Errorf("%s 必须至少为 %d，当前为 %d", lim.name, lim.min, lim.val)
		}
	}

	proxy, err := parseUpstreamProxy(opts.UpstreamProxy)
	if err != nil {
		return nil, err
	}
	s.proxy = proxy
	s.dispatcher = NewDispatcher()
	for _, h := range append(slices.Clone(opts.Handlers), &httpsHandler{server: s}, &httpHandler{server: s}) {
		if err := s.dispatcher.Register(h); err != nil {
			return nil, err
		}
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

func (s *Server) Dispatcher() *Dispatcher { return s.dispatcher }

func (s *Server) snapshot() *vault.Snapshot { return s.opts.Snapshot() }

func (s *Server) auditUsage(credential, host string) {
	if s.opts.Audit == nil || credential == "" || host == "" {
		return
	}
	if normalized, err := vault.NormalizeHost(host); err == nil {
		s.opts.Audit(credential, normalized)
	}
}

func (s *Server) auditReplaced(host string, replaced *vault.ReplacedSet) {
	if s.opts.Audit == nil || host == "" || replaced == nil {
		return
	}
	for _, name := range replaced.Names() {
		s.auditUsage(name, host)
	}
}

func (s *Server) dialRaw(ctx context.Context, dst Addr) (net.Conn, error) {
	if !dst.IsValid() || dst.Port() == 0 {
		return nil, errors.New("目标地址或端口无效")
	}
	return s.dialTarget(ctx, netip.AddrPortFrom(dst.Addr().Unmap(), dst.Port()))
}

type connSession struct {
	context.Context
	server   *Server
	prefix   []byte
	conn     net.Conn
	dst      Addr
	snapshot *vault.Snapshot
}

func (c *connSession) Snapshot() *vault.Snapshot     { return c.snapshot }
func (c *connSession) Audit(credential, host string) { c.server.auditUsage(credential, host) }
func (c *connSession) Prefix() []byte                { return c.prefix }
func (c *connSession) ClientConn() net.Conn          { return c.conn }
func (c *connSession) OriginalDst() Addr             { return c.dst }
func (c *connSession) Writer() io.Writer             { return c.conn }

func (c *connSession) Reader() io.Reader {
	if len(c.prefix) == 0 {
		return c.conn
	}
	return io.MultiReader(bytes.NewReader(c.prefix), c.conn)
}

func (c *connSession) Dial(ctx context.Context, dst Addr) (net.Conn, error) {
	return c.server.dialRaw(ctx, dst)
}

func (c *connSession) Matcher(host string, scheme vault.Scheme) (*vault.Matcher, error) {
	if c.snapshot == nil {
		return nil, errors.New("连接没有凭据快照")
	}
	return c.snapshot.Matcher(host, scheme)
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
	var sniffedHost string

	if firstByte == tlsRecordTypeHandshake {
		raw, hello, _ := readTLSClientHello(client, firstByte, s.maxClientHelloSize)
		prefix = raw
		sniffedHost = hello.normalizedSNI()
	} else if firstByte >= 'A' && firstByte <= 'Z' {
		lineBuf := make([]byte, 4096)
		for bytes.IndexByte(prefix, '\n') < 0 && len(prefix) <= s.maxHeaderBytes {
			m, rerr := client.Read(lineBuf)
			if m > 0 {
				prefix = append(prefix, lineBuf[:m]...)
				if bytes.IndexByte(prefix, '\n') >= 0 {
					break
				}
				if slices.ContainsFunc(lineBuf[:m], func(b byte) bool {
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
	session := &connSession{Context: ctx, server: s, prefix: prefix, conn: client, dst: dst, snapshot: snap}
	if err := s.dispatcher.Serve(session, session); err != nil {
		if sniffedHost != "" {
			return fmt.Errorf("主机 %s：%w", sniffedHost, err)
		}
		return err
	}
	return nil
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

func rawForward(ctx context.Context, client net.Conn, prefix []byte, dst Addr, dial func(context.Context, Addr) (net.Conn, error)) error {
	if client == nil || dial == nil {
		return errors.New("客户端连接或上游拨号函数不能为空")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	upstream, err := dial(ctx, dst)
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
