package proto

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"bearbot/daemon/internal/vault"
)

var errHeaderTooLarge = errors.New("request header too large")

func validHTTPToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		}
		return false
	}
	return true
}

func validHeaderValue(value string) bool {
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c == '\t' {
			continue
		}
		if c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func readLineLimited(br *bufio.Reader, limit int) ([]byte, error) {
	if limit <= 0 {
		return nil, errHeaderTooLarge
	}
	var line []byte
	for {
		frag, err := br.ReadSlice('\n')
		if len(frag) > 0 {
			if len(line)+len(frag) > limit {
				return nil, errHeaderTooLarge
			}
			line = append(line, frag...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(line) > 0 {
				return line, io.ErrUnexpectedEOF
			}
			return line, err
		}
		return line, nil
	}
}

func readHeaderBlock(br *bufio.Reader, onFirstLine func(), maxBytes int) ([]byte, error) {
	var block []byte
	first := true
	for {
		remaining := maxBytes - len(block)
		if remaining <= 0 {
			return block, errHeaderTooLarge
		}
		line, err := readLineLimited(br, remaining)
		if len(line) > 0 {
			block = append(block, line...)
			if first {
				first = false
				if onFirstLine != nil {
					onFirstLine()
				}
			}
			if isBlankLine(line) {
				return block, nil
			}
		}
		if err != nil {
			if len(block) == 0 {
				return nil, err
			}
			if errors.Is(err, errHeaderTooLarge) {
				return block, errHeaderTooLarge
			}
			return block, err
		}
		if len(line) == 0 {
			return block, io.ErrUnexpectedEOF
		}
	}
}

type rawRequestHeader struct {
	method    string
	target    string
	rawPath   string
	rawQuery  string
	host      string
	normHost  string
	hasCL     bool
	hasTE     bool
	hasUpload bool
}

func parseRawRequestHeader(block []byte) (*rawRequestHeader, error) {
	lines := bytes.Split(block, []byte{'\n'})
	if len(lines) == 0 {
		return nil, errors.New("请求为空")
	}
	first := strings.TrimSuffix(string(lines[0]), "\r")
	method, target, proto, ok := parseRequestLine(first)
	if !ok || proto != "HTTP/1.1" {
		return nil, errors.New("请求行不合法")
	}
	out := &rawRequestHeader{method: method, target: target}
	var hosts []string
	var teValues []string
	sawEnd := false
	for i := 1; i < len(lines); i++ {
		line := strings.TrimSuffix(string(lines[i]), "\r")
		if line == "" {
			sawEnd = true
			continue
		}
		if sawEnd {
			return nil, errors.New("请求头结束符后存在多余数据")
		}
		if line[0] == ' ' || line[0] == '\t' {
			return nil, errors.New("请求头不支持折叠行")
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			return nil, errors.New("请求头格式不合法")
		}
		name := line[:colon]
		value := strings.Trim(line[colon+1:], " \t")
		if !validHTTPToken(name) || !validHeaderValue(value) {
			return nil, errors.New("请求头名称或值不合法")
		}
		switch {
		case strings.EqualFold(name, "Host"):
			hosts = append(hosts, value)
		case strings.EqualFold(name, "Content-Length"):
			out.hasCL = true
		case strings.EqualFold(name, "Transfer-Encoding"):
			out.hasTE = true
			teValues = append(teValues, strings.TrimSpace(value))
		}
	}
	if !sawEnd {
		return nil, errors.New("请求头未结束")
	}
	if len(hosts) == 0 {
		return nil, errors.New("HTTP/1.1 请求缺少 Host 头")
	}
	if len(hosts) > 1 {
		return nil, errors.New("存在多个 Host 请求头")
	}
	if out.hasCL && out.hasTE {
		return nil, errors.New("请求同时包含 Content-Length 与 Transfer-Encoding")
	}
	if out.hasTE {
		if len(teValues) != 1 || !strings.EqualFold(teValues[0], "chunked") {
			return nil, errors.New("不支持的 Transfer-Encoding")
		}
	}
	normHost, err := vault.NormalizeHost(hosts[0])
	if err != nil {
		return nil, fmt.Errorf("Host 头不合法：%w", err)
	}
	out.host = hosts[0]
	out.normHost = normHost

	if target == "*" {
		out.rawPath = "*"
		out.rawQuery = ""
		return out, nil
	}
	if strings.HasPrefix(target, "/") {
		rawPath, rawQuery := splitRawPathQuery(target)
		if rawPath == "" {
			rawPath = "/"
		}
		out.rawPath = rawPath
		out.rawQuery = rawQuery
		return out, nil
	}
	if strings.Contains(target, "://") {
		u, err := url.ParseRequestURI(target)
		if err != nil || !u.IsAbs() || u.Host == "" {
			return nil, errors.New("absolute-form 请求目标不合法")
		}
		absHost, err := vault.NormalizeHost(u.Host)
		if err != nil {
			return nil, fmt.Errorf("absolute-form 主机名不合法：%w", err)
		}
		if absHost != normHost {
			return nil, errors.New("absolute-form 主机名与 Host 不一致")
		}
		rawPath, rawQuery, err := rawPathFromAbsoluteTarget(target)
		if err != nil {
			return nil, err
		}
		if rawPath == "" {
			rawPath = "/"
		}
		out.rawPath = rawPath
		out.rawQuery = rawQuery
		return out, nil
	}
	return nil, errors.New("不支持的请求目标形式")
}

func splitRawPathQuery(target string) (path, query string) {
	if i := strings.IndexByte(target, '?'); i >= 0 {
		return target[:i], target[i+1:]
	}
	return target, ""
}

func rawPathFromAbsoluteTarget(target string) (string, string, error) {
	i := strings.Index(target, "://")
	if i < 0 {
		return "", "", errors.New("absolute-form 缺少协议")
	}
	rest := target[i+3:]
	slash := strings.IndexByte(rest, '/')
	q := strings.IndexByte(rest, '?')
	start := -1
	if slash >= 0 && (q < 0 || slash < q) {
		start = i + 3 + slash
	} else if q >= 0 {
		return "/", rest[q+1:], nil
	} else {
		return "/", "", nil
	}
	path, query := splitRawPathQuery(target[start:])
	return path, query, nil
}

type connParams struct {
	scheme vault.Scheme
	sni    string
}

type deadlineReadCloser struct {
	rc      io.ReadCloser
	conn    net.Conn
	timeout time.Duration
}

func (r *deadlineReadCloser) Read(p []byte) (int, error) {
	if r.timeout > 0 && r.conn != nil {
		_ = r.conn.SetReadDeadline(time.Now().Add(r.timeout))
	}
	n, err := r.rc.Read(p)
	if errors.Is(err, io.EOF) && r.conn != nil {
		_ = r.conn.SetReadDeadline(time.Time{})
	}
	return n, err
}

func (r *deadlineReadCloser) Close() error {
	return r.rc.Close()
}

func writeH1Error(bw *bufio.Writer, status int) {
	text := http.StatusText(status)
	if text == "" {
		text = "Error"
	}
	_, _ = fmt.Fprintf(bw, "HTTP/1.1 %d %s\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", status, text)
	_ = bw.Flush()
}

func (s *Server) serveH1(ctx context.Context, conn net.Conn, reader io.Reader, dst Addr, params connParams) error {
	br := bufio.NewReaderSize(reader, 32*1024)
	bw := bufio.NewWriterSize(conn, 32*1024)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(s.idleTimeout))
		block, err := readHeaderBlock(br, func() {
			_ = conn.SetReadDeadline(time.Now().Add(s.headerTimeout))
		}, s.maxHeaderBytes)
		if err != nil {
			if errors.Is(err, errHeaderTooLarge) {
				writeH1Error(bw, http.StatusRequestHeaderFieldsTooLarge)
				return nil
			}
			if len(block) == 0 {
				if errors.Is(err, io.EOF) || isTimeout(err) || errors.Is(err, net.ErrClosed) || errors.Is(err, io.ErrUnexpectedEOF) {
					return nil
				}
				return nil
			}
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		_ = conn.SetReadDeadline(time.Time{})
		rawInfo, perr := parseRawRequestHeader(block)
		if perr != nil {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		if params.scheme == vault.SchemeHTTPS && params.sni != "" && rawInfo.normHost != params.sni {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		var prefixReaders []io.Reader
		prefixReaders = append(prefixReaders, bytes.NewReader(block))
		if buffered := br.Buffered(); buffered > 0 {
			pending := make([]byte, buffered)
			if _, rerr := io.ReadFull(br, pending); rerr != nil {
				return rerr
			}
			prefixReaders = append(prefixReaders, bytes.NewReader(pending))
		}
		prefixReaders = append(prefixReaders, reader)
		br.Reset(io.MultiReader(prefixReaders...))
		req, rerr := http.ReadRequest(br)
		if rerr != nil {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		if req.Method != rawInfo.method || req.RequestURI != rawInfo.target || req.ProtoMajor != 1 || req.ProtoMinor != 1 {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		if params.scheme == vault.SchemeHTTP {
			s.auditHost(rawInfo.normHost)
		}
		res, herr := s.handleH1Request(ctx, conn, br, bw, req, rawInfo, params, dst)
		if herr != nil {
			return herr
		}
		if res.hijacked || !res.keepAlive {
			return nil
		}
	}
}

type chunkedWriter struct {
	w *bufio.Writer
}

func (c *chunkedWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	var head [32]byte
	start := len(head)
	v := len(p)
	for v > 0 {
		start--
		head[start] = "0123456789abcdef"[v&0xf]
		v >>= 4
	}
	if _, err := c.w.Write(head[start:]); err != nil {
		return 0, err
	}
	if _, err := c.w.WriteString("\r\n"); err != nil {
		return 0, err
	}
	if _, err := c.w.Write(p); err != nil {
		return 0, err
	}
	if _, err := c.w.WriteString("\r\n"); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *chunkedWriter) Flush() error { return c.w.Flush() }

func (c *chunkedWriter) finish(trailers http.Header) error {
	if len(trailers) == 0 {
		if _, err := c.w.WriteString("0\r\n\r\n"); err != nil {
			return err
		}
		return c.w.Flush()
	}
	keys := make([]string, 0, len(trailers))
	for k := range trailers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if _, err := c.w.WriteString("0\r\n"); err != nil {
		return err
	}
	for _, k := range keys {
		for _, v := range trailers[k] {
			if _, err := fmt.Fprintf(c.w, "%s: %s\r\n", k, v); err != nil {
				return err
			}
		}
	}
	if _, err := c.w.WriteString("\r\n"); err != nil {
		return err
	}
	return c.w.Flush()
}

type h1Result struct {
	keepAlive bool
	hijacked  bool
}
