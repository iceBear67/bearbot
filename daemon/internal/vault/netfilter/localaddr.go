package netfilter

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
)

// IsLocalAddr reports whether addr is a loopback address or one of the
// container's own interface addresses (VAULT_DESIGN 3.2).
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
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			default:
				continue
			}
			local, ok := netip.AddrFromSlice(ip)
			if !ok {
				continue
			}
			if local.Unmap().WithZone("") == addr {
				return true, nil
			}
		}
	}
	return false, nil
}
