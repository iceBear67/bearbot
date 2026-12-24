package proto

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// The proxy password only lives in this process's memory and the Proxy-Authorization header sent to the proxy.
type upstreamProxy struct {
	addr string
	auth string
}

// Does not expose the raw URL in error messages, which may contain credentials.
func ValidateUpstreamProxy(raw string) error {
	_, err := parseUpstreamProxy(raw)
	return err
}

func parseUpstreamProxy(raw string) (*upstreamProxy, error) {
	if raw == "" {
		return nil, nil
	}
	if raw != strings.TrimSpace(raw) {
		return nil, errors.New("upstream_proxy 不能包含首尾空白")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || !strings.EqualFold(u.Scheme, "http") || u.Hostname() == "" ||
		(u.Path != "" && u.Path != "/") || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("upstream_proxy 必须为空或 http://[用户:密码@]主机[:端口] 形式的 HTTP 代理地址")
	}
	port := u.Port()
	if port == "" {
		port = "80"
	} else if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return nil, errors.New("upstream_proxy 的端口必须为 1～65535")
	}
	auth := ""
	if u.User != nil {
		password, _ := u.User.Password()
		auth = "Basic " + base64.StdEncoding.EncodeToString([]byte(u.User.Username()+":"+password))
	}
	return &upstreamProxy{addr: net.JoinHostPort(u.Hostname(), port), auth: auth}, nil
}

func (p *upstreamProxy) dial(ctx context.Context, dialer *net.Dialer, target netip.AddrPort, timeout time.Duration) (net.Conn, error) {
	conn, err := dialer.DialContext(ctx, "tcp", p.addr)
	if err != nil {
		return nil, fmt.Errorf("连接上游代理 %s 失败：%w", p.addr, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	failed := func(err error) (net.Conn, error) {
		stop()
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, fmt.Errorf("上游代理 %s 连接已取消：%w", p.addr, ctx.Err())
		}
		return nil, err
	}
	var deadline time.Time
	if timeout > 0 {
		deadline = time.Now().Add(timeout)
	}
	if ctxDeadline, ok := ctx.Deadline(); ok && (deadline.IsZero() || ctxDeadline.Before(deadline)) {
		deadline = ctxDeadline
	}
	if !deadline.IsZero() {
		if err := conn.SetDeadline(deadline); err != nil {
			return failed(fmt.Errorf("设置上游代理超时失败：%w", err))
		}
	}

	targetText := target.String()
	authHeader := ""
	if p.auth != "" {
		authHeader = "Proxy-Authorization: " + p.auth + "\r\n"
	}
	if _, err := fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", targetText, targetText, authHeader); err != nil {
		return failed(fmt.Errorf("发送上游代理 CONNECT 请求失败：%w", err))
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		return failed(fmt.Errorf("读取上游代理 CONNECT 响应失败：%w", err))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return failed(fmt.Errorf("上游代理拒绝 CONNECT 到 %s：HTTP %d", targetText, resp.StatusCode))
	}
	if !stop() {
		return failed(errors.New("上游代理 CONNECT 连接被取消"))
	}
	if !deadline.IsZero() {
		if err := conn.SetDeadline(time.Time{}); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("清除上游代理超时失败：%w", err)
		}
	}
	if br.Buffered() > 0 {
		return &readerConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

// Preserves CloseWrite for raw byte relay half-close handling.
type readerConn struct {
	net.Conn
	r io.Reader
}

func (c *readerConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (c *readerConn) CloseWrite() error {
	if cw, ok := c.Conn.(closeWriter); ok {
		return cw.CloseWrite()
	}
	return nil
}

func (s *Server) dialTarget(ctx context.Context, target netip.AddrPort) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: defaultDialTimeout, KeepAlive: 30 * time.Second}
	if s.proxy != nil {
		return s.proxy.dial(ctx, dialer, target, defaultDialTimeout)
	}
	network := "tcp4"
	if target.Addr().Is6() {
		network = "tcp6"
	}
	return dialer.DialContext(ctx, network, target.String())
}
