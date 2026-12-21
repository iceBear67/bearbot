package netfilter

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
)

func addrIP(a net.Addr) net.IP {
	switch v := a.(type) {
	case *net.IPNet:
		return v.IP
	case *net.IPAddr:
		return v.IP
	default:
		return nil
	}
}

func IsLocalAddr(addr netip.Addr) (bool, error) {
	if !addr.IsValid() {
		return false, errors.New("地址无效")
	}
	addr = addr.Unmap().WithZone("")
	if addr.IsLoopback() {
		return true, nil
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return false, fmt.Errorf("列出网络接口失败：%w", err)
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			return false, fmt.Errorf("列出接口 %s 的地址失败：%w", iface.Name, err)
		}
		for _, a := range addrs {
			if local, ok := netip.AddrFromSlice(addrIP(a)); ok && local.Unmap().WithZone("") == addr {
				return true, nil
			}
		}
	}
	return false, nil
}
