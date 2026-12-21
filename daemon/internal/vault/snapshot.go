package vault

import (
	"bytes"
	"container/list"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net/url"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

const matcherCacheCapacity = 1024

type compiledCredential struct {
	info       Credential
	flags      placementFlags
	cleanForms [][]byte
}

// Snapshot is an immutable compiled view of all credentials at one committed
// version (VAULT_DESIGN 5.2, 6.2). Request goroutines may use one snapshot while
// a newer version replaces the manager pointer.
type Snapshot struct {
	version  int64
	creds    []Credential
	byName   map[string]*compiledCredential
	byDummy  map[string]*compiledCredential
	bySuffix map[string][]*compiledCredential
	wildcard []*compiledCredential
	cache    *matcherCache
}

// NewSnapshot validates and compiles credentials at version. Hosts, path
// prefixes and placements are normalized; placeholder tokens must be valid and
// unique; secrets that cannot be sent in headers are rejected.
func NewSnapshot(version int64, creds []Credential) (*Snapshot, error) {
	if version < 0 {
		return nil, errors.New("快照版本不能为负")
	}
	compiled := make([]*compiledCredential, 0, len(creds))
	byName := make(map[string]*compiledCredential, len(creds))
	byDummy := make(map[string]*compiledCredential, len(creds))
	for _, raw := range creds {
		if !validCredentialName(raw.Name) {
			return nil, fmt.Errorf("凭据名称 %q 不合法", raw.Name)
		}
		if _, ok := byName[raw.Name]; ok {
			return nil, fmt.Errorf("凭据名称 %q 重复", raw.Name)
		}
		if !ValidDummy(raw.Dummy) {
			return nil, fmt.Errorf("凭据 %q 的占位令牌格式不合法", raw.Name)
		}
		if _, ok := byDummy[raw.Dummy]; ok {
			return nil, fmt.Errorf("凭据 %q 的占位令牌与其他凭据重复", raw.Name)
		}
		hosts, err := NormalizeHosts(raw.Hosts)
		if err != nil {
			return nil, fmt.Errorf("凭据 %q 的主机后缀不合法：%w", raw.Name, err)
		}
		paths, err := NormalizePathPrefixes(raw.PathPrefixes)
		if err != nil {
			return nil, fmt.Errorf("凭据 %q 的路径前缀不合法：%w", raw.Name, err)
		}
		placements, err := NormalizePlacements(raw.Placements)
		if err != nil {
			return nil, fmt.Errorf("凭据 %q 的替换位置不合法：%w", raw.Name, err)
		}
		flags, err := compilePlacements(placements)
		if err != nil {
			return nil, fmt.Errorf("凭据 %q 的替换位置不合法：%w", raw.Name, err)
		}
		if err := validateSecretForPlacements(raw.Secret, flags); err != nil {
			return nil, fmt.Errorf("凭据 %q：%w", raw.Name, err)
		}
		info := Credential{
			Name:         raw.Name,
			Secret:       raw.Secret,
			Dummy:        raw.Dummy,
			Hosts:        hosts,
			PathPrefixes: paths,
			Placements:   placements,
			ApplyToHTTP:  raw.ApplyToHTTP,
			UpdatedAt:    raw.UpdatedAt,
		}
		cc := &compiledCredential{
			info:       info,
			flags:      flags,
			cleanForms: credentialCleanForms(raw.Secret),
		}
		compiled = append(compiled, cc)
		byName[raw.Name] = cc
		byDummy[raw.Dummy] = cc
	}
	sort.Slice(compiled, func(i, j int) bool {
		return compiled[i].info.Name < compiled[j].info.Name
	})
	snap := &Snapshot{
		version:  version,
		creds:    make([]Credential, 0, len(compiled)),
		byName:   byName,
		byDummy:  byDummy,
		bySuffix: make(map[string][]*compiledCredential),
		cache:    newMatcherCache(matcherCacheCapacity),
	}
	for _, cc := range compiled {
		snap.creds = append(snap.creds, cc.info.clone())
		if len(cc.info.Hosts) == 0 {
			snap.wildcard = append(snap.wildcard, cc)
			continue
		}
		for _, suffix := range cc.info.Hosts {
			snap.bySuffix[suffix] = append(snap.bySuffix[suffix], cc)
		}
	}
	return snap, nil
}

// Version returns the database snapshot version compiled into s.
func (s *Snapshot) Version() int64 { return s.version }

// Credentials returns copies of all credentials sorted by name, including real
// secrets. It is used to synchronize the vault process and must not be exposed
// to list or get callers.
func (s *Snapshot) Credentials() []Credential {
	out := make([]Credential, 0, len(s.creds))
	for _, cred := range s.creds {
		out = append(out, cred.clone())
	}
	return out
}

// Lookup returns a copy of the named credential, including its secret.
func (s *Snapshot) Lookup(name string) (Credential, bool) {
	cc, ok := s.byName[name]
	if !ok {
		return Credential{}, false
	}
	return cc.info.clone(), true
}

// Scheme distinguishes verified upstream HTTPS from plaintext HTTP
// (VAULT_DESIGN 5.1, 6.1).
type Scheme uint8

const (
	// SchemeHTTPS is a connection whose upstream TLS certificate was verified.
	SchemeHTTPS Scheme = iota
	// SchemeHTTP is a plaintext HTTP connection.
	SchemeHTTP
)

type matcherKey struct {
	host   string
	scheme Scheme
}

type matcherCacheEntry struct {
	key     matcherKey
	matcher *Matcher
}

type matcherCache struct {
	mu       sync.Mutex
	capacity int
	order    *list.List
	entries  map[matcherKey]*list.Element
}

func newMatcherCache(capacity int) *matcherCache {
	return &matcherCache{
		capacity: capacity,
		order:    list.New(),
		entries:  make(map[matcherKey]*list.Element),
	}
}

func (c *matcherCache) get(key matcherKey, build func() *Matcher) *Matcher {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[key]; ok {
		c.order.MoveToFront(el)
		return el.Value.(*matcherCacheEntry).matcher
	}
	m := build()
	el := c.order.PushFront(&matcherCacheEntry{key: key, matcher: m})
	c.entries[key] = el
	for c.order.Len() > c.capacity {
		back := c.order.Back()
		c.order.Remove(back)
		delete(c.entries, back.Value.(*matcherCacheEntry).key)
	}
	return m
}

// Matcher returns the cached candidate matcher for host and scheme. Hosts of
// credentials with an empty host list are candidates for every host; plaintext
// HTTP only includes credentials with ApplyToHTTP set (VAULT_DESIGN 6.1, 6.2).
func (s *Snapshot) Matcher(host string, scheme Scheme) (*Matcher, error) {
	if scheme != SchemeHTTPS && scheme != SchemeHTTP {
		return nil, fmt.Errorf("未知的连接协议类型 %d", scheme)
	}
	normalized, err := NormalizeHost(host)
	if err != nil {
		return nil, err
	}
	key := matcherKey{host: normalized, scheme: scheme}
	return s.cache.get(key, func() *Matcher {
		return s.buildMatcher(normalized, scheme)
	}), nil
}

func (s *Snapshot) buildMatcher(host string, scheme Scheme) *Matcher {
	var candidates []*compiledCredential
	seen := make(map[string]struct{})
	add := func(cc *compiledCredential) {
		if scheme == SchemeHTTP && !cc.info.ApplyToHTTP {
			return
		}
		if _, ok := seen[cc.info.Name]; ok {
			return
		}
		seen[cc.info.Name] = struct{}{}
		candidates = append(candidates, cc)
	}
	labels := strings.Split(host, ".")
	for i := 0; i < len(labels); i++ {
		suffix := strings.Join(labels[i:], ".")
		for _, cc := range s.bySuffix[suffix] {
			add(cc)
		}
	}
	for _, cc := range s.wildcard {
		add(cc)
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].info.Name < candidates[j].info.Name
	})
	dummies := make(map[string]*compiledCredential, len(candidates))
	for _, cc := range candidates {
		dummies[cc.info.Dummy] = cc
	}
	return &Matcher{
		snapshot:   s,
		host:       host,
		scheme:     scheme,
		candidates: candidates,
		dummies:    dummies,
	}
}

// Matcher holds the credentials that matched one host and connection scheme.
// Its placeholder token index is compiled once and cached per snapshot.
type Matcher struct {
	snapshot   *Snapshot
	host       string
	scheme     Scheme
	candidates []*compiledCredential
	dummies    map[string]*compiledCredential
}

// Host returns the normalized request host.
func (m *Matcher) Host() string { return m.host }

// Scheme returns the connection scheme of this matcher.
func (m *Matcher) Scheme() Scheme { return m.scheme }

// HasCandidates reports whether at least one credential matched the host and
// scheme, ignoring path prefixes and placements.
func (m *Matcher) HasCandidates() bool { return len(m.candidates) > 0 }

// Candidates returns the candidates whose path prefixes allow requestPath. The
// returned list is sorted by credential name.
func (m *Matcher) Candidates(requestPath string) []Candidate {
	out := make([]Candidate, 0, len(m.candidates))
	for _, cc := range m.candidates {
		if !pathAllowed(cc.info.PathPrefixes, requestPath) {
			continue
		}
		out = append(out, Candidate{snap: m.snapshot, cc: cc})
	}
	return out
}

// Candidate is one credential allowed for a host and scheme. Placement and
// path prefix checks are evaluated per request location.
type Candidate struct {
	snap *Snapshot
	cc   *compiledCredential
}

// Name returns the administrator chosen credential name.
func (c Candidate) Name() string { return c.cc.info.Name }

// Dummy returns the placeholder token.
func (c Candidate) Dummy() string { return c.cc.info.Dummy }

// AllowsPath reports whether requestPath matches the credential path prefixes.
func (c Candidate) AllowsPath(requestPath string) bool {
	return pathAllowed(c.cc.info.PathPrefixes, requestPath)
}

// AllowsHeader reports whether replacement in the named header is allowed.
func (c Candidate) AllowsHeader(name string) bool {
	return c.cc.flags.allowsHeaderName(name)
}

// AllowsQuery reports whether replacement in the named query parameter is
// allowed. Query parameter names are case sensitive.
func (c Candidate) AllowsQuery(name string) bool {
	return c.cc.flags.allowsQueryName(name)
}

// AllowsBasicAuth reports whether authorization:basic replacement is allowed.
func (c Candidate) AllowsBasicAuth() bool {
	return c.cc.flags.allowsBasic()
}

// AllowsPathPlacement reports whether replacement in the URL path is allowed.
func (c Candidate) AllowsPathPlacement() bool {
	return c.cc.flags.allowsPath()
}

// AllowsBody reports whether replacement in a request body is allowed.
func (c Candidate) AllowsBody() bool {
	return c.cc.flags.allowsBody()
}

// HeaderValue returns the raw secret bytes for a request header value.
func (c Candidate) HeaderValue() []byte {
	return []byte(c.cc.info.Secret)
}

// QueryValue returns the secret encoded with url.QueryEscape for a query
// parameter value.
func (c Candidate) QueryValue() []byte {
	return []byte(url.QueryEscape(c.cc.info.Secret))
}

// PathValue returns the secret encoded with url.PathEscape for a URL path.
func (c Candidate) PathValue() []byte {
	return []byte(url.PathEscape(c.cc.info.Secret))
}

// BodyValue returns the secret encoded for the request body media type. It
// returns false when the media type is not one of the supported text encodings
// and the body must not be scanned (VAULT_DESIGN 6.3).
func (c Candidate) BodyValue(contentType string) ([]byte, bool) {
	return encodeBodyValue(c.cc.info.Secret, contentType)
}

// Pair builds a replacement pair for this candidate with the given encoded
// value.
func (c Candidate) Pair(value []byte) ReplacePair {
	return ReplacePair{
		Dummy: c.Dummy(),
		Value: append([]byte(nil), value...),
		snap:  c.snap,
	}
}

// HeaderPair returns a replacement pair using the raw secret value.
func (c Candidate) HeaderPair() ReplacePair {
	return c.Pair(c.HeaderValue())
}

// QueryPair returns a replacement pair using the URL query encoding.
func (c Candidate) QueryPair() ReplacePair {
	return c.Pair(c.QueryValue())
}

// PathPair returns a replacement pair using the URL path encoding.
func (c Candidate) PathPair() ReplacePair {
	return c.Pair(c.PathValue())
}

// BodyPair returns a replacement pair for the body media type, or false when
// the media type is not supported.
func (c Candidate) BodyPair(contentType string) (ReplacePair, bool) {
	value, ok := c.BodyValue(contentType)
	if !ok {
		return ReplacePair{}, false
	}
	return c.Pair(value), true
}

// ReplaceBasicAuthorization replaces placeholder tokens in the username and
// password of an Authorization Basic value, re-encodes it, records each
// replaced credential and records the full Base64 payload sent upstream for
// response cleaning (VAULT_DESIGN 5.1, 6.4). It returns the original value and
// false when the value is not Basic, cannot be decoded or no candidate allowed
// for requestPath provides authorization:basic.
func (m *Matcher) ReplaceBasicAuthorization(authorization, requestPath string, replaced *ReplacedSet) (string, bool, error) {
	if replaced == nil || replaced.snap == nil {
		return "", false, errors.New("替换操作缺少替换记录集合")
	}
	if replaced.snap != m.snapshot {
		return "", false, errors.New("替换记录来自其他凭据快照")
	}
	space := strings.IndexByte(authorization, ' ')
	if space < 0 {
		return authorization, false, nil
	}
	if !strings.EqualFold(authorization[:space], "Basic") {
		return authorization, false, nil
	}
	payload := strings.TrimSpace(authorization[space+1:])
	if payload == "" {
		return authorization, false, nil
	}
	decoded, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(payload)
		if err != nil {
			return authorization, false, nil
		}
	}
	colon := bytes.IndexByte(decoded, ':')
	if colon < 0 {
		return authorization, false, nil
	}
	candidates := m.Candidates(requestPath)
	pairs := make([]ReplacePair, 0, len(candidates))
	for _, c := range candidates {
		if !c.AllowsBasicAuth() {
			continue
		}
		pairs = append(pairs, c.HeaderPair())
	}
	if len(pairs) == 0 {
		return authorization, false, nil
	}
	local := m.snapshot.NewReplacedSet()
	user, err := ReplaceBytes(decoded[:colon], pairs, local)
	if err != nil {
		return "", false, err
	}
	password, err := ReplaceBytes(decoded[colon+1:], pairs, local)
	if err != nil {
		return "", false, err
	}
	if local.Empty() {
		return authorization, false, nil
	}
	full := make([]byte, 0, len(user)+1+len(password))
	full = append(full, user...)
	full = append(full, ':')
	full = append(full, password...)
	encoded := base64.StdEncoding.EncodeToString(full)
	if names := local.Names(); len(names) == 1 {
		local.addBasic(encoded, m.snapshot.byName[names[0]].info.Dummy)
	} else if len(names) > 1 {
		local.addBasic(encoded, base64.StdEncoding.EncodeToString(decoded))
	}
	if err := replaced.absorb(local); err != nil {
		return "", false, err
	}
	return "Basic " + encoded, true, nil
}

type bodyEncoding uint8

const (
	bodyRaw bodyEncoding = iota + 1
	bodyJSON
	bodyForm
)

func bodyContentEncoding(contentType string) (bodyEncoding, bool) {
	if strings.TrimSpace(contentType) == "" {
		return 0, false
	}
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return 0, false
	}
	mediaType = strings.ToLower(mediaType)
	switch mediaType {
	case "application/json":
		return bodyJSON, true
	case "application/x-www-form-urlencoded":
		return bodyForm, true
	case "application/xml", "application/graphql":
		return bodyRaw, true
	}
	if strings.HasPrefix(mediaType, "text/") {
		return bodyRaw, true
	}
	if strings.HasSuffix(mediaType, "+json") {
		return bodyJSON, true
	}
	if strings.HasSuffix(mediaType, "+xml") {
		return bodyRaw, true
	}
	return 0, false
}

// BodyContentTypeSupported reports whether contentType is a request body media
// type whose values are replaced (VAULT_DESIGN 5.1, 6.3).
func BodyContentTypeSupported(contentType string) bool {
	_, ok := bodyContentEncoding(contentType)
	return ok
}

func encodeBodyValue(secret, contentType string) ([]byte, bool) {
	kind, ok := bodyContentEncoding(contentType)
	if !ok {
		return nil, false
	}
	switch kind {
	case bodyJSON:
		return []byte(jsonEscapeString(secret)), true
	case bodyForm:
		return []byte(url.QueryEscape(secret)), true
	default:
		return []byte(secret), true
	}
}

func credentialCleanForms(secret string) [][]byte {
	if secret == "" {
		return nil
	}
	raw := []byte(secret)
	candidates := [][]byte{
		raw,
		[]byte(url.QueryEscape(secret)),
		[]byte(url.PathEscape(secret)),
		[]byte(jsonEscapeString(secret)),
		[]byte(base64.StdEncoding.EncodeToString(raw)),
		[]byte(base64.RawStdEncoding.EncodeToString(raw)),
		[]byte(base64.URLEncoding.EncodeToString(raw)),
		[]byte(base64.RawURLEncoding.EncodeToString(raw)),
	}
	seen := make(map[string]struct{}, len(candidates))
	forms := make([][]byte, 0, len(candidates))
	for _, form := range candidates {
		if len(form) == 0 {
			continue
		}
		key := string(form)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		forms = append(forms, form)
	}
	return forms
}

func jsonEscapeString(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			switch c {
			case '"':
				b.WriteString(`\"`)
			case '\\':
				b.WriteString(`\\`)
			case '\b':
				b.WriteString(`\b`)
			case '\f':
				b.WriteString(`\f`)
			case '\n':
				b.WriteString(`\n`)
			case '\r':
				b.WriteString(`\r`)
			case '\t':
				b.WriteString(`\t`)
			default:
				if c < 0x20 {
					const hex = "0123456789abcdef"
					b.WriteString(`\u00`)
					b.WriteByte(hex[c>>4])
					b.WriteByte(hex[c&0x0f])
				} else {
					b.WriteByte(c)
				}
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			b.WriteString(`\ufffd`)
			i++
			continue
		}
		b.WriteString(s[i : i+size])
		i += size
	}
	return b.String()
}
