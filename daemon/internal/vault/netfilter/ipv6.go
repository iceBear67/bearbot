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
	switch v, err := strconv.Atoi(strings.TrimSpace(string(data))); {
	case err != nil:
		return false, fmt.Errorf("解析 %s 失败：%w", path, err)
	case v == 0:
		return false, nil
	case v == 1:
		return true, nil
	default:
		return false, fmt.Errorf("%s 的值 %d 不合法", path, v)
	}
}

// Missing proc IPv6 entries mean the kernel has IPv6 disabled and yield false.
func IPv6Available() (bool, error) {
	for _, path := range []string{ipv6AllDisablePath, ipv6LoDisablePath} {
		disabled, err := readDisableIPv6(path)
		if err != nil || disabled {
			return false, err
		}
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
		if ip := addrIP(a); ip != nil && ip.To4() == nil && ip.To16() != nil {
			return true, nil
		}
	}
	return false, nil
}
