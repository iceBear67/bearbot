package proto

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/netip"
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
	_ = binary.Write(&body, binary.BigEndian, uint16(4))
	_ = binary.Write(&body, binary.BigEndian, uint16(0x1301))
	_ = binary.Write(&body, binary.BigEndian, uint16(0x1302))
	body.Write([]byte{1, 0})

	var exts bytes.Buffer
	addExt := func(typ uint16, data []byte) {
		_ = binary.Write(&exts, binary.BigEndian, typ)
		_ = binary.Write(&exts, binary.BigEndian, uint16(len(data)))
		exts.Write(data)
	}
	if sni != "" {
		var sn bytes.Buffer
		_ = binary.Write(&sn, binary.BigEndian, uint16(3+len(sni)))
		sn.WriteByte(0)
		_ = binary.Write(&sn, binary.BigEndian, uint16(len(sni)))
		sn.WriteString(sni)
		addExt(0, sn.Bytes())
	}
	if len(alpn) > 0 {
		var list, ext bytes.Buffer
		for _, p := range alpn {
			list.WriteByte(byte(len(p)))
			list.WriteString(p)
		}
		_ = binary.Write(&ext, binary.BigEndian, uint16(list.Len()))
		ext.Write(list.Bytes())
		addExt(16, ext.Bytes())
	}
	addExt(43, []byte{4, 0x03, 0x04, 0x03, 0x03})
	addExt(10, []byte{0x00, 0x02, 0x00, 0x1d})
	addExt(13, []byte{0x00, 0x04, 0x04, 0x03, 0x08, 0x04})
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	addExt(51, append([]byte{0x00, 0x24, 0x00, 0x1d, 0x00, 0x20}, key...))
	if paddingSize > 0 {
		addExt(21, bytes.Repeat([]byte{0}, paddingSize))
	}
	_ = binary.Write(&body, binary.BigEndian, uint16(exts.Len()))
	body.Write(exts.Bytes())

	var hs bytes.Buffer
	hs.Write([]byte{1, byte(body.Len() >> 16), byte(body.Len() >> 8), byte(body.Len())})
	hs.Write(body.Bytes())

	var records bytes.Buffer
	for off := 0; off < hs.Len(); off += 16384 {
		chunk := hs.Bytes()[off:min(off+16384, hs.Len())]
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
	runRead := func(data []byte, step, maxBytes int) ([]byte, *clientHello, error) {
		c1, c2 := net.Pipe()
		writeDone := make(chan struct{})
		go func() {
			defer close(writeDone)
			for rest := data[1:]; len(rest) > 0; {
				n := min(step, len(rest))
				if _, err := c2.Write(rest[:n]); err != nil {
					return
				}
				rest = rest[n:]
			}
		}()
		raw, hello, err := readTLSClientHello(c1, data[0], maxBytes)
		_ = c1.Close()
		_ = c2.Close()
		<-writeDone
		return raw, hello, err
	}

	if _, _, err := runRead(buildClientHelloRecords("example.test.", nil, 0), 4096, 64<<10); err == nil {
		t.Fatal("带尾点的 SNI 应返回解析错误")
	}
	gotRaw, gotHello, err := runRead(raw, 7000, 64<<10)
	if err != nil || !bytes.Equal(gotRaw, raw) || gotHello.sni != sni || strings.Join(gotHello.alpn, ",") != "h2,http/1.1" {
		t.Fatalf("解析结果不一致：err=%v len=%d/%d hello=%+v", err, len(gotRaw), len(raw), gotHello)
	}
	prefix, _, err := runRead(raw, len(raw), 12*1024)
	if err == nil || !bytes.HasPrefix(raw, prefix) || len(prefix) > 12*1024 {
		t.Fatalf("超过上限时的结果不合法：err=%v len=%d", err, len(prefix))
	}
}

func TestLocalLargeClientHelloServerDispatch(t *testing.T) {
	pki := newTestPKI(t)
	snap := mustSnapshot(t, 1, vault.Credential{Name: "lh", Secret: "large-hello-secret", Dummy: mustDummy(t), Hosts: []string{"large.example.test"}})
	echo, received := startEchoUpstream(t)
	srv, _, ca := newProxyForTestWithOptions(t, pki, snap, nil, Options{})
	proxyAddr := startProxyFront(t, srv, echo.addr)

	raw := buildClientHelloRecords("large.example.test", []string{"http/1.1"}, 17000)
	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn, raw)
	waitFor(t, func() bool { return ca.leafCacheLen() > 0 })
	var serverRec [1]byte
	if _, err := io.ReadFull(conn, serverRec[:]); err != nil || serverRec[0] != tlsRecordTypeHandshake {
		t.Fatalf("匹配凭据的大 ClientHello 应返回 TLS ServerHello：byte=0x%02x err=%v", serverRec[0], err)
	}
	if len(received()) != 0 {
		t.Fatalf("匹配凭据的大 ClientHello 不应转发到上游：received=%d", len(received()))
	}
	_ = conn.Close()

	echo2, received2 := startEchoUpstream(t)
	conn2 := dialProxyPlain(t, startProxyFront(t, srv, echo2.addr))
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	rawOther := buildClientHelloRecords("other.example.test", []string{"http/1.1"}, 17000)
	writeAllTest(t, conn2, rawOther)
	back := make([]byte, len(rawOther))
	if _, err := io.ReadFull(conn2, back); err != nil || !bytes.Equal(back, rawOther) || !bytes.Equal(received2(), rawOther) {
		t.Fatalf("原样转发的大 ClientHello 不一致：err=%v", err)
	}
}

func TestLocalMalformedAndTimeoutClientHelloRawForwarding(t *testing.T) {
	echo, received := startEchoUpstream(t)
	srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), mustSnapshot(t, 1), nil, Options{ProbeTimeout: 120 * time.Millisecond})
	proxyAddr := startProxyFront(t, srv, echo.addr)

	malformed := []byte{0x16, 0x03, 0x03, 0x00, 0x03, 0x02, 0x00, 0x00, 't', 'a', 'i', 'l'}
	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn, malformed)
	back := make([]byte, len(malformed))
	if _, err := io.ReadFull(conn, back); err != nil || !bytes.Equal(back, malformed) {
		t.Fatalf("畸形 ClientHello 原样转发失败：%x err=%v", back, err)
	}
	_ = conn.Close()
	waitFor(t, func() bool { return bytes.Equal(received(), malformed) })

	conn2 := dialProxyPlain(t, proxyAddr)
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn2, []byte{0x16})
	// Once ProbeTimeout elapses, rawForward forwards 0x16 to echo upstream which echoes it back.
	firstEcho := make([]byte, 1)
	if _, err := io.ReadFull(conn2, firstEcho); err != nil || firstEcho[0] != 0x16 {
		t.Fatalf("超时后首字节未原样转发回显：%x err=%v", firstEcho, err)
	}
	rest := []byte{0x03, 0x03, 0x00, 0x02, 0xde, 0xad}
	writeAllTest(t, conn2, rest)
	gotRest := make([]byte, len(rest))
	if _, err := io.ReadFull(conn2, gotRest); err != nil || !bytes.Equal(gotRest, rest) {
		t.Fatalf("超时后剩余字节原样转发不一致：%x err=%v", gotRest, err)
	}
}

func TestLocalUnterminatedHTTPRequestLineRawForwarding(t *testing.T) {
	echo, _ := startEchoUpstream(t)
	srv, _, _ := newProxyForTestWithOptions(t, newTestPKI(t), mustSnapshot(t, 1), nil, Options{ProbeTimeout: 120 * time.Millisecond})
	proxyAddr := startProxyFront(t, srv, echo.addr)

	for _, prefix := range []string{"GET / HTTP/1.1", "GET / HTTP/1.1\r"} {
		conn := dialProxyPlain(t, proxyAddr)
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		writeAllTest(t, conn, []byte(prefix))
		echoedPrefix := make([]byte, len(prefix))
		if _, err := io.ReadFull(conn, echoedPrefix); err != nil || string(echoedPrefix) != prefix {
			t.Fatalf("未换行前缀 %q 超时后未原样回显：%q err=%v", prefix, echoedPrefix, err)
		}
		writeAllTest(t, conn, []byte("EXTRA-RAW-DATA"))
		gotExtra := make([]byte, len("EXTRA-RAW-DATA"))
		if _, err := io.ReadFull(conn, gotExtra); err != nil || string(gotExtra) != "EXTRA-RAW-DATA" {
			t.Fatalf("未换行前缀 %q 后续数据原样转发失败：%q err=%v", prefix, gotExtra, err)
		}
	}
}

func TestLocalPlaintextH2CPrefaceRawForwarding(t *testing.T) {
	echo, received := startEchoUpstream(t)
	srv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "h2c", Secret: "h2c-secret", Dummy: mustDummy(t), ApplyToHTTP: true,
	}), nil)
	proxyAddr := startProxyFront(t, srv, echo.addr)

	preface := []byte("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\x00\x00\x00\x04\x00\x00\x00\x00\x00")
	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	writeAllTest(t, conn, preface)
	back := make([]byte, len(preface))
	if _, err := io.ReadFull(conn, back); err != nil || !bytes.Equal(back, preface) {
		t.Fatalf("明文 h2c 前导未原样转发：%q err=%v", back, err)
	}
	_ = conn.Close()
	waitFor(t, func() bool { return bytes.Equal(received(), preface) })
}

func TestLocalUnexpected101SwitchingProtocolsReturns502(t *testing.T) {
	secret, dummy := "unsolicited-101-secret", mustDummy(t)
	up := startTCPUpstream(t, func(conn net.Conn) {
		br := bufio.NewReader(conn)
		_, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Leak: "+secret+"\r\n\r\n")
	})
	srv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1, vault.Credential{
		Name: "u101", Secret: secret, Dummy: dummy, Hosts: []string{"u101.example.test"}, ApplyToHTTP: true, CleanResponse: true,
	}), nil)
	resp, body := sendPlainReq(t, startProxyFront(t, srv, up.addr), "GET",
		"GET / HTTP/1.1\r\nHost: u101.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != http.StatusBadGateway || len(body) != 0 || bytes.Contains(body, []byte(secret)) || !resp.Close {
		t.Fatalf("非升级请求收到 101 应返回 502：status=%d body=%q close=%v", resp.StatusCode, body, resp.Close)
	}
}

func TestLocalTLSPassthroughCases(t *testing.T) {
	for _, tc := range []struct {
		name, credHost, sni, alpn string
		checkIssuer               bool
	}{
		{"no-credential-match", "allowed.example.test", "nocred.example.test", "http/1.1", true},
		{"unsupported-alpn", "alpn.example.test", "alpn.example.test", "unsupported/1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pki := newTestPKI(t)
			dummy := mustDummy(t)
			snap := mustSnapshot(t, 1, vault.Credential{Name: tc.name, Secret: "pass-secret", Dummy: dummy, Hosts: []string{tc.credHost}})
			auditCh := make(chan vault.AuditEvent, 4)
			echo, handshakes := startTLSEchoUpstream(t, pki.leaf(t, tc.sni), []string{tc.alpn})
			srv, _, ca := newProxyForTestWithOptions(t, pki, snap, func(c, h string) {
				auditCh <- vault.AuditEvent{Credential: c, Host: h}
			}, Options{})
			proxyAddr := startProxyFront(t, srv, echo.addr)

			tlsConn := dialProxyTLS(t, proxyAddr, tc.sni, pki.roots, []string{tc.alpn})
			defer tlsConn.Close()
			state := tlsConn.ConnectionState()
			if tc.checkIssuer && (len(state.PeerCertificates) == 0 || state.PeerCertificates[0].Issuer.CommonName != "test upstream CA") {
				t.Fatalf("客户端看到的不是上游证书：%+v", state.PeerCertificates)
			}
			if !tc.checkIssuer && state.NegotiatedProtocol != tc.alpn {
				t.Fatalf("协商 ALPN = %q", state.NegotiatedProtocol)
			}
			msg := []byte("payload " + dummy)
			writeAllTest(t, tlsConn, msg)
			back := make([]byte, len(msg))
			if _, err := io.ReadFull(tlsConn, back); err != nil || !bytes.Equal(back, msg) {
				t.Fatalf("透传数据不一致：err=%v", err)
			}
			if ca.leafCacheLen() != 0 || handshakes.Load() != 1 {
				t.Fatalf("不应终止 TLS：leaf=%d handshakes=%d", ca.leafCacheLen(), handshakes.Load())
			}
			select {
			case ev := <-auditCh:
				t.Fatalf("透传连接不应审计：%v", ev)
			case <-time.After(80 * time.Millisecond):
			}
		})
	}
}

func TestLocalWebSocketUpgradeTunnel(t *testing.T) {
	secret, dummy := "ws-secret", mustDummy(t)
	var mu sync.Mutex
	var sawToken, sawUpgrade string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		sawToken, sawUpgrade = r.Header.Get("X-Token"), r.Header.Get("Upgrade")
		mu.Unlock()
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Secret: " + secret + "\r\n\r\n")
		_ = rw.Flush()
		_, _ = io.Copy(conn, rw)
	}), vault.Credential{Name: "ws", Secret: secret, Dummy: dummy, Hosts: []string{"ws.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	conn := dialProxyPlain(t, env.proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	writeAllTest(t, conn, []byte("GET /ws HTTP/1.1\r\nHost: ws.example.test\r\nX-Token: "+dummy+"\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"))
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil || resp.StatusCode != 101 || resp.Header.Get("Upgrade") != "websocket" || resp.Header.Get("X-Secret") != dummy {
		t.Fatalf("101 响应错误：%v %v", resp, err)
	}
	mu.Lock()
	if sawToken != secret || sawUpgrade != "websocket" {
		t.Fatalf("上游未收到升级请求：token=%q upgrade=%q", sawToken, sawUpgrade)
	}
	mu.Unlock()

	for _, payload := range [][]byte{[]byte("websocket-frame-1"), {0x00, 0x01, 0x02, 0xfe, 0xff}} {
		writeAllTest(t, conn, payload)
		back := make([]byte, len(payload))
		if _, err := io.ReadFull(br, back); err != nil || !bytes.Equal(back, payload) {
			t.Fatalf("隧道回显错误：%x err=%v", back, err)
		}
	}
}

func TestServeConnIncludesSniffedHostnameOnError(t *testing.T) {
	srv, _ := newProxyForTest(t, newTestPKI(t), mustSnapshot(t, 1), nil)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedAddr := netip.MustParseAddrPort(ln.Addr().String())
	_ = ln.Close()

	client, server := net.Pipe()
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		_, _ = client.Write(buildClientHelloRecords("unreachable.example.test", []string{"http/1.1"}, 0))
	}()
	err = srv.ServeConn(context.Background(), server, closedAddr)
	_ = client.Close()
	_ = server.Close()
	<-writeDone
	if err == nil || !strings.Contains(err.Error(), "unreachable.example.test") {
		t.Fatalf("错误信息应包含主机名：%v", err)
	}
}
