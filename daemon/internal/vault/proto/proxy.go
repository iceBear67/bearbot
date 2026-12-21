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

// upstreamProxy sends every upstream TCP connection through an HTTP proxy with
// CONNECT (VAULT_DESIGN 7.4). It is configured from [vault] upstream_proxy; the
// password, when present, only lives in this process's memory and the
// Proxy-Authorization header sent to the proxy.
type upstreamProxy struct {
	addr string
	auth string
}

// ValidateUpstreamProxy checks the upstream_proxy option without exposing the
// raw URL in error messages (which may contain credentials).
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
		token := base64.StdEncoding.EncodeToString([]byte(u.User.Username() + ":" + password))
		auth = "Basic " + token
	}
	return &upstreamProxy{addr: net.JoinHostPort(u.Hostname(), port), auth: auth}, nil
}

// dial opens a CONNECT tunnel for target through the HTTP proxy. The deadline
// for dialing and the CONNECT exchange is bounded by timeout and ctx; after
// the tunnel is established the connection is returned with deadlines cleared.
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
	var req strings.Builder
	req.WriteString("CONNECT ")
	req.WriteString(targetText)
	req.WriteString(" HTTP/1.1\r\nHost: ")
	req.WriteString(targetText)
	req.WriteString("\r\n")
	if p.auth != "" {
		req.WriteString("Proxy-Authorization: ")
		req.WriteString(p.auth)
		req.WriteString("\r\n")
	}
	req.WriteString("\r\n")
	if _, err := io.WriteString(conn, req.String()); err != nil {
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
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, fmt.Errorf("上游代理 %s 连接已取消：%w", p.addr, ctx.Err())
		}
		return nil, errors.New("上游代理 CONNECT 连接被取消")
	}
	if !deadline.IsZero() {
		if err := conn.SetDeadline(time.Time{}); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("清除上游代理超时失败：%w", err)
		}
	}
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

// bufferedConn preserves bytes already read into a bufio.Reader while
// performing the CONNECT response exchange. It keeps CloseWrite for the raw
// byte relay's half-close handling.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// dialTarget connects to target directly or through the configured upstream
// proxy. network is tcp4 or tcp6 for direct connections; proxied connections
// resolve the proxy address with the container's normal DNS.
func (s *Server) dialTarget(ctx context.Context, network string, target netip.AddrPort) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: s.dialTimeout, KeepAlive: 30 * time.Second}
	if s.proxy != nil {
		return s.proxy.dial(ctx, dialer, target, s.dialTimeout)
	}
	return dialer.DialContext(ctx, network, target.String())
}
