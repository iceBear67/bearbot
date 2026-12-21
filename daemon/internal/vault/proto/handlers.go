package proto

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http/httpguts"
)

type httpsHandler struct {
	server *Server
}

func (h *httpsHandler) Name() string { return "https" }

func (h *httpsHandler) matchSNI(prefix []byte, snap *vault.Snapshot) (string, bool) {
	if snap == nil || len(prefix) == 0 || prefix[0] != tlsRecordTypeHandshake {
		return "", false
	}
	hello, err := parseClientHelloRaw(prefix)
	if err != nil {
		return "", false
	}
	sni := hello.normalizedSNI()
	if sni == "" || !hello.allowsALPN() {
		return "", false
	}
	matcher, err := snap.Matcher(sni, vault.SchemeHTTPS)
	if err != nil || !matcher.HasCandidates() {
		return "", false
	}
	return sni, true
}

func (h *httpsHandler) Detect(prefix []byte, dst Addr) bool {
	_, ok := h.matchSNI(prefix, h.server.snapshot())
	return ok
}

func (h *httpsHandler) Serve(ctx Context, stream Stream) error {
	s := h.server
	prefix := stream.Prefix()
	sni, ok := h.matchSNI(prefix, stream.Snapshot())
	if !ok {
		return ErrNotHandled
	}

	rawConn := stream.ClientConn()
	pc := &readerConn{Conn: rawConn, r: io.MultiReader(bytes.NewReader(prefix), rawConn)}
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

func isHTTP1Prefix(prefix []byte) bool {
	idx := bytes.IndexByte(prefix, '\n')
	if idx < 0 {
		return false
	}
	_, _, _, ok := parseRequestLine(strings.TrimSuffix(string(prefix[:idx]), "\r"))
	return ok
}

func (h *httpHandler) Detect(prefix []byte, dst Addr) bool {
	return isHTTP1Prefix(prefix)
}

func (h *httpHandler) Serve(ctx Context, stream Stream) error {
	if !isHTTP1Prefix(stream.Prefix()) {
		return ErrNotHandled
	}
	return h.server.serveH1(ctx, stream.ClientConn(), stream.Reader(), stream.OriginalDst(), connParams{scheme: vault.SchemeHTTP})
}

func parseRequestLine(line string) (method, target, proto string, ok bool) {
	if line == "" || strings.ContainsRune(line, '\r') {
		return "", "", "", false
	}
	method, rest, found1 := strings.Cut(line, " ")
	target, proto, found2 := strings.Cut(rest, " ")
	if !found1 || !found2 || !httpguts.ValidHeaderFieldName(method) || target == "" || proto != "HTTP/1.1" {
		return "", "", "", false
	}
	for i := 0; i < len(target); i++ {
		if c := target[i]; c < 0x21 || c == 0x7f {
			return "", "", "", false
		}
	}
	return method, target, proto, true
}
