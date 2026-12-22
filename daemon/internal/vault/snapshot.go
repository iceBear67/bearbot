package vault

import (
	"bytes"
	"cmp"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/url"
	"slices"
	"strings"

	lru "github.com/hashicorp/golang-lru/v2"
)

const matcherCacheCapacity = 1024

type compiledCredential struct {
	info       Credential
	flags      placementFlags
	cleanForms [][]byte
}

type Snapshot struct {
	version  int64
	creds    []Credential
	byName   map[string]*compiledCredential
	byDummy  map[string]*compiledCredential
	bySuffix map[string][]*compiledCredential
	wildcard []*compiledCredential
	cache    *lru.Cache[matcherKey, *Matcher]
}

func NewSnapshot(version int64, creds []Credential) (*Snapshot, error) {
	if version < 0 {
		return nil, errors.New("快照版本不能为负")
	}
	compiled := make([]*compiledCredential, 0, len(creds))
	byName := make(map[string]*compiledCredential, len(creds))
	byDummy := make(map[string]*compiledCredential, len(creds))
	for _, raw := range creds {
		if !validNonControl(raw.Name) {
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
		hosts, paths, placements, flags, err := normalizeCredentialFields(raw.Hosts, raw.PathPrefixes, raw.Placements)
		if err != nil {
			return nil, fmt.Errorf("凭据 %q：%w", raw.Name, err)
		}
		if err := validateSecretForPlacements(raw.Secret, flags); err != nil {
			return nil, fmt.Errorf("凭据 %q：%w", raw.Name, err)
		}
		var cleanForms [][]byte
		if raw.CleanResponse {
			cleanForms = credentialCleanForms(raw.Secret)
		}
		cc := &compiledCredential{
			info: Credential{
				Name: raw.Name, Secret: raw.Secret, Dummy: raw.Dummy,
				Hosts: hosts, PathPrefixes: paths, Placements: placements,
				ApplyToHTTP: raw.ApplyToHTTP, CleanResponse: raw.CleanResponse, UpdatedAt: raw.UpdatedAt,
			},
			flags:      flags,
			cleanForms: cleanForms,
		}
		compiled = append(compiled, cc)
		byName[raw.Name], byDummy[raw.Dummy] = cc, cc
	}
	slices.SortFunc(compiled, func(a, b *compiledCredential) int { return cmp.Compare(a.info.Name, b.info.Name) })
	cache, err := lru.New[matcherKey, *Matcher](matcherCacheCapacity)
	if err != nil {
		return nil, err
	}
	snap := &Snapshot{
		version: version, creds: make([]Credential, 0, len(compiled)),
		byName: byName, byDummy: byDummy, bySuffix: make(map[string][]*compiledCredential), cache: cache,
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

func (s *Snapshot) Version() int64 { return s.version }

func (s *Snapshot) Credentials() []Credential {
	out := make([]Credential, len(s.creds))
	for i, cred := range s.creds {
		out[i] = cred.clone()
	}
	return out
}

func (s *Snapshot) Lookup(name string) (Credential, bool) {
	cc, ok := s.byName[name]
	if !ok {
		return Credential{}, false
	}
	return cc.info.clone(), true
}

type Scheme uint8

const (
	SchemeHTTPS Scheme = iota
	SchemeHTTP
)

type matcherKey struct {
	host   string
	scheme Scheme
}

func (s *Snapshot) Matcher(host string, scheme Scheme) (*Matcher, error) {
	if scheme != SchemeHTTPS && scheme != SchemeHTTP {
		return nil, fmt.Errorf("未知的连接协议类型 %d", scheme)
	}
	normalized, err := NormalizeHost(host)
	if err != nil {
		return nil, err
	}
	key := matcherKey{host: normalized, scheme: scheme}
	if m, ok := s.cache.Get(key); ok {
		return m, nil
	}
	m := s.buildMatcher(normalized, scheme)
	s.cache.Add(key, m)
	return m, nil
}

func (s *Snapshot) buildMatcher(host string, scheme Scheme) *Matcher {
	var candidates []*compiledCredential
	seen := make(map[string]struct{})
	add := func(cc *compiledCredential) {
		if scheme == SchemeHTTP && !cc.info.ApplyToHTTP {
			return
		}
		if _, ok := seen[cc.info.Name]; !ok {
			seen[cc.info.Name] = struct{}{}
			candidates = append(candidates, cc)
		}
	}
	for suffix := host; suffix != ""; {
		for _, cc := range s.bySuffix[suffix] {
			add(cc)
		}
		_, suffix, _ = strings.Cut(suffix, ".")
	}
	for _, cc := range s.wildcard {
		add(cc)
	}
	slices.SortFunc(candidates, func(a, b *compiledCredential) int { return cmp.Compare(a.info.Name, b.info.Name) })
	dummies := make(map[string]*compiledCredential, len(candidates))
	for _, cc := range candidates {
		dummies[cc.info.Dummy] = cc
	}
	return &Matcher{snapshot: s, host: host, scheme: scheme, candidates: candidates, dummies: dummies}
}

type Matcher struct {
	snapshot   *Snapshot
	host       string
	scheme     Scheme
	candidates []*compiledCredential
	dummies    map[string]*compiledCredential
}

func (m *Matcher) Host() string        { return m.host }
func (m *Matcher) Scheme() Scheme      { return m.scheme }
func (m *Matcher) HasCandidates() bool { return len(m.candidates) > 0 }
func (m *Matcher) HasCleanCandidates() bool {
	for _, cc := range m.candidates {
		if cc.info.CleanResponse {
			return true
		}
	}
	return false
}

func (m *Matcher) Candidates(requestPath string) []Candidate {
	out := make([]Candidate, 0, len(m.candidates))
	for _, cc := range m.candidates {
		if pathAllowed(cc.info.PathPrefixes, requestPath) {
			out = append(out, Candidate{snap: m.snapshot, cc: cc})
		}
	}
	return out
}

type Candidate struct {
	snap *Snapshot
	cc   *compiledCredential
}

func (c Candidate) Name() string  { return c.cc.info.Name }
func (c Candidate) Dummy() string { return c.cc.info.Dummy }
func (c Candidate) AllowsPath(requestPath string) bool {
	return pathAllowed(c.cc.info.PathPrefixes, requestPath)
}
func (c Candidate) AllowsHeader(name string) bool { return c.cc.flags.allowsHeaderName(name) }
func (c Candidate) AllowsQuery(name string) bool  { return c.cc.flags.allowsQueryName(name) }
func (c Candidate) AllowsBasicAuth() bool         { return c.cc.flags.allowsBasic() }
func (c Candidate) AllowsBearerAuth() bool        { return c.cc.flags.allowsBearer() }
func (c Candidate) AllowsPathPlacement() bool     { return c.cc.flags.allowsPath() }
func (c Candidate) AllowsBody() bool              { return c.cc.flags.allowsBody() }
func (c Candidate) CleanResponse() bool           { return c.cc.info.CleanResponse }
func (c Candidate) HeaderValue() []byte           { return []byte(c.cc.info.Secret) }
func (c Candidate) QueryValue() []byte            { return []byte(url.QueryEscape(c.cc.info.Secret)) }
func (c Candidate) PathValue() []byte             { return []byte(url.PathEscape(c.cc.info.Secret)) }
func (c Candidate) BodyValue(contentType string) ([]byte, bool) {
	return encodeBodyValue(c.cc.info.Secret, contentType)
}
func (c Candidate) Pair(value []byte) ReplacePair {
	return ReplacePair{Dummy: c.Dummy(), Value: append([]byte(nil), value...), snap: c.snap}
}
func (c Candidate) HeaderPair() ReplacePair { return c.Pair(c.HeaderValue()) }
func (c Candidate) QueryPair() ReplacePair  { return c.Pair(c.QueryValue()) }
func (c Candidate) PathPair() ReplacePair   { return c.Pair(c.PathValue()) }
func (c Candidate) BodyPair(contentType string) (ReplacePair, bool) {
	value, ok := c.BodyValue(contentType)
	if !ok {
		return ReplacePair{}, false
	}
	return c.Pair(value), true
}

// ReplaceBasicAuthorization records the replaced credentials and the Base64 payload for response cleaning.
func (m *Matcher) ReplaceBasicAuthorization(authorization, requestPath string, replaced *ReplacedSet) (string, bool, error) {
	if replaced == nil || replaced.snap == nil {
		return "", false, errors.New("替换操作缺少替换记录集合")
	}
	if replaced.snap != m.snapshot {
		return "", false, errors.New("替换记录来自其他凭据快照")
	}
	scheme, rest, ok := strings.Cut(authorization, " ")
	payload := strings.TrimSpace(rest)
	if !ok || !strings.EqualFold(scheme, "Basic") || payload == "" {
		return authorization, false, nil
	}
	decoded, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		if decoded, err = base64.RawStdEncoding.DecodeString(payload); err != nil {
			return authorization, false, nil
		}
	}
	rawUser, rawPass, hasColon := bytes.Cut(decoded, []byte(":"))
	if !hasColon {
		return authorization, false, nil
	}
	var pairs []ReplacePair
	for _, c := range m.Candidates(requestPath) {
		if c.AllowsBasicAuth() {
			pairs = append(pairs, c.HeaderPair())
		}
	}
	if len(pairs) == 0 {
		return authorization, false, nil
	}
	local := m.snapshot.NewReplacedSet()
	user, err := ReplaceBytes(rawUser, pairs, local)
	if err != nil {
		return "", false, err
	}
	password, err := ReplaceBytes(rawPass, pairs, local)
	if err != nil {
		return "", false, err
	}
	if local.Empty() {
		return authorization, false, nil
	}
	full := make([]byte, 0, len(user)+1+len(password))
	encoded := base64.StdEncoding.EncodeToString(append(append(append(full, user...), ':'), password...))
	if names := local.Names(); len(names) == 1 {
		if cc := m.snapshot.byName[names[0]]; cc != nil && cc.info.CleanResponse {
			local.addBasic(encoded, cc.info.Dummy)
		}
	} else if len(names) > 1 {
		hasClean := false
		for _, n := range names {
			if cc := m.snapshot.byName[n]; cc != nil && cc.info.CleanResponse {
				hasClean = true
				break
			}
		}
		if hasClean {
			local.addBasic(encoded, base64.StdEncoding.EncodeToString(decoded))
		}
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
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return 0, false
	}
	switch mediaType = strings.ToLower(mediaType); {
	case mediaType == "application/json" || strings.HasSuffix(mediaType, "+json"):
		return bodyJSON, true
	case mediaType == "application/x-www-form-urlencoded":
		return bodyForm, true
	case mediaType == "application/xml" || mediaType == "application/graphql" ||
		strings.HasPrefix(mediaType, "text/") || strings.HasSuffix(mediaType, "+xml"):
		return bodyRaw, true
	default:
		return 0, false
	}
}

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
		raw, []byte(url.QueryEscape(secret)), []byte(url.PathEscape(secret)), []byte(jsonEscapeString(secret)),
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		candidates = append(candidates, []byte(enc.EncodeToString(raw)))
	}
	seen := make(map[string]struct{}, len(candidates))
	forms := make([][]byte, 0, len(candidates))
	for _, form := range candidates {
		if len(form) == 0 {
			continue
		}
		if _, ok := seen[string(form)]; !ok {
			seen[string(form)] = struct{}{}
			forms = append(forms, form)
		}
	}
	return forms
}

func jsonEscapeString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	b := buf.Bytes()
	return string(b[1 : len(b)-2])
}
