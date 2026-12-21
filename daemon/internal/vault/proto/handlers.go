package proto

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	"bearbot/daemon/internal/vault"
)

type prefixConn struct {
	net.Conn
	r io.Reader
}

func (c *prefixConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

type httpsHandler struct {
	server *Server
}

func (h *httpsHandler) Name() string { return "https" }

func (h *httpsHandler) Detect(prefix []byte, dst Addr) bool {
	if len(prefix) == 0 || prefix[0] != tlsRecordTypeHandshake {
		return false
	}
	hello, err := parseClientHelloRaw(prefix)
	if err != nil {
		return false
	}
	sni := hello.normalizedSNI()
	if sni == "" || !hello.allowsALPN() {
		return false
	}
	snap := h.server.snapshot()
	if snap == nil {
		return false
	}
	matcher, err := snap.Matcher(sni, vault.SchemeHTTPS)
	if err != nil || !matcher.HasCandidates() {
		return false
	}
	return true
}

func (h *httpsHandler) Serve(ctx Context, stream Stream) error {
	s := h.server
	prefix := stream.Prefix()
	if len(prefix) == 0 || prefix[0] != tlsRecordTypeHandshake {
		return ErrNotHandled
	}
	hello, err := parseClientHelloRaw(prefix)
	if err != nil {
		return ErrNotHandled
	}
	sni := hello.normalizedSNI()
	if sni == "" || !hello.allowsALPN() {
		return ErrNotHandled
	}
	snap := stream.Snapshot()
	if snap == nil {
		return ErrNotHandled
	}
	matcher, err := snap.Matcher(sni, vault.SchemeHTTPS)
	if err != nil || !matcher.HasCandidates() {
		return ErrNotHandled
	}

	rawConn := stream.ClientConn()
	pc := &prefixConn{
		Conn: rawConn,
		r:    io.MultiReader(bytes.NewReader(prefix), rawConn),
	}
	tlsConn := tls.Server(pc, s.tlsConfig)
	handshakeCtx, cancel := context.WithTimeout(ctx, s.handshakeTimeout)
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

	dst := stream.OriginalDst()
	switch state.NegotiatedProtocol {
	case "h2":
		return s.serveH2(ctx, tlsConn, dst, sni)
	case "", "http/1.1":
		return s.serveH1(ctx, tlsConn, tlsConn, dst, connParams{scheme: vault.SchemeHTTPS, sni: sni})
	default:
		return fmt.Errorf("协商出未支持的 ALPN 协议 %q", state.NegotiatedProtocol)
	}
}

type httpHandler struct {
	server *Server
}

func (h *httpHandler) Name() string { return "http" }

func (h *httpHandler) Detect(prefix []byte, dst Addr) bool {
	line, hasNewline := splitFirstLine(prefix)
	if !hasNewline {
		return false
	}
	_, _, _, ok := parseRequestLine(line)
	return ok
}

func (h *httpHandler) Serve(ctx Context, stream Stream) error {
	line, hasNewline := splitFirstLine(stream.Prefix())
	if !hasNewline {
		return ErrNotHandled
	}
	if _, _, _, ok := parseRequestLine(line); !ok {
		return ErrNotHandled
	}
	return h.server.serveH1(ctx, stream.ClientConn(), stream.Reader(), stream.OriginalDst(), connParams{scheme: vault.SchemeHTTP})
}

func splitFirstLine(data []byte) (string, bool) {
	idx := bytes.IndexByte(data, '\n')
	if idx < 0 {
		line := strings.TrimSuffix(string(data), "\r")
		return line, false
	}
	line := string(data[:idx])
	line = strings.TrimSuffix(line, "\r")
	return line, true
}

func parseRequestLine(line string) (method, target, proto string, ok bool) {
	if line == "" || strings.ContainsRune(line, '\r') {
		return "", "", "", false
	}
	first := strings.IndexByte(line, ' ')
	if first <= 0 {
		return "", "", "", false
	}
	rest := line[first+1:]
	second := strings.IndexByte(rest, ' ')
	if second <= 0 {
		return "", "", "", false
	}
	method = line[:first]
	target = rest[:second]
	proto = rest[second+1:]
	if !validHTTPToken(method) {
		return "", "", "", false
	}
	if target == "" || proto != "HTTP/1.1" {
		return "", "", "", false
	}
	for i := 0; i < len(target); i++ {
		c := target[i]
		if c < 0x21 || c == 0x7f {
			return "", "", "", false
		}
	}
	if method == "PRI" && target == "*" && proto == "HTTP/2.0" {
		return "", "", "", false
	}
	return method, target, proto, true
}
