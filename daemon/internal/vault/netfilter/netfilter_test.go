package netfilter

import (
	"bytes"
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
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
	defer server.Close()
	if addr, err := OriginalDst(server); err == nil {
		t.Fatalf("未经过 NAT 重定向的 IPv4 连接应返回错误，得到 %s（server=%s client=%s）", addr, server.LocalAddr(), client.LocalAddr())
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
		if addr, err := OriginalDst(server6); err == nil {
			t.Fatalf("未经过 NAT 重定向的 IPv6 连接应返回错误，得到 %s", addr)
		}
	}
}

func TestLocalIsLocalAddr(t *testing.T) {
	for _, s := range []string{"127.0.0.1", "127.1.2.3", "::1"} {
		addr := netip.MustParseAddr(s)
		ok, err := IsLocalAddr(addr)
		if err != nil || !ok {
			t.Fatalf("%s 应为本地回环地址：ok=%v err=%v", s, ok, err)
		}
	}
	var ifaceAddr netip.Addr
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
					ifaceAddr = addr.Unmap()
					break
				}
			}
		}
		if ifaceAddr.IsValid() {
			break
		}
	}
	if ifaceAddr.IsValid() {
		ok, err := IsLocalAddr(ifaceAddr)
		if err != nil || !ok {
			t.Fatalf("接口地址 %s 应判定为本地：ok=%v err=%v", ifaceAddr, ok, err)
		}
	}
	for _, s := range []string{"192.0.2.1", "2001:db8::1"} {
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
			if len(rule.Exprs) < 2 {
				t.Fatalf("链 %s 规则表达式过短：%#v", ch.Name, rule.Exprs)
			}
			meta, ok := rule.Exprs[0].(*expr.Meta)
			if !ok || meta.Key != expr.MetaKeySKUID {
				t.Fatalf("链 %s 规则首个表达式应为 MetaKeySKUID，得到 %#v", ch.Name, rule.Exprs[0])
			}
			cmp, ok := rule.Exprs[1].(*expr.Cmp)
			if !ok || cmp.Op != expr.CmpOpEq || !bytes.Equal(cmp.Data, wantUIDData) {
				t.Fatalf("链 %s 规则 skuid 编码错误：得到 %#v，期望 Data=%x", ch.Name, rule.Exprs[1], wantUIDData)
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
	udpPort := udpListener.LocalAddr().(*net.UDPAddr).Port
	udpCfg := Config{SkUID: uint32(os.Getuid()), BlockUDPPorts: []int{udpPort}, ListenPort: 15998}
	if err := Install(udpCfg); err != nil {
		t.Fatalf("安装 UDP 拒绝规则失败：%v", err)
	}
	client, err := net.DialUDP("udp4", nil, udpListener.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	buf := make([]byte, 16)
	if _, err := client.Write([]byte("hello")); err == nil {
		_ = client.SetReadDeadline(time.Now().Add(time.Second))
		if _, _, err := client.ReadFromUDP(buf); err == nil {
			t.Fatal("被拒绝的 UDP 流量不应收到响应数据")
		}
	}
	_ = udpListener.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, _, err := udpListener.ReadFromUDP(buf); err == nil {
		t.Fatal("被拒绝的 UDP 数据包不应到达本地监听端口")
	}
	if err := Remove(); err != nil {
		t.Fatalf("删除表失败：%v", err)
	}
	exists, err = Exists()
	if err != nil || exists {
		t.Fatalf("删除后表不应存在：exists=%v err=%v", exists, err)
	}
	if err := Remove(); err != nil {
		t.Fatalf("重复删除不应失败：%v", err)
	}
}
