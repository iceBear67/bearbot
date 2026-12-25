package netfilter

import (
	"bytes"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

func hasNetAdmin() bool {
	data, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, "CapEff:") {
			continue
		}
		hexStr := strings.TrimSpace(strings.TrimPrefix(line, "CapEff:"))
		v, err := strconv.ParseUint(hexStr, 16, 64)
		if err != nil {
			return false
		}
		const capNetAdmin = 12
		return v&(1<<capNetAdmin) != 0
	}
	return false
}

func TestLocalConfigValidation(t *testing.T) {
	bad := []Config{
		{ListenPort: 0, InterceptTCPPorts: []int{80}},
		{ListenPort: 15001, InterceptTCPPorts: []int{0}},
		{ListenPort: 15001, InterceptTCPPorts: []int{70000}},
		{ListenPort: 15001, InterceptTCPPorts: []int{80, 80}},
		{ListenPort: 15001, InterceptTCPPorts: []int{80, 15001}},
		{ListenPort: 15001, BlockUDPPorts: []int{-1}},
		{ListenPort: 15001, BlockUDPPorts: []int{443, 443}},
		{ListenPort: 15001, BlockUDPPorts: []int{65536}},
	}
	for i, cfg := range bad {
		if err := Install(cfg); err == nil {
			t.Fatalf("非法配置 %d 应返回错误：%+v", i, cfg)
		}
	}
	if _, err := normalizePortList("ports", nil); err != nil {
		t.Fatal(err)
	}
	norm, err := normalizeConfig(Config{
		SkUID:             1001,
		InterceptTCPPorts: []int{443, 80},
		BlockUDPPorts:     []int{8443, 443},
		ListenPort:        15001,
	})
	if err != nil {
		t.Fatalf("valid normalizeConfig: %v", err)
	}
	if !slices.Equal(norm.InterceptTCPPorts, []int{80, 443}) || !slices.Equal(norm.BlockUDPPorts, []int{443, 8443}) {
		t.Fatalf("normalized ports = tcp:%v udp:%v", norm.InterceptTCPPorts, norm.BlockUDPPorts)
	}
}

func TestLocalIPv6Available(t *testing.T) {
	ok, err := IPv6Available()
	if err != nil {
		t.Fatalf("检测 IPv6 失败：%v", err)
	}
	allRaw, err := os.ReadFile("/proc/sys/net/ipv6/conf/all/disable_ipv6")
	if err == nil {
		loRaw, loErr := os.ReadFile("/proc/sys/net/ipv6/conf/lo/disable_ipv6")
		if loErr == nil {
			allDisabled := strings.TrimSpace(string(allRaw)) != "0"
			loDisabled := strings.TrimSpace(string(loRaw)) != "0"
			if allDisabled || loDisabled {
				if ok {
					t.Fatal("sysctl 禁用 IPv6 时应返回 false")
				}
			}
		}
	}
	if ok {
		lo, err := net.InterfaceByName("lo")
		if err != nil {
			t.Fatal(err)
		}
		addrs, err := lo.Addrs()
		if err != nil {
			t.Fatal(err)
		}
		has6 := false
		for _, a := range addrs {
			if ipn, isNet := a.(*net.IPNet); isNet && ipn.IP.To4() == nil && ipn.IP.To16() != nil {
				has6 = true
			}
		}
		if !has6 {
			t.Fatal("IPv6Available 为 true 时回环接口应具有 IPv6 地址")
		}
	}
}

func TestLocalOriginalDstOnUnredirectedConnections(t *testing.T) {
	if _, err := OriginalDst(nil); err == nil {
		t.Fatal("nil 连接应返回错误")
	}
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	if _, err := OriginalDst(c1); err == nil {
		t.Fatal("非 TCP 连接应返回错误")
	}

	// Unix socket implements syscall.Conn but LocalAddr() is not *net.TCPAddr.
	unixDir, err := os.MkdirTemp("", "bvn")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(unixDir)
	unixSock := filepath.Join(unixDir, "u.sock")
	uln, err := net.Listen("unix", unixSock)
	if err != nil {
		t.Fatal(err)
	}
	defer uln.Close()
	uDone := make(chan net.Conn, 1)
	go func() {
		c, err := uln.Accept()
		if err == nil {
			uDone <- c
		}
	}()
	uClient, err := net.Dial("unix", unixSock)
	if err != nil {
		t.Fatal(err)
	}
	defer uClient.Close()
	uServer := <-uDone
	defer uServer.Close()
	if _, err := OriginalDst(uServer); err == nil || !strings.Contains(err.Error(), "地址族") {
		t.Fatalf("Unix socket 应返回地址族错误：%v", err)
	}

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	done := make(chan net.Conn, 1)
	go func() {
		c, err := ln.Accept()
		if err == nil {
			done <- c
		}
	}()
	client, err := net.Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server := <-done
	if addr, err := OriginalDst(server); !errors.Is(err, syscall.ENOENT) {
		_ = server.Close()
		t.Fatalf("未经过 NAT 重定向的 IPv4 连接应返回 ENOENT，得到 addr=%s err=%v（server=%s client=%s）", addr, err, server.LocalAddr(), client.LocalAddr())
	}
	// Closed TCP conn returns socket access error.
	_ = server.Close()
	if _, err := OriginalDst(server); err == nil {
		t.Fatal("已关闭的 TCP 连接应返回错误")
	}

	ok6, err := IPv6Available()
	if err == nil && ok6 {
		ln6, err := net.Listen("tcp6", "[::1]:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln6.Close()
		done6 := make(chan net.Conn, 1)
		go func() {
			c, err := ln6.Accept()
			if err == nil {
				done6 <- c
			}
		}()
		client6, err := net.Dial("tcp6", ln6.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer client6.Close()
		server6 := <-done6
		defer server6.Close()
		if addr, err := OriginalDst(server6); !errors.Is(err, syscall.ENOENT) {
			t.Fatalf("未经过 NAT 重定向的 IPv6 连接应返回 ENOENT，得到 addr=%s err=%v", addr, err)
		}
	}
}

func TestLocalIsLocalAddr(t *testing.T) {
	if ip := addrIP(&net.IPAddr{IP: net.IPv4(127, 0, 0, 1)}); ip == nil || !ip.Equal(net.IPv4(127, 0, 0, 1)) {
		t.Fatalf("addrIP(*net.IPAddr) = %v", ip)
	}
	if ip := addrIP(&net.UnixAddr{Name: "/tmp/x", Net: "unix"}); ip != nil {
		t.Fatalf("addrIP(*net.UnixAddr) = %v, want nil", ip)
	}

	for _, s := range []string{"127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "::ffff:127.2.3.4"} {
		addr := netip.MustParseAddr(s)
		ok, err := IsLocalAddr(addr)
		if err != nil || !ok {
			t.Fatalf("%s 应为本地回环地址：ok=%v err=%v", s, ok, err)
		}
	}
	var ifaceV4, ifaceLinkLocal netip.Addr
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				if addr, ok := netip.AddrFromSlice(ipn.IP); ok && !addr.IsLoopback() {
					u := addr.Unmap()
					if u.Is4() && !ifaceV4.IsValid() {
						ifaceV4 = u
					}
					if u.Is6() && u.IsLinkLocalUnicast() && !ifaceLinkLocal.IsValid() {
						ifaceLinkLocal = u.WithZone(iface.Name)
					}
				}
			}
		}
	}
	if ifaceV4.IsValid() {
		ok, err := IsLocalAddr(ifaceV4)
		if err != nil || !ok {
			t.Fatalf("接口地址 %s 应判定为本地：ok=%v err=%v", ifaceV4, ok, err)
		}
		mapped := netip.AddrFrom16(ifaceV4.As16())
		if ok, err := IsLocalAddr(mapped); err != nil || !ok {
			t.Fatalf("IPv4 映射的本地接口地址 %s 应判定为本地：ok=%v err=%v", mapped, ok, err)
		}
	}
	if ifaceLinkLocal.IsValid() {
		if ok, err := IsLocalAddr(ifaceLinkLocal); err != nil || !ok {
			t.Fatalf("带 zone 的本机链路本地地址 %s 应判定为本地：ok=%v err=%v", ifaceLinkLocal, ok, err)
		}
	}
	for _, s := range []string{"192.0.2.1", "::ffff:192.0.2.1", "2001:db8::1", "fe80::dead:beef%lo"} {
		ok, err := IsLocalAddr(netip.MustParseAddr(s))
		if err != nil {
			t.Fatal(err)
		}
		if ok {
			t.Fatalf("%s 不应判定为本地地址", s)
		}
	}
	if _, err := IsLocalAddr(netip.Addr{}); err == nil {
		t.Fatal("无效地址应返回错误")
	}
}

func TestLocalInstallExistsRemoveWithCapability(t *testing.T) {
	if !hasNetAdmin() {
		t.Skip("需要 CAP_NET_ADMIN，跳过真实 nftables 安装测试")
	}
	_ = Remove()
	t.Cleanup(func() { _ = Remove() })

	cfg := Config{
		SkUID:             1000,
		InterceptTCPPorts: []int{80, 443},
		BlockUDPPorts:     []int{443},
		ListenPort:        15001,
	}
	if err := Install(cfg); err != nil {
		t.Fatalf("安装 nftables 表失败：%v", err)
	}
	exists, err := Exists()
	if err != nil || !exists {
		t.Fatalf("表应存在：exists=%v err=%v", exists, err)
	}

	conn, err := nftables.New()
	if err != nil {
		t.Fatal(err)
	}
	table, err := findTable(conn)
	if err != nil || table == nil {
		t.Fatalf("找不到表：%v", err)
	}
	chains, err := conn.ListChains()
	if err != nil {
		t.Fatalf("列出链失败：%v", err)
	}
	wantUIDData := binary.NativeEndian.AppendUint32(nil, cfg.SkUID)
	var natRules, filterRules int
	for _, ch := range chains {
		if ch.Table == nil || ch.Table.Name != tableName {
			continue
		}
		rules, err := conn.GetRules(table, ch)
		if err != nil {
			t.Fatalf("列出链 %s 的规则失败：%v", ch.Name, err)
		}
		switch ch.Name {
		case natChainName:
			natRules = len(rules)
		case fltChainName:
			filterRules = len(rules)
		}
		for _, rule := range rules {
			if len(rule.Exprs) < 9 {
				t.Fatalf("链 %s 规则表达式过短 (%d)：%#v", ch.Name, len(rule.Exprs), rule.Exprs)
			}
			metaUID, ok := rule.Exprs[0].(*expr.Meta)
			if !ok || metaUID.Key != expr.MetaKeySKUID {
				t.Fatalf("链 %s 规则[0] 应为 MetaKeySKUID，得到 %#v", ch.Name, rule.Exprs[0])
			}
			cmpUID, ok := rule.Exprs[1].(*expr.Cmp)
			if !ok || cmpUID.Op != expr.CmpOpEq || !bytes.Equal(cmpUID.Data, wantUIDData) {
				t.Fatalf("链 %s 规则[1] skuid 编码错误：得到 %#v，期望 Data=%x", ch.Name, rule.Exprs[1], wantUIDData)
			}
			metaProto, ok := rule.Exprs[2].(*expr.Meta)
			if !ok || metaProto.Key != expr.MetaKeyNFPROTO {
				t.Fatalf("链 %s 规则[2] 应为 MetaKeyNFPROTO，得到 %#v", ch.Name, rule.Exprs[2])
			}
			cmpProto, ok := rule.Exprs[3].(*expr.Cmp)
			if !ok || cmpProto.Op != expr.CmpOpEq || len(cmpProto.Data) != 1 {
				t.Fatalf("链 %s 规则[3] nfproto 错误：%#v", ch.Name, rule.Exprs[3])
			}
			fam := familyIPv4
			if cmpProto.Data[0] == unix.NFPROTO_IPV6 {
				fam = familyIPv6
			} else if cmpProto.Data[0] != unix.NFPROTO_IPV4 {
				t.Fatalf("链 %s 未知 nfproto：%v", ch.Name, cmpProto.Data)
			}
			switch ch.Name {
			case natChainName:
				if len(rule.Exprs) != 13 {
					t.Fatalf("output_nat 规则表达式数量 = %d，期望 13：%#v", len(rule.Exprs), rule.Exprs)
				}
				plLoop, ok1 := rule.Exprs[4].(*expr.Payload)
				cmpLoop, ok2 := rule.Exprs[5].(*expr.Cmp)
				if !ok1 || !ok2 || plLoop.Base != expr.PayloadBaseNetworkHeader || plLoop.Offset != fam.dstOffset || plLoop.Len != fam.dstLen ||
					cmpLoop.Op != expr.CmpOpNeq || !bytes.Equal(cmpLoop.Data, fam.loopbackMatch) {
					t.Fatalf("output_nat 回环排除表达式错误：%#v %#v", rule.Exprs[4], rule.Exprs[5])
				}
				metaL4, ok1 := rule.Exprs[6].(*expr.Meta)
				cmpL4, ok2 := rule.Exprs[7].(*expr.Cmp)
				if !ok1 || !ok2 || metaL4.Key != expr.MetaKeyL4PROTO || cmpL4.Op != expr.CmpOpEq || !bytes.Equal(cmpL4.Data, []byte{unix.IPPROTO_TCP}) {
					t.Fatalf("output_nat L4 协议匹配错误：%#v %#v", rule.Exprs[6], rule.Exprs[7])
				}
				immIP, ok1 := rule.Exprs[10].(*expr.Immediate)
				immPort, ok2 := rule.Exprs[11].(*expr.Immediate)
				natExpr, ok3 := rule.Exprs[12].(*expr.NAT)
				wantPort := binary.BigEndian.AppendUint16(nil, cfg.ListenPort)
				if !ok1 || !ok2 || !ok3 || !bytes.Equal(immIP.Data, fam.loopbackTarget) || !bytes.Equal(immPort.Data, wantPort) ||
					natExpr.Type != expr.NATTypeDestNAT || natExpr.Family != uint32(fam.proto) {
					t.Fatalf("output_nat DNAT 表达式错误：%#v %#v %#v", rule.Exprs[10], rule.Exprs[11], rule.Exprs[12])
				}
			case fltChainName:
				if len(rule.Exprs) != 9 {
					t.Fatalf("output_filter 规则表达式数量 = %d，期望 9：%#v", len(rule.Exprs), rule.Exprs)
				}
				metaL4, ok1 := rule.Exprs[4].(*expr.Meta)
				cmpL4, ok2 := rule.Exprs[5].(*expr.Cmp)
				if !ok1 || !ok2 || metaL4.Key != expr.MetaKeyL4PROTO || cmpL4.Op != expr.CmpOpEq || !bytes.Equal(cmpL4.Data, []byte{unix.IPPROTO_UDP}) {
					t.Fatalf("output_filter L4 协议匹配错误：%#v %#v", rule.Exprs[4], rule.Exprs[5])
				}
				rej, ok := rule.Exprs[8].(*expr.Reject)
				if !ok || rej.Type != nftRejectICMPUnreach || rej.Code != fam.rejectCode {
					t.Fatalf("output_filter Reject 表达式错误：%#v", rule.Exprs[8])
				}
			}
		}
	}
	if natRules == 0 || filterRules == 0 {
		t.Fatalf("规则数量异常：nat=%d filter=%d", natRules, filterRules)
	}

	emptyCfg := Config{SkUID: uint32(os.Getuid()), ListenPort: 15002}
	if err := Install(emptyCfg); err != nil {
		t.Fatalf("替换为空端口表失败：%v", err)
	}
	var foundNat, foundFilter bool
	chains, err = conn.ListChains()
	if err != nil {
		t.Fatalf("列出链失败：%v", err)
	}
	for _, ch := range chains {
		if ch.Table == nil || ch.Table.Name != tableName {
			continue
		}
		switch ch.Name {
		case natChainName:
			foundNat = true
		case fltChainName:
			foundFilter = true
		}
	}
	if !foundNat || !foundFilter {
		t.Fatalf("表内缺少输出链：nat=%v filter=%v", foundNat, foundFilter)
	}
	table, err = findTable(conn)
	if err != nil || table == nil {
		t.Fatalf("找不到表：%v", err)
	}
	for _, ch := range chains {
		if ch.Table == nil || ch.Table.Name != tableName {
			continue
		}
		rules, err := conn.GetRules(table, ch)
		if err != nil {
			t.Fatalf("列出链 %s 的规则失败：%v", ch.Name, err)
		}
		if len(rules) != 0 {
			t.Fatalf("空端口配置下链 %s 仍有 %d 条规则", ch.Name, len(rules))
		}
	}

	if err := Install(cfg); err != nil {
		t.Fatalf("重新安装完整规则失败：%v", err)
	}

	udpListener, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	defer udpListener.Close()
	udpAddr := udpListener.LocalAddr().(*net.UDPAddr)
	udpCfg := Config{SkUID: uint32(os.Getuid()), BlockUDPPorts: []int{udpAddr.Port}, ListenPort: 15998}
	if err := Install(udpCfg); err != nil {
		t.Fatalf("安装 UDP 拒绝规则失败：%v", err)
	}
	client, err := net.DialUDP("udp4", nil, udpAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	buf := make([]byte, 16)
	_, writeErr := client.Write([]byte("blocked"))
	if writeErr != nil {
		// 本机输出链拒绝数据包时，内核可能直接向发送方返回 EPERM。
		if !errors.Is(writeErr, syscall.EPERM) && !errors.Is(writeErr, syscall.ECONNREFUSED) {
			t.Fatalf("被拒绝的 UDP 写入返回非预期错误：%v", writeErr)
		}
	} else {
		if err := client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, _, readErr := client.ReadFromUDP(buf); !errors.Is(readErr, syscall.ECONNREFUSED) {
			t.Fatalf("被拒绝的 UDP 流量应返回 ECONNREFUSED，得到：%v", readErr)
		}
	}
	if err := Remove(); err != nil {
		t.Fatalf("删除表失败：%v", err)
	}
	// 使用新连接，避免上一次发送产生的 ICMP 错误影响本次写入。
	allowed, err := net.DialUDP("udp4", nil, udpAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer allowed.Close()
	const want = "allowed"
	if _, err := allowed.Write([]byte(want)); err != nil {
		t.Fatalf("删除规则后发送 UDP 数据包失败：%v", err)
	}
	if err := udpListener.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	n, _, err := udpListener.ReadFromUDP(buf)
	if err != nil {
		t.Fatalf("删除规则后接收 UDP 数据包失败：%v", err)
	}
	if string(buf[:n]) != want {
		t.Fatalf("监听端口收到的首个 UDP 数据包为 %q，期望收到删除规则后发送的 %q", buf[:n], want)
	}
	exists, err = Exists()
	if err != nil || exists {
		t.Fatalf("删除后表不应存在：exists=%v err=%v", exists, err)
	}
	if err := Remove(); err != nil {
		t.Fatalf("重复删除不应失败：%v", err)
	}
}
