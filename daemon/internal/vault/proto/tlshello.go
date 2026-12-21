package proto

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
)

const (
	tlsRecordTypeHandshake  = 22
	tlsHandshakeClientHello = 1
	tlsMaxRecordPayload     = 16384
)

// clientHello holds the fields extracted from a TLS ClientHello
// (VAULT_DESIGN 7.1).
type clientHello struct {
	legacyVersion     uint16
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
	if h == nil {
		return false
	}
	if len(h.alpn) == 0 {
		return true
	}
	for _, p := range h.alpn {
		if p == "http/1.1" || p == "h2" {
			return true
		}
	}
	return false
}

func readInto(conn net.Conn, raw *[]byte, n int) error {
	if n <= 0 {
		return nil
	}
	start := len(*raw)
	tmp := make([]byte, n)
	got := 0
	for got < n {
		m, err := conn.Read(tmp[got:])
		if m > 0 {
			*raw = append(*raw, tmp[got:got+m]...)
			got += m
		}
		if err != nil {
			return err
		}
		if m == 0 {
			if len(*raw) == start {
				return io.ErrNoProgress
			}
		}
	}
	return nil
}

func parseRecordHeader(hdr []byte) (length int, err error) {
	if len(hdr) < 5 {
		return 0, errors.New("TLS 记录头不完整")
	}
	if hdr[0] != tlsRecordTypeHandshake {
		return 0, fmt.Errorf("TLS 记录类型 %d 不是握手记录", hdr[0])
	}
	if hdr[1] != 3 || hdr[2] > 4 {
		return 0, fmt.Errorf("TLS 记录版本 %d.%d 不受支持", hdr[1], hdr[2])
	}
	l := int(binary.BigEndian.Uint16(hdr[3:5]))
	if l <= 0 || l > tlsMaxRecordPayload {
		return 0, fmt.Errorf("TLS 记录长度 %d 不合法", l)
	}
	return l, nil
}

func handshakeTotal(hs []byte) (int, error) {
	if len(hs) < 4 {
		return 0, nil
	}
	if hs[0] != tlsHandshakeClientHello {
		return 0, fmt.Errorf("TLS 握手消息类型 %d 不是 ClientHello", hs[0])
	}
	bodyLen := int(hs[1])<<16 | int(hs[2])<<8 | int(hs[3])
	return 4 + bodyLen, nil
}

// readTLSClientHello reads TLS handshake records starting with firstByte and
// returns the exact raw bytes read plus the parsed ClientHello. Fragmented
// ClientHello messages spanning multiple TLS records are supported; the total
// raw bytes read are limited to maxBytes (VAULT_DESIGN 7.1). On error raw
// contains every byte read so the caller can forward it unchanged.
func readTLSClientHello(conn net.Conn, firstByte byte, maxBytes int) (raw []byte, hello *clientHello, err error) {
	if firstByte != tlsRecordTypeHandshake {
		return []byte{firstByte}, nil, fmt.Errorf("首字节 0x%02x 不是 TLS 握手记录", firstByte)
	}
	if maxBytes < 5 {
		maxBytes = 5
	}
	raw = []byte{firstByte}
	if err := readInto(conn, &raw, 4); err != nil {
		return raw, nil, err
	}
	recLen, err := parseRecordHeader(raw[:5])
	if err != nil {
		return raw, nil, err
	}
	if len(raw)+recLen > maxBytes {
		return raw, nil, errors.New("TLS ClientHello 超过读取上限")
	}
	if err := readInto(conn, &raw, recLen); err != nil {
		return raw, nil, err
	}
	hs := make([]byte, 0, maxBytes)
	hs = append(hs, raw[5:5+recLen]...)

	for {
		total, herr := handshakeTotal(hs)
		if herr != nil {
			return raw, nil, herr
		}
		if total > maxBytes {
			return raw, nil, errors.New("TLS ClientHello 超过读取上限")
		}
		if total > 0 && len(hs) >= total {
			hello, err := parseClientHelloHandshake(hs[:total])
			if err != nil {
				return raw, nil, err
			}
			return raw, hello, nil
		}
		if len(raw)+5 > maxBytes {
			return raw, nil, errors.New("TLS ClientHello 超过读取上限")
		}
		if err := readInto(conn, &raw, 5); err != nil {
			return raw, nil, err
		}
		pos := len(raw) - 5
		recLen, err := parseRecordHeader(raw[pos : pos+5])
		if err != nil {
			return raw, nil, err
		}
		if len(raw)+recLen > maxBytes {
			return raw, nil, errors.New("TLS ClientHello 超过读取上限")
		}
		if err := readInto(conn, &raw, recLen); err != nil {
			return raw, nil, err
		}
		hs = append(hs, raw[len(raw)-recLen:]...)
		if len(hs) > maxBytes {
			return raw, nil, errors.New("TLS ClientHello 超过读取上限")
		}
	}
}

// parseClientHelloRaw parses a complete ClientHello out of raw TLS handshake
// records already read from the connection.
func parseClientHelloRaw(raw []byte) (*clientHello, error) {
	if len(raw) < 5 || raw[0] != tlsRecordTypeHandshake {
		return nil, errors.New("TLS 握手记录不完整")
	}
	pos := 0
	var hs []byte
	for {
		if len(raw)-pos < 5 {
			return nil, errors.New("TLS 握手记录不完整")
		}
		hdr := raw[pos : pos+5]
		pos += 5
		l, err := parseRecordHeader(hdr)
		if err != nil {
			return nil, err
		}
		if len(raw)-pos < l {
			return nil, errors.New("TLS 握手记录不完整")
		}
		hs = append(hs, raw[pos:pos+l]...)
		pos += l
		total, err := handshakeTotal(hs)
		if err != nil {
			return nil, err
		}
		if total > 0 && len(hs) >= total {
			return parseClientHelloHandshake(hs[:total])
		}
	}
}

func parseClientHelloHandshake(msg []byte) (*clientHello, error) {
	if len(msg) < 4 || msg[0] != tlsHandshakeClientHello {
		return nil, errors.New("TLS 握手消息不是 ClientHello")
	}
	bodyLen := int(msg[1])<<16 | int(msg[2])<<8 | int(msg[3])
	if 4+bodyLen != len(msg) {
		return nil, errors.New("TLS ClientHello 长度不匹配")
	}
	body := msg[4:]
	h := &clientHello{}
	// legacy_version (2) + random (32)
	if len(body) < 34 {
		return nil, errors.New("TLS ClientHello 过短")
	}
	h.legacyVersion = binary.BigEndian.Uint16(body[0:2])
	pos := 34
	if pos >= len(body) {
		return nil, errors.New("TLS ClientHello 缺少会话 ID")
	}
	sidLen := int(body[pos])
	pos++
	if pos+sidLen > len(body) {
		return nil, errors.New("TLS ClientHello 会话 ID 越界")
	}
	pos += sidLen
	if pos+2 > len(body) {
		return nil, errors.New("TLS ClientHello 缺少密码套件")
	}
	csLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2
	if csLen < 2 || csLen%2 != 0 || pos+csLen > len(body) {
		return nil, errors.New("TLS ClientHello 密码套件列表不合法")
	}
	pos += csLen
	if pos >= len(body) {
		return nil, errors.New("TLS ClientHello 缺少压缩方法")
	}
	compLen := int(body[pos])
	pos++
	if compLen < 1 || pos+compLen > len(body) {
		return nil, errors.New("TLS ClientHello 压缩方法列表不合法")
	}
	pos += compLen
	if pos == len(body) {
		return h, nil
	}
	if pos+2 > len(body) {
		return nil, errors.New("TLS ClientHello 扩展长度不完整")
	}
	extLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2
	if pos+extLen != len(body) {
		return nil, errors.New("TLS ClientHello 扩展长度不匹配")
	}
	end := pos + extLen
	seenExts := make(map[uint16]struct{})
	for pos < end {
		if pos+4 > end {
			return nil, errors.New("TLS 扩展头不完整")
		}
		extType := binary.BigEndian.Uint16(body[pos : pos+2])
		if _, dup := seenExts[extType]; dup {
			return nil, errors.New("TLS 扩展类型重复")
		}
		seenExts[extType] = struct{}{}
		l := int(binary.BigEndian.Uint16(body[pos+2 : pos+4]))
		pos += 4
		if pos+l > end {
			return nil, errors.New("TLS 扩展长度越界")
		}
		data := body[pos : pos+l]
		pos += l
		switch extType {
		case 0: // server_name
			if len(data) < 2 {
				return nil, errors.New("TLS SNI 扩展过短")
			}
			listLen := int(binary.BigEndian.Uint16(data[:2]))
			if listLen == 0 || listLen != len(data)-2 {
				return nil, errors.New("TLS SNI 列表长度不合法")
			}
			p := 2
			seenHostName := false
			for p < len(data) {
				if p+3 > len(data) {
					return nil, errors.New("TLS SNI 条目不完整")
				}
				nameType := data[p]
				nameLen := int(binary.BigEndian.Uint16(data[p+1 : p+3]))
				p += 3
				if nameLen == 0 || p+nameLen > len(data) {
					return nil, errors.New("TLS SNI 主机名长度不合法")
				}
				if nameType == 0 {
					if seenHostName {
						return nil, errors.New("TLS SNI 主机名条目重复")
					}
					seenHostName = true
					name := string(data[p : p+nameLen])
					if strings.HasSuffix(name, ".") {
						return nil, errors.New("TLS SNI 主机名包含尾点")
					}
					h.sni = name
				}
				p += nameLen
			}
			if p != len(data) {
				return nil, errors.New("TLS SNI 列表越界")
			}
		case 16: // ALPN
			if len(data) < 2 {
				return nil, errors.New("TLS ALPN 扩展过短")
			}
			listLen := int(binary.BigEndian.Uint16(data[:2]))
			if listLen == 0 || listLen != len(data)-2 {
				return nil, errors.New("TLS ALPN 列表长度不合法")
			}
			p := 2
			for p < len(data) {
				if p+1 > len(data) {
					return nil, errors.New("TLS ALPN 条目不完整")
				}
				l := int(data[p])
				p++
				if l == 0 || p+l > len(data) {
					return nil, errors.New("TLS ALPN 协议长度不合法")
				}
				h.alpn = append(h.alpn, string(data[p:p+l]))
				p += l
			}
			if p != len(data) {
				return nil, errors.New("TLS ALPN 列表越界")
			}
		case 43: // supported_versions
			if len(data) < 3 {
				return nil, errors.New("TLS supported_versions 扩展过短")
			}
			l := int(data[0])
			if l == 0 || l%2 != 0 || l != len(data)-1 {
				return nil, errors.New("TLS supported_versions 列表长度不合法")
			}
			for p := 1; p < len(data); p += 2 {
				h.supportedVersions = append(h.supportedVersions, binary.BigEndian.Uint16(data[p:p+2]))
			}
		}
	}
	if pos != end {
		return nil, errors.New("TLS 扩展列表越界")
	}
	return h, nil
}
