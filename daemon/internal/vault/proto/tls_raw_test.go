package proto

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
)

func buildClientHelloRecords(sni string, alpn []string, paddingSize int) []byte {
	var body bytes.Buffer
	_ = binary.Write(&body, binary.BigEndian, uint16(0x0303))
	body.Write(bytes.Repeat([]byte{0x42}, 32))
	body.WriteByte(32)
	body.Write(bytes.Repeat([]byte{0x11}, 32))
	// cipher suites: TLS_AES_128_GCM_SHA256, TLS_AES_256_GCM_SHA384
	_ = binary.Write(&body, binary.BigEndian, uint16(4))
	_ = binary.Write(&body, binary.BigEndian, uint16(0x1301))
	_ = binary.Write(&body, binary.BigEndian, uint16(0x1302))
	// compression methods
	body.WriteByte(1)
	body.WriteByte(0)

	var exts bytes.Buffer
	addExt := func(typ uint16, data []byte) {
		_ = binary.Write(&exts, binary.BigEndian, typ)
		_ = binary.Write(&exts, binary.BigEndian, uint16(len(data)))
		exts.Write(data)
	}
	if sni != "" {
		host := []byte(sni)
		var sn bytes.Buffer
		_ = binary.Write(&sn, binary.BigEndian, uint16(1+2+len(host)))
		sn.WriteByte(0)
		_ = binary.Write(&sn, binary.BigEndian, uint16(len(host)))
		sn.Write(host)
		addExt(0, sn.Bytes())
	}
	if len(alpn) > 0 {
		var list bytes.Buffer
		for _, p := range alpn {
			list.WriteByte(byte(len(p)))
			list.WriteString(p)
		}
		var ext bytes.Buffer
		_ = binary.Write(&ext, binary.BigEndian, uint16(list.Len()))
		ext.Write(list.Bytes())
		addExt(16, ext.Bytes())
	}
	addExt(43, []byte{4, 0x03, 0x04, 0x03, 0x03})
	// supported_groups: x25519
	addExt(10, []byte{0x00, 0x02, 0x00, 0x1d})
	// signature_algorithms: ecdsa_secp256r1_sha256, rsa_pss_rsae_sha256
	addExt(13, []byte{0x00, 0x04, 0x04, 0x03, 0x08, 0x04})
	// key_share: x25519 with 32-byte key
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	addExt(51, append([]byte{0x00, 0x24, 0x00, 0x1d, 0x00, 0x20}, key...))
	if paddingSize > 0 {
		addExt(21, bytes.Repeat([]byte{0}, paddingSize))
	}
	var extsWithLen bytes.Buffer
	_ = binary.Write(&extsWithLen, binary.BigEndian, uint16(exts.Len()))
	extsWithLen.Write(exts.Bytes())
	body.Write(extsWithLen.Bytes())

	var hs bytes.Buffer
	hs.WriteByte(1)
	hs.WriteByte(byte(body.Len() >> 16))
	hs.WriteByte(byte(body.Len() >> 8))
	hs.WriteByte(byte(body.Len()))
	hs.Write(body.Bytes())

	var records bytes.Buffer
	for off := 0; off < hs.Len(); off += 16384 {
		end := off + 16384
		if end > hs.Len() {
			end = hs.Len()
		}
		chunk := hs.Bytes()[off:end]
		records.Write([]byte{0x16, 0x03, 0x03})
		_ = binary.Write(&records, binary.BigEndian, uint16(len(chunk)))
		records.Write(chunk)
	}
	return records.Bytes()
}

func TestLocalLargeFragmentedClientHelloParsing(t *testing.T) {
	sni := "large.example.test"
	raw := buildClientHelloRecords(sni, []string{"h2", "http/1.1"}, 17000)
	if len(raw) <= 16*1024 {
		t.Fatalf("构造的 ClientHello 应超过 16 KiB：%d", len(raw))
	}
	hello, err := parseClientHelloRaw(raw)
	if err != nil {
		t.Fatal(err)
	}
	if hello.sni != sni {
		t.Fatalf("SNI = %q", hello.sni)
	}
	if got := strings.Join(hello.alpn, ","); got != "h2,http/1.1" {
		t.Fatalf("ALPN = %q", got)
	}
	if hello.legacyVersion != 0x0303 || len(hello.supportedVersions) == 0 || hello.supportedVersions[0] != 0x0304 {
		t.Fatalf("版本解析错误：legacy=%#x supported=%v", hello.legacyVersion, hello.supportedVersions)
	}
	if _, err := parseClientHelloRaw(buildClientHelloRecords("example.test.", nil, 0)); err == nil {
		t.Fatal("带尾点的 SNI 应返回解析错误")
	}

	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	go func() {
		// Send the records in small pieces to force cross-read record assembly.
		data := raw[1:]
		for len(data) > 0 {
			n := 7000
			if n > len(data) {
				n = len(data)
			}
			if _, err := c2.Write(data[:n]); err != nil {
				return
			}
			data = data[n:]
		}
	}()
	gotRaw, gotHello, err := readTLSClientHello(c1, raw[0], 64<<10)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotRaw, raw) {
		t.Fatalf("读取的原始字节不一致：len %d vs %d", len(gotRaw), len(raw))
	}
	if gotHello.sni != sni || strings.Join(gotHello.alpn, ",") != "h2,http/1.1" {
		t.Fatalf("解析结果不一致：%+v", gotHello)
	}

	// Reading with a limit smaller than the ClientHello must fail without
	// consuming more than the limit and return the consumed prefix.
	c3, c4 := net.Pipe()
	defer c3.Close()
	defer c4.Close()
	go func() {
		_, _ = c4.Write(raw[1:])
	}()
	prefix, _, err := readTLSClientHello(c3, raw[0], 12*1024)
	if err == nil {
		t.Fatal("超过读取上限应返回错误")
	}
	if !bytes.HasPrefix(raw, prefix) || len(prefix) > 12*1024 {
		t.Fatalf("超过上限时的前缀不合法：len=%d", len(prefix))
	}
}

func TestLocalLargeClientHelloServerDispatch(t *testing.T) {
	pki := newTestPKI(t)
	secret := "large-hello-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "lh", Secret: secret, Dummy: dummy, Hosts: []string{"large.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	echo, received := startEchoUpstream(t)
	srv, proxyRoots, ca := newProxyForTestWithCA(t, pki, snap, nil, nil)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	raw := buildClientHelloRecords("large.example.test", []string{"http/1.1"}, 17000)

	// Matching SNI terminates TLS: the upstream echo server must not receive
	// the ClientHello bytes.
	conn, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	writeAllTest(t, conn, raw)
	time.Sleep(150 * time.Millisecond)
	if got := received(); len(got) != 0 {
		t.Fatalf("匹配凭据的 ClientHello 不应原样发往上游：收到 %d 字节", len(got))
	}
	_ = conn.Close()
	if ca.leafCacheLen() == 0 {
		t.Fatal("终止 TLS 时应对 SNI 签发叶证书")
	}

	// Non-matching SNI must be forwarded byte-for-byte including both records.
	echo2, received2 := startEchoUpstream(t)
	proxy2Addr := startProxyFront(t, srv, echo2.addr)
	conn2, err := net.DialTimeout("tcp4", proxy2Addr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn2.Close()
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	rawOther := buildClientHelloRecords("other.example.test", []string{"http/1.1"}, 17000)
	writeAllTest(t, conn2, rawOther)
	back := make([]byte, len(rawOther))
	if _, err := io.ReadFull(conn2, back); err != nil {
		t.Fatalf("读取原样转发的大 ClientHello 回显失败：%v", err)
	}
	if !bytes.Equal(back, rawOther) {
		t.Fatalf("原样转发的大 ClientHello 被修改：len %d vs %d", len(back), len(rawOther))
	}
	if got := received2(); !bytes.Equal(got, rawOther) {
		t.Fatalf("上游收到的字节不一致：len %d", len(got))
	}
	_ = proxyRoots
}

func TestLocalMalformedAndTimeoutClientHelloRawForwarding(t *testing.T) {
	pki := newTestPKI(t)
	snap := mustSnapshot(t, 1)
	echo, received := startEchoUpstream(t)
	opts := Options{ProbeTimeout: 120 * time.Millisecond}
	srv, _, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	malformed := []byte{0x16, 0x03, 0x03, 0x00, 0x03, 0x02, 0x00, 0x00, 't', 'a', 'i', 'l'}
	conn, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn, malformed)
	back := make([]byte, len(malformed))
	if _, err := io.ReadFull(conn, back); err != nil {
		t.Fatalf("读取畸形 ClientHello 回显失败：%v", err)
	}
	if !bytes.Equal(back, malformed) {
		t.Fatalf("畸形 ClientHello 未原样转发：%q", back)
	}
	_ = conn.Close()
	waitFor(t, func() bool { return bytes.Equal(received(), malformed) })

	// A TLS record that stalls after the first byte must time out and then
	// continue with raw forwarding without losing the first byte.
	conn2, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn2.Close()
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn2, []byte{0x16})
	time.Sleep(250 * time.Millisecond)
	rest := []byte{0x03, 0x03, 0x00, 0x02, 0xde, 0xad}
	writeAllTest(t, conn2, rest)
	want := append([]byte{0x16}, rest...)
	got := make([]byte, len(want))
	if _, err := io.ReadFull(conn2, got); err != nil {
		t.Fatalf("读取超时后原样转发失败：%v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("超时后原样转发字节不一致：%x", got)
	}
}

func TestLocalUnterminatedHTTPRequestLineRawForwarding(t *testing.T) {
	pki := newTestPKI(t)
	snap := mustSnapshot(t, 1)
	echo, _ := startEchoUpstream(t)
	opts := Options{ProbeTimeout: 120 * time.Millisecond}
	srv, _, _ := newProxyForTestWithOptions(t, pki, snap, nil, opts)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	for _, prefix := range []string{"GET / HTTP/1.1", "GET / HTTP/1.1\r"} {
		conn, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		writeAllTest(t, conn, []byte(prefix))
		time.Sleep(250 * time.Millisecond)
		tail := "EXTRA-RAW-DATA"
		writeAllTest(t, conn, []byte(tail))
		want := prefix + tail
		got := make([]byte, len(want))
		if _, err := io.ReadFull(conn, got); err != nil {
			_ = conn.Close()
			t.Fatalf("读取未换行前缀 %q 的原样转发失败：%v", prefix, err)
		}
		_ = conn.Close()
		if string(got) != want {
			t.Fatalf("未换行前缀 %q 原样转发不一致：got %q, want %q", prefix, got, want)
		}
	}
}

func TestLocalSNINoCredentialEndToEndTLS(t *testing.T) {
	pki := newTestPKI(t)
	secret := "not-sent-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "allowed", Secret: secret, Dummy: dummy, Hosts: []string{"allowed.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	auditCh := make(chan string, 16)
	audit := func(h string) {
		select {
		case auditCh <- h:
		default:
		}
	}
	upstreamCert := pki.leaf(t, "nocred.example.test")
	echo, handshakes := startTLSEchoUpstream(t, upstreamCert, []string{"http/1.1"})
	srv, _, ca := newProxyForTestWithCA(t, pki, snap, audit, nil)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	raw, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	tlsConn := tls.Client(raw, &tls.Config{
		ServerName: "nocred.example.test",
		RootCAs:    pki.roots,
		NextProtos: []string{"http/1.1"},
	})
	_ = tlsConn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := tlsConn.Handshake(); err != nil {
		t.Fatalf("无匹配凭据时应透传到上游 TLS：%v", err)
	}
	state := tlsConn.ConnectionState()
	if len(state.PeerCertificates) == 0 || state.PeerCertificates[0].Issuer.CommonName != "test upstream CA" {
		t.Fatalf("客户端看到的不是上游证书：%+v", state.PeerCertificates)
	}
	msg := []byte("GET / HTTP/1.1\r\nHost: nocred.example.test\r\nX-Token: " + dummy + "\r\n\r\n")
	writeAllTest(t, tlsConn, msg)
	back := make([]byte, len(msg))
	if _, err := io.ReadFull(tlsConn, back); err != nil {
		t.Fatalf("读取透传回显失败：%v", err)
	}
	if !bytes.Equal(back, msg) {
		t.Fatal("透传数据被修改")
	}
	if ca.leafCacheLen() != 0 {
		t.Fatalf("无匹配凭据时不应签发叶证书：缓存 %d", ca.leafCacheLen())
	}
	if handshakes.Load() != 1 {
		t.Fatalf("上游 TLS 握手次数 = %d", handshakes.Load())
	}
	select {
	case h := <-auditCh:
		if h != "nocred.example.test" {
			t.Fatalf("审计主机名 = %q", h)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("未收到审计主机名")
	}
}

func TestLocalUnsupportedALPNPassthrough(t *testing.T) {
	pki := newTestPKI(t)
	secret := "alpn-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "alpn", Secret: secret, Dummy: dummy, Hosts: []string{"alpn.example.test"}}
	snap := mustSnapshot(t, 1, cred)
	upstreamCert := pki.leaf(t, "alpn.example.test")
	echo, handshakes := startTLSEchoUpstream(t, upstreamCert, []string{"unsupported/1"})
	srv, _, ca := newProxyForTestWithCA(t, pki, snap, nil, nil)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	raw, err := net.DialTimeout("tcp4", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	tlsConn := tls.Client(raw, &tls.Config{
		ServerName: "alpn.example.test",
		RootCAs:    pki.roots,
		NextProtos: []string{"unsupported/1"},
	})
	_ = tlsConn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := tlsConn.Handshake(); err != nil {
		t.Fatalf("不支持的 ALPN 应透传到上游 TLS：%v", err)
	}
	if got := tlsConn.ConnectionState().NegotiatedProtocol; got != "unsupported/1" {
		t.Fatalf("协商 ALPN = %q", got)
	}
	msg := []byte("payload " + dummy)
	writeAllTest(t, tlsConn, msg)
	back := make([]byte, len(msg))
	if _, err := io.ReadFull(tlsConn, back); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(back, msg) {
		t.Fatal("ALPN 透传内容被修改")
	}
	if ca.leafCacheLen() != 0 {
		t.Fatalf("ALPN 不支持时不应签发叶证书：缓存 %d", ca.leafCacheLen())
	}
	if handshakes.Load() != 1 {
		t.Fatalf("上游 TLS 握手次数 = %d", handshakes.Load())
	}
}

func TestLocalWebSocketUpgradeTunnel(t *testing.T) {
	pki := newTestPKI(t)
	secret := "ws-secret"
	dummy := mustDummy(t)
	cred := vault.Credential{Name: "ws", Secret: secret, Dummy: dummy, Hosts: []string{"ws.example.test"}, ApplyToHTTP: true}
	snap := mustSnapshot(t, 1, cred)

	var mu sync.Mutex
	var sawToken, sawUpgrade string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		sawToken = r.Header.Get("X-Token")
		sawUpgrade = r.Header.Get("Upgrade")
		mu.Unlock()
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "no upgrade", 400)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", 500)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Secret: " + secret + "\r\n\r\n")
		_ = rw.Flush()
		buf := make([]byte, 4096)
		for {
			n, err := rw.Read(buf)
			if n > 0 {
				if _, werr := conn.Write(buf[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}))
	srv, _ := newProxyForTest(t, pki, snap, nil)
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	req := "GET /ws HTTP/1.1\r\nHost: ws.example.test\r\nX-Token: " + dummy + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
	writeAllTest(t, conn, []byte(req))
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 101 {
		t.Fatalf("状态码 = %d，期望 101", resp.StatusCode)
	}
	if resp.Header.Get("Upgrade") != "websocket" {
		t.Fatalf("Upgrade 头 = %q", resp.Header.Get("Upgrade"))
	}
	if resp.Header.Get("X-Secret") != dummy {
		t.Fatalf("101 响应头未清洗：%q", resp.Header.Get("X-Secret"))
	}
	mu.Lock()
	if sawToken != secret || sawUpgrade != "websocket" {
		t.Fatalf("上游未收到正确升级请求：token=%q upgrade=%q", sawToken, sawUpgrade)
	}
	mu.Unlock()

	payload := []byte("websocket-frame-1")
	writeAllTest(t, conn, payload)
	back := make([]byte, len(payload))
	if _, err := io.ReadFull(br, back); err != nil {
		t.Fatalf("读取隧道回显失败：%v", err)
	}
	if !bytes.Equal(back, payload) {
		t.Fatalf("隧道回显不一致：%q", back)
	}
	payload2 := []byte{0x00, 0x01, 0x02, 0xfe, 0xff}
	writeAllTest(t, conn, payload2)
	back2 := make([]byte, len(payload2))
	if _, err := io.ReadFull(br, back2); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(back2, payload2) {
		t.Fatal("二进制隧道数据不一致")
	}
	_ = conn.Close()
}
