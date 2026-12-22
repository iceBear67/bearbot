package netfilter

import (
	"encoding/binary"
	"errors"
	"fmt"
	"slices"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

const (
	tableName    = "bearbot_vault"
	natChainName = "output_nat"
	fltChainName = "output_filter"

	nftRejectICMPUnreach = uint32(unix.NFT_REJECT_ICMP_UNREACH)
	icmpPortUnreachable  = uint8(3)
	icmp6PortUnreachable = uint8(4)
)

type Config struct {
	SkUID             uint32
	InterceptTCPPorts []int
	BlockUDPPorts     []int
	ListenPort        uint16
}

func normalizePortList(name string, ports []int) ([]int, error) {
	if len(ports) == 0 {
		return nil, nil
	}
	seen := make(map[int]struct{}, len(ports))
	out := make([]int, 0, len(ports))
	for _, p := range ports {
		if p < 1 || p > 65535 {
			return nil, fmt.Errorf("%s 中的端口 %d 不在 1 到 65535 之间", name, p)
		}
		if _, ok := seen[p]; ok {
			return nil, fmt.Errorf("%s 中的端口 %d 重复", name, p)
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	slices.Sort(out)
	return out, nil
}

func normalizeConfig(cfg Config) (Config, error) {
	if cfg.ListenPort == 0 {
		return Config{}, errors.New("vault 监听端口不能为空")
	}
	tcpPorts, err := normalizePortList("intercept_tcp_ports", cfg.InterceptTCPPorts)
	if err != nil {
		return Config{}, err
	}
	udpPorts, err := normalizePortList("block_udp_ports", cfg.BlockUDPPorts)
	if err != nil {
		return Config{}, err
	}
	if slices.Contains(tcpPorts, int(cfg.ListenPort)) {
		return Config{}, fmt.Errorf("intercept_tcp_ports 不能包含 vault 监听端口 %d", cfg.ListenPort)
	}
	cfg.InterceptTCPPorts = tcpPorts
	cfg.BlockUDPPorts = udpPorts
	return cfg, nil
}

func metaEq(key expr.MetaKey, data []byte) []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: key, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: data},
	}
}

func dportExprs(port int) []expr.Any {
	return []expr.Any{
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 2, Len: 2},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: binary.BigEndian.AppendUint16(nil, uint16(port))},
	}
}

func dnatExprs(family byte, ip []byte, listenPort uint16) []expr.Any {
	return []expr.Any{
		&expr.Immediate{Register: 1, Data: ip},
		&expr.Immediate{Register: 2, Data: binary.BigEndian.AppendUint16(nil, listenPort)},
		&expr.NAT{
			Type:        expr.NATTypeDestNAT,
			Family:      uint32(family),
			RegAddrMin:  1,
			RegProtoMin: 2,
			Specified:   true,
		},
	}
}

func findTable(conn *nftables.Conn) (*nftables.Table, error) {
	tables, err := conn.ListTablesOfFamily(nftables.TableFamilyINet)
	if err != nil {
		return nil, fmt.Errorf("列出 inet 表失败：%w", err)
	}
	for _, t := range tables {
		if t.Name == tableName {
			return t, nil
		}
	}
	return nil, nil
}

func openAndFindTable() (*nftables.Conn, *nftables.Table, error) {
	conn, err := nftables.New()
	if err != nil {
		return nil, nil, fmt.Errorf("打开 nftables 连接失败：%w", err)
	}
	old, err := findTable(conn)
	if err != nil {
		return nil, nil, err
	}
	return conn, old, nil
}

type familySpec struct {
	proto          byte
	dstOffset      uint32
	dstLen         uint32
	loopbackMatch  []byte
	loopbackTarget []byte
	rejectCode     uint8
}

var (
	ipv6LoopbackBytes = []byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}
	familyIPv4        = familySpec{
		proto:          unix.NFPROTO_IPV4,
		dstOffset:      16,
		dstLen:         1,
		loopbackMatch:  []byte{127},
		loopbackTarget: []byte{127, 0, 0, 1},
		rejectCode:     icmpPortUnreachable,
	}
	familyIPv6 = familySpec{
		proto:          unix.NFPROTO_IPV6,
		dstOffset:      24,
		dstLen:         16,
		loopbackMatch:  ipv6LoopbackBytes,
		loopbackTarget: ipv6LoopbackBytes,
		rejectCode:     icmp6PortUnreachable,
	}
)

func Install(cfg Config) error {
	cfg, err := normalizeConfig(cfg)
	if err != nil {
		return err
	}
	ipv6, err := IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	conn, old, err := openAndFindTable()
	if err != nil {
		return err
	}
	if old != nil {
		conn.DelTable(old)
	}
	table := conn.AddTable(&nftables.Table{Family: nftables.TableFamilyINet, Name: tableName})
	accept := nftables.ChainPolicyAccept
	natChain := conn.AddChain(&nftables.Chain{
		Name: natChainName, Table: table, Type: nftables.ChainTypeNAT,
		Hooknum: nftables.ChainHookOutput, Priority: nftables.ChainPriorityNATDest, Policy: &accept,
	})
	filterChain := conn.AddChain(&nftables.Chain{
		Name: fltChainName, Table: table, Type: nftables.ChainTypeFilter,
		Hooknum: nftables.ChainHookOutput, Priority: nftables.ChainPriorityFilter, Policy: &accept,
	})

	families := []familySpec{familyIPv4}
	if ipv6 {
		families = append(families, familyIPv6)
	}
	uidData := binary.NativeEndian.AppendUint32(nil, cfg.SkUID)

	for _, port := range cfg.InterceptTCPPorts {
		for _, fam := range families {
			exprs := slices.Concat(
				metaEq(expr.MetaKeySKUID, uidData),
				metaEq(expr.MetaKeyNFPROTO, []byte{fam.proto}),
				[]expr.Any{
					&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: fam.dstOffset, Len: fam.dstLen},
					&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: fam.loopbackMatch},
				},
				metaEq(expr.MetaKeyL4PROTO, []byte{unix.IPPROTO_TCP}),
				dportExprs(port),
				dnatExprs(fam.proto, fam.loopbackTarget, cfg.ListenPort),
			)
			conn.AddRule(&nftables.Rule{Table: table, Chain: natChain, Exprs: exprs})
		}
	}
	for _, port := range cfg.BlockUDPPorts {
		for _, fam := range families {
			exprs := slices.Concat(
				metaEq(expr.MetaKeySKUID, uidData),
				metaEq(expr.MetaKeyNFPROTO, []byte{fam.proto}),
				metaEq(expr.MetaKeyL4PROTO, []byte{unix.IPPROTO_UDP}),
				dportExprs(port),
				[]expr.Any{&expr.Reject{Type: nftRejectICMPUnreach, Code: fam.rejectCode}},
			)
			conn.AddRule(&nftables.Rule{Table: table, Chain: filterChain, Exprs: exprs})
		}
	}
	if err := conn.Flush(); err != nil {
		return fmt.Errorf("安装 nftables 表 %s 失败：%w", tableName, err)
	}
	return nil
}

// Removing a missing table is not an error so cleanup can run after partial startup.
func Remove() error {
	conn, old, err := openAndFindTable()
	if err != nil || old == nil {
		return err
	}
	conn.DelTable(old)
	if err := conn.Flush(); err != nil {
		return fmt.Errorf("删除 nftables 表 %s 失败：%w", tableName, err)
	}
	return nil
}

func Exists() (bool, error) {
	_, t, err := openAndFindTable()
	return t != nil, err
}
