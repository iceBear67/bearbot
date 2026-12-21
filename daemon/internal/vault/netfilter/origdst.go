package netfilter

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	soOriginalDst     = 80 // SO_ORIGINAL_DST at SOL_IP (VAULT_DESIGN 3.2)
	ip6tSOOriginalDst = 80
)

// OriginalDst returns the destination address and port from before NAT
// redirection for an accepted TCP connection (VAULT_DESIGN 3.2). It reads
// SO_ORIGINAL_DST for IPv4 sockets and IP6T_SO_ORIGINAL_DST for IPv6 sockets.
// A connection that was not redirected fails, usually with ENOENT.
func OriginalDst(conn net.Conn) (netip.AddrPort, error) {
	if conn == nil {
		return netip.AddrPort{}, errors.New("连接不能为空")
	}
	sysConn, ok := conn.(syscall.Conn)
	if !ok {
		return netip.AddrPort{}, errors.New("连接不支持读取套接字选项")
	}
	local, ok := conn.LocalAddr().(*net.TCPAddr)
	if !ok || local.IP == nil {
		return netip.AddrPort{}, fmt.Errorf("无法确定连接地址族：%v", conn.LocalAddr())
	}
	isIPv6 := local.IP.To4() == nil
	raw, err := sysConn.SyscallConn()
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("获取原始套接字失败：%w", err)
	}
	level := unix.SOL_IP
	opt := soOriginalDst
	if isIPv6 {
		level = unix.SOL_IPV6
		opt = ip6tSOOriginalDst
	}

	var result netip.AddrPort
	var sockErr error
	if err := raw.Control(func(fd uintptr) {
		var buf [128]byte
		l := uint32(len(buf))
		r1, _, errno := syscall.Syscall6(
			syscall.SYS_GETSOCKOPT,
			fd,
			uintptr(level),
			uintptr(opt),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&l)),
			0,
		)
		if errno != 0 {
			sockErr = errno
			return
		}
		if r1 != 0 {
			sockErr = syscall.EIO
			return
		}
		if int(l) < 2 {
			sockErr = errors.New("内核返回的原始目标地址为空")
			return
		}
		family := binary.NativeEndian.Uint16(buf[:2])
		switch {
		case isIPv6:
			if family != unix.AF_INET6 || int(l) < 28 {
				sockErr = fmt.Errorf("内核返回的原始目标地址族不匹配：族 %d，长度 %d", family, l)
				return
			}
			var addr16 [16]byte
			copy(addr16[:], buf[8:24])
			port := binary.BigEndian.Uint16(buf[2:4])
			if port == 0 {
				sockErr = errors.New("内核返回的原始目标端口为 0")
				return
			}
			result = netip.AddrPortFrom(netip.AddrFrom16(addr16), port)
		default:
			if family != unix.AF_INET || int(l) < 8 {
				sockErr = fmt.Errorf("内核返回的原始目标地址族不匹配：族 %d，长度 %d", family, l)
				return
			}
			var addr4 [4]byte
			copy(addr4[:], buf[4:8])
			port := binary.BigEndian.Uint16(buf[2:4])
			if port == 0 {
				sockErr = errors.New("内核返回的原始目标端口为 0")
				return
			}
			result = netip.AddrPortFrom(netip.AddrFrom4(addr4), port)
		}
	}); err != nil {
		return netip.AddrPort{}, fmt.Errorf("访问原始套接字失败：%w", err)
	}
	runtime.KeepAlive(conn)
	if sockErr != nil {
		return netip.AddrPort{}, fmt.Errorf("读取原始目标地址失败：%w", sockErr)
	}
	localIP, ok := netip.AddrFromSlice(local.IP)
	if ok {
		localPort := uint16(local.Port)
		if result.Addr().Unmap() == localIP.Unmap() && result.Port() == localPort {
			// Some kernels return the ordinary destination for a socket that
			// was never redirected. A redirected connection always has a
			// different destination port than the vault listener.
			return netip.AddrPort{}, fmt.Errorf("连接未经 NAT 重定向：%w", syscall.ENOENT)
		}
	}
	return result, nil
}
