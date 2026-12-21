// Package netfilter implements VAULT_DESIGN 3.1, 3.2, 3.3 and 12: the
// nftables table that redirects bearbot user traffic to the credential vault,
// original destination lookup for accepted connections, IPv6 availability and
// local address checks.
package netfilter

import (
	"encoding/binary"
	"errors"
	"fmt"
	"sort"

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

// Config controls the rules installed in the inet bearbot_vault table
// (VAULT_DESIGN 3.1).
type Config struct {
	// SkUID is the UID of the bearbot user whose sockets are intercepted.
	SkUID uint32
	// InterceptTCPPorts are destination TCP ports redirected to ListenPort.
	InterceptTCPPorts []int
	// BlockUDPPorts are destination UDP ports rejected with port unreachable.
	BlockUDPPorts []int
	// ListenPort is the vault transparent proxy port on loopback.
	ListenPort uint16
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
	sort.Ints(out)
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
	for _, p := range tcpPorts {
		if p == int(cfg.ListenPort) {
			return Config{}, fmt.Errorf("intercept_tcp_ports 不能包含 vault 监听端口 %d", cfg.ListenPort)
		}
	}
	return Config{
		SkUID:             cfg.SkUID,
		InterceptTCPPorts: tcpPorts,
		BlockUDPPorts:     udpPorts,
		ListenPort:        cfg.ListenPort,
	}, nil
}

func skuidExprs(uid uint32) []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeySKUID, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: binary.BigEndian.AppendUint32(nil, uid)},
	}
}

func nfprotoExprs(proto byte) []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{proto}},
	}
}

func l4protoExprs(proto byte) []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyL4PROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{proto}},
	}
}

func tcpDportExprs(port int) []expr.Any {
	return []expr.Any{
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 2, Len: 2},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: binary.BigEndian.AppendUint16(nil, uint16(port))},
	}
}

func udpDportExprs(port int) []expr.Any {
	return []expr.Any{
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 2, Len: 2},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: binary.BigEndian.AppendUint16(nil, uint16(port))},
	}
}

func nonLoopbackIPv4Exprs() []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{unix.NFPROTO_IPV4}},
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: 16, Len: 1},
		&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: []byte{127}},
	}
}

func nonLoopbackIPv6Exprs() []expr.Any {
	var loopback [16]byte
	loopback[15] = 1
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{unix.NFPROTO_IPV6}},
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: 24, Len: 16},
		&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: loopback[:]},
	}
}

func dnatExprs(listenPort uint16) []expr.Any {
	return []expr.Any{
		&expr.Immediate{Register: 1, Data: []byte{127, 0, 0, 1}},
		&expr.Immediate{Register: 2, Data: binary.BigEndian.AppendUint16(nil, listenPort)},
		&expr.NAT{
			Type:        expr.NATTypeDestNAT,
			Family:      uint32(unix.NFPROTO_IPV4),
			RegAddrMin:  1,
			RegProtoMin: 2,
			Specified:   true,
		},
	}
}

func dnatIPv6Exprs(listenPort uint16) []expr.Any {
	var loopback [16]byte
	loopback[15] = 1
	return []expr.Any{
		&expr.Immediate{Register: 1, Data: loopback[:]},
		&expr.Immediate{Register: 2, Data: binary.BigEndian.AppendUint16(nil, listenPort)},
		&expr.NAT{
			Type:        expr.NATTypeDestNAT,
			Family:      uint32(unix.NFPROTO_IPV6),
			RegAddrMin:  1,
			RegProtoMin: 2,
			Specified:   true,
		},
	}
}

func concatExprs(groups ...[]expr.Any) []expr.Any {
	total := 0
	for _, g := range groups {
		total += len(g)
	}
	out := make([]expr.Any, 0, total)
	for _, g := range groups {
		out = append(out, g...)
	}
	return out
}

func rejectExprs(code uint8) []expr.Any {
	return []expr.Any{&expr.Reject{Type: nftRejectICMPUnreach, Code: code}}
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

// Install creates or atomically replaces the inet bearbot_vault table and all
// chains and rules in a single nftables batch (VAULT_DESIGN 3.1).
func Install(cfg Config) error {
	cfg, err := normalizeConfig(cfg)
	if err != nil {
		return err
	}
	ipv6, err := IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}

	conn, err := nftables.New()
	if err != nil {
		return fmt.Errorf("打开 nftables 连接失败：%w", err)
	}
	old, err := findTable(conn)
	if err != nil {
		return err
	}
	if old != nil {
		conn.DelTable(old)
	}
	table := conn.AddTable(&nftables.Table{Family: nftables.TableFamilyINet, Name: tableName})
	accept := nftables.ChainPolicyAccept
	natChain := conn.AddChain(&nftables.Chain{
		Name:     natChainName,
		Table:    table,
		Type:     nftables.ChainTypeNAT,
		Hooknum:  nftables.ChainHookOutput,
		Priority: nftables.ChainPriorityNATDest,
		Policy:   &accept,
	})
	filterChain := conn.AddChain(&nftables.Chain{
		Name:     fltChainName,
		Table:    table,
		Type:     nftables.ChainTypeFilter,
		Hooknum:  nftables.ChainHookOutput,
		Priority: nftables.ChainPriorityFilter,
		Policy:   &accept,
	})

	for _, port := range cfg.InterceptTCPPorts {
		conn.AddRule(&nftables.Rule{
			Table: table,
			Chain: natChain,
			Exprs: concatExprs(
				skuidExprs(cfg.SkUID),
				nonLoopbackIPv4Exprs(),
				l4protoExprs(unix.IPPROTO_TCP),
				tcpDportExprs(port),
				dnatExprs(cfg.ListenPort),
			),
		})
		if ipv6 {
			conn.AddRule(&nftables.Rule{
				Table: table,
				Chain: natChain,
				Exprs: concatExprs(
					skuidExprs(cfg.SkUID),
					nonLoopbackIPv6Exprs(),
					l4protoExprs(unix.IPPROTO_TCP),
					tcpDportExprs(port),
					dnatIPv6Exprs(cfg.ListenPort),
				),
			})
		}
	}

	for _, port := range cfg.BlockUDPPorts {
		conn.AddRule(&nftables.Rule{
			Table: table,
			Chain: filterChain,
			Exprs: concatExprs(
				skuidExprs(cfg.SkUID),
				nfprotoExprs(unix.NFPROTO_IPV4),
				l4protoExprs(unix.IPPROTO_UDP),
				udpDportExprs(port),
				rejectExprs(icmpPortUnreachable),
			),
		})
		if ipv6 {
			conn.AddRule(&nftables.Rule{
				Table: table,
				Chain: filterChain,
				Exprs: concatExprs(
					skuidExprs(cfg.SkUID),
					nfprotoExprs(unix.NFPROTO_IPV6),
					l4protoExprs(unix.IPPROTO_UDP),
					udpDportExprs(port),
					rejectExprs(icmp6PortUnreachable),
				),
			})
		}
	}

	if err := conn.Flush(); err != nil {
		return fmt.Errorf("安装 nftables 表 %s 失败：%w", tableName, err)
	}
	return nil
}

// Remove deletes the inet bearbot_vault table. Removing a missing table is
// not an error so cleanup can run after partial startup.
func Remove() error {
	conn, err := nftables.New()
	if err != nil {
		return fmt.Errorf("打开 nftables 连接失败：%w", err)
	}
	old, err := findTable(conn)
	if err != nil {
		return err
	}
	if old == nil {
		return nil
	}
	conn.DelTable(old)
	if err := conn.Flush(); err != nil {
		return fmt.Errorf("删除 nftables 表 %s 失败：%w", tableName, err)
	}
	return nil
}

// Exists reports whether the inet bearbot_vault table is installed.
func Exists() (bool, error) {
	conn, err := nftables.New()
	if err != nil {
		return false, fmt.Errorf("打开 nftables 连接失败：%w", err)
	}
	t, err := findTable(conn)
	if err != nil {
		return false, err
	}
	return t != nil, nil
}
