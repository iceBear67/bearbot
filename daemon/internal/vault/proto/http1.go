package proto

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http/httpguts"
)

var errHeaderTooLarge = errors.New("request header too large")

func readHeaderBlock(br *bufio.Reader, onFirstLine func(), maxBytes int) ([]byte, error) {
	var block []byte
	for first := true; ; first = false {
		var line []byte
		for {
			frag, err := br.ReadSlice('\n')
			if len(block)+len(line)+len(frag) > maxBytes {
				return block, errHeaderTooLarge
			}
			line = append(line, frag...)
			if errors.Is(err, bufio.ErrBufferFull) {
				continue
			}
			if len(line) > 0 {
				block = append(block, line...)
				if first && onFirstLine != nil {
					onFirstLine()
				}
				if isBlankLine(line) {
					return block, nil
				}
			}
			if err != nil {
				if len(block) == 0 {
					return nil, err
				}
				if errors.Is(err, io.EOF) {
					return block, io.ErrUnexpectedEOF
				}
				return block, err
			}
			if len(line) == 0 {
				return block, io.ErrUnexpectedEOF
			}
			break
		}
	}
}

type rawRequestHeader struct {
	method   string
	target   string
	rawPath  string
	rawQuery string
	host     string
	normHost string
}

func parseRawRequestHeader(block []byte) (*rawRequestHeader, error) {
	lines := bytes.Split(block, []byte{'\n'})
	method, target, ok := parseRequestLine(strings.TrimSuffix(string(lines[0]), "\r"))
	if !ok {
		return nil, errors.New("请求行不合法")
	}
	var hosts, teValues []string
	var hasCL, sawEnd bool
	for _, rawLine := range lines[1:] {
		line := strings.TrimSuffix(string(rawLine), "\r")
		if line == "" {
			sawEnd = true
			continue
		}
		if sawEnd || line[0] == ' ' || line[0] == '\t' {
			return nil, errors.New("请求头格式不合法")
		}
		name, rawVal, hasColon := strings.Cut(line, ":")
		value := strings.Trim(rawVal, " \t")
		if !hasColon || !httpguts.ValidHeaderFieldName(name) || !httpguts.ValidHeaderFieldValue(value) {
			return nil, errors.New("请求头格式不合法")
		}
		switch {
		case strings.EqualFold(name, "Host"):
			hosts = append(hosts, value)
		case strings.EqualFold(name, "Content-Length"):
			hasCL = true
		case strings.EqualFold(name, "Transfer-Encoding"):
			teValues = append(teValues, value)
		}
	}
	if !sawEnd || len(hosts) != 1 || (hasCL && len(teValues) > 0) ||
		(len(teValues) > 0 && (len(teValues) != 1 || !strings.EqualFold(teValues[0], "chunked"))) {
		return nil, errors.New("HTTP/1.1 请求头不合法")
	}
	normHost, err := vault.NormalizeHost(hosts[0])
	if err != nil {
		return nil, fmt.Errorf("Host 头不合法：%w", err)
	}
	out := &rawRequestHeader{method: method, target: target, host: hosts[0], normHost: normHost}

	switch {
	case target == "*":
		out.rawPath = "*"
	case strings.HasPrefix(target, "/"):
		out.rawPath, out.rawQuery, _ = strings.Cut(target, "?")
	case strings.Contains(target, "://"):
		u, err := url.ParseRequestURI(target)
		if err != nil || !u.IsAbs() || u.Host == "" {
			return nil, errors.New("absolute-form 请求目标不合法")
		}
		if absHost, err := vault.NormalizeHost(u.Host); err != nil || absHost != normHost {
			return nil, errors.New("absolute-form 主机名不合法或与 Host 不一致")
		}
		_, rest, _ := strings.Cut(target, "://")
		if idx := strings.IndexAny(rest, "/?"); idx < 0 {
			out.rawPath = "/"
		} else if rest[idx] == '?' {
			out.rawPath, out.rawQuery = "/", rest[idx+1:]
		} else {
			out.rawPath, out.rawQuery, _ = strings.Cut(rest[idx:], "?")
		}
	default:
		return nil, errors.New("不支持的请求目标形式")
	}
	if out.rawPath == "" {
		out.rawPath = "/"
	}
	return out, nil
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

func (r *deadlineReadCloser) Close() error { return r.rc.Close() }

func writeH1Error(bw *bufio.Writer, status int) {
	_ = writeH1ResponseHead(bw, status, http.Header{"Connection": {"close"}, "Content-Length": {"0"}})
	_ = bw.Flush()
}

func writeSortedHeaders(bw *bufio.Writer, headers http.Header, rejectCRLF bool) error {
	for _, k := range slices.Sorted(maps.Keys(headers)) {
		for _, v := range headers[k] {
			if rejectCRLF && strings.ContainsAny(v, "\r\n") {
				return fmt.Errorf("响应头 %s 包含非法换行", k)
			}
			if _, err := fmt.Fprintf(bw, "%s: %s\r\n", k, v); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Server) serveH1(ctx context.Context, conn net.Conn, reader io.Reader, dst Addr, params connParams) error {
	br := bufio.NewReaderSize(reader, 32*1024)
	bw := bufio.NewWriterSize(conn, 32*1024)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(defaultIdleTimeout))
		block, err := readHeaderBlock(br, func() {
			_ = conn.SetReadDeadline(time.Now().Add(defaultHeaderTimeout))
		}, defaultMaxHeaderBytes)
		if err != nil {
			if errors.Is(err, errHeaderTooLarge) {
				writeH1Error(bw, http.StatusRequestHeaderFieldsTooLarge)
			} else if len(block) > 0 {
				writeH1Error(bw, http.StatusBadRequest)
			}
			return nil
		}
		_ = conn.SetReadDeadline(time.Time{})
		rawInfo, perr := parseRawRequestHeader(block)
		if perr != nil || (params.scheme == vault.SchemeHTTPS && params.sni != "" && rawInfo.normHost != params.sni) {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
		}
		prefixReaders := []io.Reader{bytes.NewReader(block)}
		if buffered := br.Buffered(); buffered > 0 {
			pending := make([]byte, buffered)
			if _, rerr := io.ReadFull(br, pending); rerr != nil {
				return rerr
			}
			prefixReaders = append(prefixReaders, bytes.NewReader(pending))
		}
		br.Reset(io.MultiReader(append(prefixReaders, reader)...))
		req, rerr := http.ReadRequest(br)
		if rerr != nil || req.Method != rawInfo.method || req.RequestURI != rawInfo.target || req.ProtoMajor != 1 || req.ProtoMinor != 1 {
			writeH1Error(bw, http.StatusBadRequest)
			return nil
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

type h1Result struct {
	keepAlive bool
	hijacked  bool
}
