// Package vault implements the credential store, compiled credential snapshot,
// request replacement and response cleaning, host audit storage and management
// service from VAULT_DESIGN 5, 6.2, 6.4, 6.6 and 10.
package vault

import (
	"crypto/rand"
	"encoding/base32"
	"errors"
	"fmt"
	"net"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DummyPrefix starts every placeholder token (VAULT_DESIGN 5.1).
	DummyPrefix = "bbv1_"
	// DummyLength is the fixed length of a placeholder token.
	DummyLength = len(DummyPrefix) + 32

	dummyAlphabet = "abcdefghijklmnopqrstuvwxyz234567"
)

var dummyEncoding = base32.NewEncoding(dummyAlphabet).WithPadding(base32.NoPadding)

// Credential is one stored credential. Secret is omitted from list and get
// results unless the caller explicitly asks to reveal it.
type Credential struct {
	Name         string    `json:"name"`
	Secret       string    `json:"secret,omitempty"`
	Dummy        string    `json:"dummy"`
	Hosts        []string  `json:"hosts"`
	PathPrefixes []string  `json:"pathPrefixes"`
	Placements   []string  `json:"placements"`
	ApplyToHTTP  bool      `json:"applyToHttp"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

func (c Credential) clone() Credential {
	c.Hosts = append([]string{}, c.Hosts...)
	c.PathPrefixes = append([]string{}, c.PathPrefixes...)
	c.Placements = append([]string{}, c.Placements...)
	return c
}

// NewDummy returns a new placeholder token made of "bbv1_" and 32 lower case
// base32 characters generated from crypto/rand (VAULT_DESIGN 5.1).
func NewDummy() (string, error) {
	var raw [20]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("生成占位令牌失败：%w", err)
	}
	return DummyPrefix + dummyEncoding.EncodeToString(raw[:]), nil
}

// ValidDummy reports whether s is a placeholder token in the format of
// VAULT_DESIGN 5.1.
func ValidDummy(s string) bool {
	if len(s) != DummyLength || !strings.HasPrefix(s, DummyPrefix) {
		return false
	}
	for i := len(DummyPrefix); i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= '2' && c <= '7') {
			continue
		}
		return false
	}
	return true
}

func validHostName(name string) bool {
	if name == "" || len(name) > 253 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
				continue
			}
			return false
		}
	}
	return true
}

func normalizeHostSuffix(s string) (string, error) {
	if s == "" {
		return "", errors.New("主机后缀不能为空")
	}
	v := strings.ToLower(s)
	if strings.HasSuffix(v, ".") {
		v = v[:len(v)-1]
	}
	if !validHostName(v) {
		return "", fmt.Errorf("主机后缀 %q 不合法", s)
	}
	return v, nil
}

// NormalizeHosts returns the sorted unique lower case host suffix list with
// trailing dots removed. Every entry must be a legal DNS name (VAULT_DESIGN 5.1).
func NormalizeHosts(hosts []string) ([]string, error) {
	if len(hosts) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(hosts))
	out := make([]string, 0, len(hosts))
	for _, host := range hosts {
		v, err := normalizeHostSuffix(host)
		if err != nil {
			return nil, err
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	sort.Strings(out)
	return out, nil
}

// NormalizeHost normalizes a request host or authority value for matching and
// audit: removes a numeric port, lower cases the name and removes one trailing
// dot. IPv6 literals and syntactically invalid names are rejected.
func NormalizeHost(host string) (string, error) {
	if host == "" {
		return "", errors.New("主机为空")
	}
	s := host
	if strings.Contains(s, ":") {
		if strings.HasPrefix(s, "[") {
			return "", fmt.Errorf("主机 %q 不合法", host)
		}
		h, port, err := net.SplitHostPort(s)
		if err != nil || port == "" {
			return "", fmt.Errorf("主机 %q 不合法", host)
		}
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return "", fmt.Errorf("主机 %q 的端口不合法", host)
			}
		}
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", fmt.Errorf("主机 %q 的端口不合法", host)
		}
		s = h
	}
	v := strings.ToLower(s)
	if strings.HasSuffix(v, ".") {
		v = v[:len(v)-1]
	}
	if !validHostName(v) {
		return "", fmt.Errorf("主机 %q 不合法", host)
	}
	return v, nil
}

// NormalizePathPrefixes validates and normalizes path prefix entries: every
// entry starts with "/", contains no dot segment, query, fragment or control
// byte, and is cleaned with path.Clean (VAULT_DESIGN 5.1).
func NormalizePathPrefixes(prefixes []string) ([]string, error) {
	if len(prefixes) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(prefixes))
	out := make([]string, 0, len(prefixes))
	for _, prefix := range prefixes {
		if prefix == "" {
			return nil, errors.New("路径前缀不能为空")
		}
		if !strings.HasPrefix(prefix, "/") {
			return nil, fmt.Errorf("路径前缀 %q 必须以 / 开头", prefix)
		}
		for i := 0; i < len(prefix); i++ {
			c := prefix[i]
			if c < 0x20 || c == 0x7f {
				return nil, fmt.Errorf("路径前缀 %q 包含控制字符", prefix)
			}
		}
		if strings.ContainsAny(prefix, "?#\\") {
			return nil, fmt.Errorf("路径前缀 %q 包含非法字符", prefix)
		}
		for _, seg := range strings.Split(prefix, "/") {
			if seg == "." || seg == ".." {
				return nil, fmt.Errorf("路径前缀 %q 包含 . 或 .. 路径段", prefix)
			}
		}
		cleaned := path.Clean(prefix)
		if cleaned == "." {
			cleaned = "/"
		}
		if _, ok := seen[cleaned]; ok {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	sort.Strings(out)
	return out, nil
}

func normalizeRequestPath(p string) string {
	if p == "" {
		return "/"
	}
	if p[0] != '/' {
		p = "/" + p
	}
	cleaned := path.Clean(p)
	if cleaned == "." {
		return "/"
	}
	return cleaned
}

func pathPrefixMatches(prefix, requestPath string) bool {
	if prefix == "/" {
		return true
	}
	if requestPath == prefix {
		return true
	}
	return strings.HasPrefix(requestPath, prefix+"/")
}

func pathAllowed(prefixes []string, requestPath string) bool {
	if len(prefixes) == 0 {
		return true
	}
	p := normalizeRequestPath(requestPath)
	for _, prefix := range prefixes {
		if pathPrefixMatches(prefix, p) {
			return true
		}
	}
	return false
}

func validHeaderToken(s string) bool {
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

func validQueryName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

// NormalizePlacements validates and normalizes placement entries. Header names
// are lower case because HTTP header names are case insensitive; query names
// keep their case (VAULT_DESIGN 5.1).
func NormalizePlacements(placements []string) ([]string, error) {
	if len(placements) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(placements))
	out := make([]string, 0, len(placements))
	for _, raw := range placements {
		if raw == "" {
			return nil, errors.New("替换位置不能为空")
		}
		var norm string
		switch {
		case raw == "header:*":
			norm = "header:*"
		case strings.HasPrefix(raw, "header:"):
			name := raw[len("header:"):]
			if name == "" {
				return nil, fmt.Errorf("替换位置 %q 缺少请求头名称", raw)
			}
			if name == "*" {
				norm = "header:*"
				break
			}
			if !validHeaderToken(name) {
				return nil, fmt.Errorf("替换位置 %q 的请求头名称不合法", raw)
			}
			norm = "header:" + strings.ToLower(name)
		case raw == "authorization:basic":
			norm = raw
		case raw == "query:*":
			norm = raw
		case strings.HasPrefix(raw, "query:"):
			name := raw[len("query:"):]
			if name == "" {
				return nil, fmt.Errorf("替换位置 %q 缺少查询参数名称", raw)
			}
			if !validQueryName(name) {
				return nil, fmt.Errorf("替换位置 %q 的查询参数名称不合法", raw)
			}
			norm = "query:" + name
		case raw == "path":
			norm = raw
		case raw == "body":
			norm = raw
		default:
			return nil, fmt.Errorf("不支持的替换位置 %q", raw)
		}
		if _, ok := seen[norm]; ok {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	sort.Strings(out)
	return out, nil
}

type placementFlags struct {
	all       bool
	headerAll bool
	headers   map[string]struct{}
	queryAll  bool
	queries   map[string]struct{}
	basic     bool
	path      bool
	body      bool
}

func compilePlacements(normalized []string) (placementFlags, error) {
	f := placementFlags{
		headers: make(map[string]struct{}),
		queries: make(map[string]struct{}),
	}
	if len(normalized) == 0 {
		f.all = true
		return f, nil
	}
	for _, p := range normalized {
		switch {
		case p == "header:*":
			f.headerAll = true
		case strings.HasPrefix(p, "header:"):
			f.headers[p[len("header:"):]] = struct{}{}
		case p == "authorization:basic":
			f.basic = true
		case p == "query:*":
			f.queryAll = true
		case strings.HasPrefix(p, "query:"):
			f.queries[p[len("query:"):]] = struct{}{}
		case p == "path":
			f.path = true
		case p == "body":
			f.body = true
		default:
			return placementFlags{}, fmt.Errorf("不支持的替换位置 %q", p)
		}
	}
	return f, nil
}

func (f placementFlags) allowsHeader() bool {
	return f.all || f.headerAll || len(f.headers) > 0
}

func (f placementFlags) allowsHeaderName(name string) bool {
	if f.all || f.headerAll {
		return true
	}
	_, ok := f.headers[strings.ToLower(name)]
	return ok
}

func (f placementFlags) allowsQueryName(name string) bool {
	if f.all || f.queryAll {
		return true
	}
	_, ok := f.queries[name]
	return ok
}

func (f placementFlags) allowsBasic() bool { return f.all || f.basic }

func (f placementFlags) allowsPath() bool { return f.all || f.path }

func (f placementFlags) allowsBody() bool { return f.all || f.body }

func validateSecretForPlacements(secret string, f placementFlags) error {
	if f.allowsHeader() && strings.ContainsAny(secret, "\r\n\x00") {
		return errors.New("真实凭据包含回车、换行或 NUL，不能用于请求头位置")
	}
	return nil
}

func validCredentialName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}
