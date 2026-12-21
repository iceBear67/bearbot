package netfilter

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
)

const (
	ipv6AllDisablePath = "/proc/sys/net/ipv6/conf/all/disable_ipv6"
	ipv6LoDisablePath  = "/proc/sys/net/ipv6/conf/lo/disable_ipv6"
)

func readDisableIPv6(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, fmt.Errorf("读取 %s 失败：%w", path, err)
	}
	v, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		return false, fmt.Errorf("解析 %s 失败：%w", path, err)
	}
	switch v {
	case 0:
		return false, nil
	case 1:
		return true, nil
	default:
		return false, fmt.Errorf("%s 的值 %d 不合法", path, v)
	}
}

// IPv6Available reports whether IPv6 is enabled for all interfaces and the
// loopback interface and loopback has an IPv6 address (VAULT_DESIGN 3.3).
// Missing proc IPv6 entries mean the kernel has IPv6 disabled and yield false.
func IPv6Available() (bool, error) {
	allDisabled, err := readDisableIPv6(ipv6AllDisablePath)
	if err != nil {
		return false, err
	}
	if allDisabled {
		return false, nil
	}
	loDisabled, err := readDisableIPv6(ipv6LoDisablePath)
	if err != nil {
		return false, err
	}
	if loDisabled {
		return false, nil
	}
	lo, err := net.InterfaceByName("lo")
	if err != nil {
		return false, fmt.Errorf("查询回环接口失败：%w", err)
	}
	addrs, err := lo.Addrs()
	if err != nil {
		return false, fmt.Errorf("查询回环接口地址失败：%w", err)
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
		if ip != nil && ip.To4() == nil && ip.To16() != nil {
			return true, nil
		}
	}
	return false, nil
}
