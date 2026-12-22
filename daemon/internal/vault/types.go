package vault

import (
	"crypto/rand"
	"encoding/base32"
	"errors"
	"fmt"
	"net"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	DummyPrefix = "bbv1_"
	DummyLength = len(DummyPrefix) + 32

	dummyAlphabet = "abcdefghijklmnopqrstuvwxyz234567"
)

var dummyEncoding = base32.NewEncoding(dummyAlphabet).WithPadding(base32.NoPadding)

type Credential struct {
	Name          string    `json:"name"`
	Secret        string    `json:"secret,omitempty"`
	Dummy         string    `json:"dummy"`
	Hosts         []string  `json:"hosts"`
	PathPrefixes  []string  `json:"pathPrefixes"`
	Placements    []string  `json:"placements"`
	ApplyToHTTP   bool      `json:"applyToHttp"`
	CleanResponse bool      `json:"cleanResponse"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

func (c Credential) clone() Credential {
	c.Hosts = append([]string{}, c.Hosts...)
	c.PathPrefixes = append([]string{}, c.PathPrefixes...)
	c.Placements = append([]string{}, c.Placements...)
	return c
}

func NewDummy() (string, error) {
	var raw [20]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("生成占位令牌失败：%w", err)
	}
	return DummyPrefix + dummyEncoding.EncodeToString(raw[:]), nil
}

func ValidDummy(s string) bool {
	if len(s) != DummyLength || !strings.HasPrefix(s, DummyPrefix) {
		return false
	}
	for i := len(DummyPrefix); i < len(s); i++ {
		if c := s[i]; !((c >= 'a' && c <= 'z') || (c >= '2' && c <= '7')) {
			return false
		}
	}
	return true
}

func dedupeSorted(items []string, norm func(string) (string, error)) ([]string, error) {
	if len(items) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, item := range items {
		v, err := norm(item)
		if err != nil {
			return nil, err
		}
		if _, ok := seen[v]; !ok {
			seen[v] = struct{}{}
			out = append(out, v)
		}
	}
	slices.Sort(out)
	return out, nil
}

func validHostName(name string) bool {
	if name == "" || len(name) > 253 {
		return false
	}
	for label := range strings.SplitSeq(name, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := range len(label) {
			if c := label[i]; !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

func NormalizeHosts(hosts []string) ([]string, error) {
	return dedupeSorted(hosts, func(s string) (string, error) {
		if s == "" {
			return "", errors.New("主机后缀不能为空")
		}
		v := strings.TrimSuffix(strings.ToLower(s), ".")
		if !validHostName(v) {
			return "", fmt.Errorf("主机后缀 %q 不合法", s)
		}
		return v, nil
	})
}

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
		if p, err := strconv.ParseUint(port, 10, 16); err != nil || p == 0 {
			return "", fmt.Errorf("主机 %q 的端口不合法", host)
		}
		s = h
	}
	v := strings.TrimSuffix(strings.ToLower(s), ".")
	if !validHostName(v) {
		return "", fmt.Errorf("主机 %q 不合法", host)
	}
	return v, nil
}

func NormalizePathPrefixes(prefixes []string) ([]string, error) {
	return dedupeSorted(prefixes, func(prefix string) (string, error) {
		switch {
		case prefix == "":
			return "", errors.New("路径前缀不能为空")
		case !strings.HasPrefix(prefix, "/"):
			return "", fmt.Errorf("路径前缀 %q 必须以 / 开头", prefix)
		case !validNonControl(prefix):
			return "", fmt.Errorf("路径前缀 %q 包含控制字符", prefix)
		case strings.ContainsAny(prefix, "?#\\"):
			return "", fmt.Errorf("路径前缀 %q 包含非法字符", prefix)
		}
		for seg := range strings.SplitSeq(prefix, "/") {
			if seg == "." || seg == ".." {
				return "", fmt.Errorf("路径前缀 %q 包含 . 或 .. 路径段", prefix)
			}
		}
		if cleaned := path.Clean(prefix); cleaned != "." {
			return cleaned, nil
		}
		return "/", nil
	})
}

func pathAllowed(prefixes []string, requestPath string) bool {
	if len(prefixes) == 0 {
		return true
	}
	if !strings.HasPrefix(requestPath, "/") {
		requestPath = "/" + requestPath
	}
	p := path.Clean(requestPath)
	if p == "." {
		p = "/"
	}
	for _, prefix := range prefixes {
		if prefix == "/" || p == prefix || strings.HasPrefix(p, prefix+"/") {
			return true
		}
	}
	return false
}

func validHeaderToken(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}
	return true
}

func validNonControl(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if s[i] < 0x20 || s[i] == 0x7f {
			return false
		}
	}
	return true
}

func NormalizePlacements(placements []string) ([]string, error) {
	return dedupeSorted(placements, func(raw string) (string, error) {
		switch {
		case raw == "":
			return "", errors.New("替换位置不能为空")
		case raw == "header:*", raw == "authorization:basic", raw == "authorization:bearer", raw == "query:*", raw == "path", raw == "body":
			return raw, nil
		case strings.HasPrefix(raw, "header:"):
			name := raw[len("header:"):]
			if name == "" {
				return "", fmt.Errorf("替换位置 %q 缺少请求头名称", raw)
			}
			if !validHeaderToken(name) {
				return "", fmt.Errorf("替换位置 %q 的请求头名称不合法", raw)
			}
			return "header:" + strings.ToLower(name), nil
		case strings.HasPrefix(raw, "query:"):
			name := raw[len("query:"):]
			if name == "" {
				return "", fmt.Errorf("替换位置 %q 缺少查询参数名称", raw)
			}
			if !validNonControl(name) {
				return "", fmt.Errorf("替换位置 %q 的查询参数名称不合法", raw)
			}
			return raw, nil
		default:
			return "", fmt.Errorf("不支持的替换位置 %q", raw)
		}
	})
}

type placementFlags struct {
	all, headerAll, queryAll, basic, bearer, path, body bool
	headers, queries                                    map[string]struct{}
}

func compilePlacements(normalized []string) (placementFlags, error) {
	f := placementFlags{headers: make(map[string]struct{}), queries: make(map[string]struct{})}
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
		case p == "authorization:bearer":
			f.bearer = true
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

func (f placementFlags) allowsHeader() bool { return f.all || f.headerAll || len(f.headers) > 0 }
func (f placementFlags) allowsHeaderName(name string) bool {
	_, ok := f.headers[strings.ToLower(name)]
	return f.all || f.headerAll || ok
}
func (f placementFlags) allowsQueryName(name string) bool {
	_, ok := f.queries[name]
	return f.all || f.queryAll || ok
}
func (f placementFlags) allowsBasic() bool  { return f.all || f.basic }
func (f placementFlags) allowsBearer() bool { return f.all || f.bearer }
func (f placementFlags) allowsPath() bool   { return f.all || f.path }
func (f placementFlags) allowsBody() bool   { return f.all || f.body }

func validateSecretForPlacements(secret string, f placementFlags) error {
	if (f.allowsHeader() || f.allowsBearer()) && strings.ContainsAny(secret, "\r\n\x00") {
		return errors.New("真实凭据包含回车、换行或 NUL，不能用于请求头位置")
	}
	return nil
}
