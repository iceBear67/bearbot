package proto

import (
	"bytes"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
)

const tlsRecordTypeHandshake = 22

var (
	errStopClientHello     = errors.New("stop client hello probe")
	errClientHelloTooLarge = errors.New("TLS ClientHello 超过读取上限")
	errReadOnlyConn        = errors.New("read-only probe conn")
)

type clientHello struct {
	supportedVersions []uint16
	sni               string
	alpn              []string
}

func (h *clientHello) normalizedSNI() string {
	if h == nil || h.sni == "" {
		return ""
	}
	host, err := normalizeSNI(h.sni)
	if err != nil {
		return ""
	}
	return host
}

func (h *clientHello) allowsALPN() bool {
	return h != nil && (len(h.alpn) == 0 || slices.Contains(h.alpn, "http/1.1") || slices.Contains(h.alpn, "h2"))
}

type readOnlyConn struct {
	net.Conn
	r        io.Reader
	prefix   []byte
	raw      *[]byte
	maxBytes int
}

func (c *readOnlyConn) Read(p []byte) (int, error) {
	if len(c.prefix) > 0 {
		n := copy(p, c.prefix)
		c.prefix = c.prefix[n:]
		return n, nil
	}
	if c.raw != nil {
		rem := c.maxBytes - len(*c.raw)
		if rem <= 0 {
			return 0, errClientHelloTooLarge
		}
		if len(p) > rem {
			p = p[:rem]
		}
	}
	n, err := c.r.Read(p)
	if n > 0 && c.raw != nil {
		*c.raw = append(*c.raw, p[:n]...)
	}
	return n, err
}

func (*readOnlyConn) Write([]byte) (int, error) { return 0, errReadOnlyConn }

func parseClientHelloConn(c net.Conn) (*clientHello, error) {
	var hello *clientHello
	srv := tls.Server(c, &tls.Config{
		GetConfigForClient: func(chi *tls.ClientHelloInfo) (*tls.Config, error) {
			hello = &clientHello{
				sni:               chi.ServerName,
				alpn:              chi.SupportedProtos,
				supportedVersions: chi.SupportedVersions,
			}
			return nil, errStopClientHello
		},
	})
	err := srv.Handshake()
	if hello != nil {
		return hello, nil
	}
	return nil, err
}

func readTLSClientHello(conn net.Conn, firstByte byte, maxBytes int) (raw []byte, hello *clientHello, err error) {
	if firstByte != tlsRecordTypeHandshake {
		return []byte{firstByte}, nil, fmt.Errorf("首字节 0x%02x 不是 TLS 握手记录", firstByte)
	}
	raw = []byte{firstByte}
	hello, err = parseClientHelloConn(&readOnlyConn{
		r:        conn,
		prefix:   []byte{firstByte},
		raw:      &raw,
		maxBytes: max(maxBytes, 5),
	})
	return raw, hello, err
}

func parseClientHelloRaw(raw []byte) (*clientHello, error) {
	if len(raw) < 5 || raw[0] != tlsRecordTypeHandshake {
		return nil, errors.New("TLS 握手记录不完整")
	}
	return parseClientHelloConn(&readOnlyConn{r: bytes.NewReader(raw)})
}
