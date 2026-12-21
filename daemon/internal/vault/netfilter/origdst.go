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

const soOriginalDst = 80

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
	level, wantFamily, minLen, addrStart, addrEnd := unix.SOL_IP, uint16(unix.AF_INET), 8, 4, 8
	if isIPv6 {
		level, wantFamily, minLen, addrStart, addrEnd = unix.SOL_IPV6, uint16(unix.AF_INET6), 28, 8, 24
	}

	var result netip.AddrPort
	var sockErr error
	if err := raw.Control(func(fd uintptr) {
		var buf [128]byte
		l := uint32(len(buf))
		r1, _, errno := syscall.Syscall6(
			syscall.SYS_GETSOCKOPT, fd, uintptr(level), uintptr(soOriginalDst),
			uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&l)), 0,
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
		if family := binary.NativeEndian.Uint16(buf[:2]); family != wantFamily || int(l) < minLen {
			sockErr = fmt.Errorf("内核返回的原始目标地址族不匹配：族 %d，长度 %d", family, l)
			return
		}
		port := binary.BigEndian.Uint16(buf[2:4])
		if port == 0 {
			sockErr = errors.New("内核返回的原始目标端口为 0")
			return
		}
		addr, _ := netip.AddrFromSlice(buf[addrStart:addrEnd])
		result = netip.AddrPortFrom(addr, port)
	}); err != nil {
		return netip.AddrPort{}, fmt.Errorf("访问原始套接字失败：%w", err)
	}
	runtime.KeepAlive(conn)
	if sockErr != nil {
		return netip.AddrPort{}, fmt.Errorf("读取原始目标地址失败：%w", sockErr)
	}
	if localIP, ok := netip.AddrFromSlice(local.IP); ok &&
		result.Addr().Unmap() == localIP.Unmap() && result.Port() == uint16(local.Port) {
		return netip.AddrPort{}, fmt.Errorf("连接未经 NAT 重定向：%w", syscall.ENOENT)
	}
	return result, nil
}
