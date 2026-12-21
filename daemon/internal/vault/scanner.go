package vault

import (
	"bytes"
	"errors"
	"io"
	"sort"
	"sync"
)

const (
	hashBase         = uint64(0x100000001b3)
	defaultChunkSize = 32 * 1024
)

type scanPattern struct {
	pattern     []byte
	replacement []byte
	credName    string
}

type hashGroup struct {
	length int
	pow    uint64
	byHash map[uint64][]*scanPattern
}

// patternSet indexes patterns by their first byte and length. A rolling hash
// selects candidate patterns and full byte comparison verifies them; at one
// position the longest matching pattern wins.
type patternSet struct {
	maxLen  int
	byFirst [256][]hashGroup
}

func newPatternSet(patterns []*scanPattern) (*patternSet, error) {
	set := &patternSet{}
	seen := make(map[string]struct{}, len(patterns))
	index := make(map[byte]map[int]*hashGroup)
	for _, p := range patterns {
		if p == nil || len(p.pattern) == 0 {
			return nil, errors.New("替换模式不能为空")
		}
		key := string(p.pattern)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		if len(p.pattern) > set.maxLen {
			set.maxLen = len(p.pattern)
		}
		first := p.pattern[0]
		if index[first] == nil {
			index[first] = make(map[int]*hashGroup)
		}
		group := index[first][len(p.pattern)]
		if group == nil {
			group = &hashGroup{
				length: len(p.pattern),
				pow:    hashPow(hashBase, len(p.pattern)),
				byHash: make(map[uint64][]*scanPattern),
			}
			index[first][len(p.pattern)] = group
		}
		h := hashBytes(p.pattern)
		group.byHash[h] = append(group.byHash[h], p)
	}
	for first, groups := range index {
		list := make([]hashGroup, 0, len(groups))
		for _, group := range groups {
			list = append(list, *group)
		}
		sort.SliceStable(list, func(i, j int) bool {
			return list[i].length > list[j].length
		})
		set.byFirst[first] = list
	}
	return set, nil
}

func hashByteValue(b byte) uint64 { return uint64(b) + 1 }

func hashBytes(p []byte) uint64 {
	var h uint64
	for _, b := range p {
		h = h*hashBase + hashByteValue(b)
	}
	return h
}

func hashPow(base uint64, n int) uint64 {
	result := uint64(1)
	for n > 0 {
		if n&1 == 1 {
			result *= base
		}
		base *= base
		n >>= 1
	}
	return result
}

func (set *patternSet) matchAt(buf []byte, pos int, hashes []uint64) *scanPattern {
	if pos >= len(buf) {
		return nil
	}
	for i := range set.byFirst[buf[pos]] {
		group := &set.byFirst[buf[pos]][i]
		if pos+group.length > len(buf) {
			continue
		}
		h := hashes[pos+group.length] - hashes[pos]*group.pow
		for _, p := range group.byHash[h] {
			if bytes.Equal(buf[pos:pos+group.length], p.pattern) {
				return p
			}
		}
	}
	return nil
}

type streamScanner struct {
	dst        io.Writer
	set        *patternSet
	holdMaxLen int
	buf        []byte
	hashes     []uint64
	base       int
	rec        *ReplacedSet
}

func newStreamScanner(dst io.Writer, set *patternSet, rec *ReplacedSet) (*streamScanner, error) {
	if dst == nil {
		return nil, errors.New("流式扫描的输出不能为空")
	}
	return &streamScanner{
		dst:    dst,
		set:    set,
		hashes: []uint64{0},
		rec:    rec,
	}, nil
}

func (s *streamScanner) writeOut(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	n, err := s.dst.Write(p)
	if err == nil && n != len(p) {
		err = io.ErrShortWrite
	}
	return err
}

func (s *streamScanner) appendBytes(p []byte) {
	if len(p) == 0 {
		return
	}
	h := s.hashes[len(s.hashes)-1]
	for _, b := range p {
		h = h*hashBase + hashByteValue(b)
		s.hashes = append(s.hashes, h)
	}
	s.buf = append(s.buf, p...)
}

func (s *streamScanner) process(final bool) error {
	if len(s.buf) == 0 {
		return nil
	}
	pos := s.base
	emitStart := pos
	limit := len(s.buf)
	if !final {
		retainLen := s.set.maxLen
		if s.holdMaxLen > retainLen {
			retainLen = s.holdMaxLen
		}
		if retainLen > 0 {
			limit = len(s.buf) - retainLen + 1
			if limit <= pos {
				s.compact()
				return nil
			}
		}
	}
	for pos < limit {
		p := s.set.matchAt(s.buf, pos, s.hashes)
		if p != nil {
			if err := s.writeOut(s.buf[emitStart:pos]); err != nil {
				return err
			}
			if s.rec != nil && p.credName != "" {
				s.rec.addName(p.credName)
			}
			if err := s.writeOut(p.replacement); err != nil {
				return err
			}
			pos += len(p.pattern)
			emitStart = pos
			continue
		}
		pos++
	}
	if err := s.writeOut(s.buf[emitStart:pos]); err != nil {
		return err
	}
	s.base = pos
	if final {
		s.buf = s.buf[:0]
		s.hashes = s.hashes[:1]
		s.hashes[0] = 0
		s.base = 0
		return nil
	}
	s.compact()
	return nil
}

func (s *streamScanner) compact() {
	if s.base == 0 || s.base*2 < len(s.buf) {
		return
	}
	remaining := len(s.buf) - s.base
	copy(s.buf, s.buf[s.base:])
	s.buf = s.buf[:remaining]
	if cap(s.hashes) < remaining+1 {
		s.hashes = make([]uint64, remaining+1)
	} else {
		s.hashes = s.hashes[:remaining+1]
	}
	s.hashes[0] = 0
	var h uint64
	for i := 0; i < remaining; i++ {
		h = h*hashBase + hashByteValue(s.buf[i])
		s.hashes[i+1] = h
	}
	s.base = 0
}

func (s *streamScanner) Write(p []byte) (int, error) {
	if s.set.maxLen == 0 && s.holdMaxLen == 0 {
		if err := s.writeOut(p); err != nil {
			return 0, err
		}
		return len(p), nil
	}
	s.appendBytes(p)
	if err := s.process(false); err != nil {
		return len(p), err
	}
	return len(p), nil
}

func (s *streamScanner) Flush() error {
	if s.set.maxLen == 0 && s.holdMaxLen == 0 {
		return nil
	}
	return s.process(true)
}

// ReplacePair maps one placeholder token to the encoded replacement bytes for
// one request location. Value is copied when a replacer is constructed.
type ReplacePair struct {
	Dummy string
	Value []byte

	snap *Snapshot
}

// StreamReplacer replaces placeholder tokens in chunks written to it and
// retains at most the longest token length minus one byte between writes. Call
// Flush after the last Write to emit the retained tail.
type StreamReplacer struct {
	*streamScanner
}

// Replaced returns the replacement record passed when the replacer was
// created.
func (r *StreamReplacer) Replaced() *ReplacedSet {
	if r == nil || r.streamScanner == nil {
		return nil
	}
	return r.rec
}

// NewStreamReplacer creates a streaming replacer for pairs, recording replaced
// credentials in replaced. Every Dummy must belong to the snapshot that created
// replaced.
func NewStreamReplacer(dst io.Writer, pairs []ReplacePair, replaced *ReplacedSet) (*StreamReplacer, error) {
	if replaced == nil || replaced.snap == nil {
		return nil, errors.New("替换操作缺少替换记录集合")
	}
	patterns := make([]*scanPattern, 0, len(pairs))
	seen := make(map[string]struct{}, len(pairs))
	for _, pair := range pairs {
		if pair.Dummy == "" {
			return nil, errors.New("替换对缺少占位令牌")
		}
		if pair.snap != nil && pair.snap != replaced.snap {
			return nil, errors.New("替换对来自其他凭据快照")
		}
		cc := replaced.snap.byDummy[pair.Dummy]
		if cc == nil {
			return nil, errors.New("替换对包含未知占位令牌")
		}
		if _, ok := seen[pair.Dummy]; ok {
			return nil, errors.New("替换对包含重复的占位令牌")
		}
		seen[pair.Dummy] = struct{}{}
		patterns = append(patterns, &scanPattern{
			pattern:     []byte(pair.Dummy),
			replacement: append([]byte(nil), pair.Value...),
			credName:    cc.info.Name,
		})
	}
	set, err := newPatternSet(patterns)
	if err != nil {
		return nil, err
	}
	scanner, err := newStreamScanner(dst, set, replaced)
	if err != nil {
		return nil, err
	}
	return &StreamReplacer{streamScanner: scanner}, nil
}

// NewStreamReplacer creates a replacer restricted to the placeholder tokens of
// this matcher's candidate credentials. Pairs containing a token of another
// host or scheme are rejected.
func (m *Matcher) NewStreamReplacer(dst io.Writer, pairs []ReplacePair, replaced *ReplacedSet) (*StreamReplacer, error) {
	if replaced == nil || replaced.snap == nil || replaced.snap != m.snapshot {
		return nil, errors.New("替换记录集合不属于当前凭据快照")
	}
	for _, pair := range pairs {
		if _, ok := m.dummies[pair.Dummy]; !ok {
			return nil, errors.New("替换对不属于该主机的候选凭据")
		}
	}
	return NewStreamReplacer(dst, pairs, replaced)
}

// ReplaceBytes replaces pairs in src using this matcher's candidate tokens and
// returns the resulting bytes.
func (m *Matcher) ReplaceBytes(src []byte, pairs []ReplacePair, replaced *ReplacedSet) ([]byte, error) {
	var buf bytes.Buffer
	r, err := m.NewStreamReplacer(&buf, pairs, replaced)
	if err != nil {
		return nil, err
	}
	if _, err := r.Write(src); err != nil {
		return nil, err
	}
	if err := r.Flush(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ReplaceBytes replaces pairs in src and returns the resulting bytes.
func ReplaceBytes(src []byte, pairs []ReplacePair, replaced *ReplacedSet) ([]byte, error) {
	var buf bytes.Buffer
	r, err := NewStreamReplacer(&buf, pairs, replaced)
	if err != nil {
		return nil, err
	}
	if _, err := r.Write(src); err != nil {
		return nil, err
	}
	if err := r.Flush(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ReplaceStream streams src through a replacer into dst.
func ReplaceStream(dst io.Writer, src io.Reader, pairs []ReplacePair, replaced *ReplacedSet) error {
	r, err := NewStreamReplacer(dst, pairs, replaced)
	if err != nil {
		return err
	}
	buf := make([]byte, defaultChunkSize)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, err := r.Write(buf[:n]); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return r.Flush()
		}
		if readErr != nil {
			return readErr
		}
	}
}

type basicPattern struct {
	sent  string
	dummy string
}

// ReplacedSet records credentials whose placeholders were replaced in one
// request and Authorization Basic payloads actually sent upstream.
type ReplacedSet struct {
	snap    *Snapshot
	mu      sync.Mutex
	names   map[string]struct{}
	basics  []basicPattern
	version uint64
}

// NewReplacedSet returns an empty replacement record for this snapshot.
func (s *Snapshot) NewReplacedSet() *ReplacedSet {
	return &ReplacedSet{snap: s, names: make(map[string]struct{})}
}

// NewReplacedSet returns an empty replacement record for this matcher's snapshot.
func (m *Matcher) NewReplacedSet() *ReplacedSet {
	return m.snapshot.NewReplacedSet()
}

func (r *ReplacedSet) addName(name string) {
	r.mu.Lock()
	if _, exists := r.names[name]; !exists {
		r.names[name] = struct{}{}
		r.version++
	}
	r.mu.Unlock()
}

func (r *ReplacedSet) addBasic(sent, dummy string) {
	if sent == "" || dummy == "" {
		return
	}
	r.mu.Lock()
	r.basics = append(r.basics, basicPattern{sent: sent, dummy: dummy})
	r.version++
	r.mu.Unlock()
}

// RecordPotentialPairs records credential names for pairs that may be replaced
// later during streaming so response cleaning can prepare its buffer and branch.
func (r *ReplacedSet) RecordPotentialPairs(pairs []ReplacePair) error {
	if r == nil || r.snap == nil {
		return errors.New("替换记录集合缺少快照")
	}
	for _, pair := range pairs {
		if pair.Dummy == "" {
			continue
		}
		if pair.snap != nil && pair.snap != r.snap {
			return errors.New("替换对来自其他凭据快照")
		}
		cc := r.snap.byDummy[pair.Dummy]
		if cc == nil {
			return errors.New("替换对包含未知占位令牌")
		}
		r.addName(cc.info.Name)
	}
	return nil
}

// MaxCleanLen returns the longest cleaning pattern byte length across all
// recorded credentials and Basic payloads.
func (r *ReplacedSet) MaxCleanLen() int {
	if r == nil || r.snap == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	maxLen := 0
	for name := range r.names {
		cc := r.snap.byName[name]
		if cc == nil {
			continue
		}
		for _, form := range cc.cleanForms {
			if len(form) > maxLen {
				maxLen = len(form)
			}
		}
	}
	for _, basic := range r.basics {
		if len(basic.sent) > maxLen {
			maxLen = len(basic.sent)
		}
	}
	return maxLen
}

func (r *ReplacedSet) snapshotVersion() uint64 {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	v := r.version
	r.mu.Unlock()
	return v
}

// Empty reports whether no credential or Basic payload was recorded.
func (r *ReplacedSet) Empty() bool {
	if r == nil {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.names) == 0 && len(r.basics) == 0
}

// Names returns the sorted names of credentials actually replaced.
func (r *ReplacedSet) Names() []string {
	if r == nil {
		return []string{}
	}
	r.mu.Lock()
	out := make([]string, 0, len(r.names))
	for name := range r.names {
		out = append(out, name)
	}
	r.mu.Unlock()
	sort.Strings(out)
	return out
}

func (r *ReplacedSet) absorb(other *ReplacedSet) error {
	if other == nil {
		return nil
	}
	if other.snap != r.snap {
		return errors.New("替换记录来自不同的快照")
	}
	other.mu.Lock()
	names := make([]string, 0, len(other.names))
	for name := range other.names {
		names = append(names, name)
	}
	basics := append([]basicPattern(nil), other.basics...)
	other.mu.Unlock()
	r.mu.Lock()
	for _, name := range names {
		r.names[name] = struct{}{}
	}
	r.basics = append(r.basics, basics...)
	if len(names) > 0 || len(basics) > 0 {
		r.version++
	}
	r.mu.Unlock()
	return nil
}

func (r *ReplacedSet) cleanPatterns() ([]*scanPattern, error) {
	patterns, _, err := r.cleanPatternsWithVersion()
	return patterns, err
}

func (r *ReplacedSet) cleanPatternsWithVersion() ([]*scanPattern, uint64, error) {
	if r == nil || r.snap == nil {
		return nil, 0, nil
	}
	r.mu.Lock()
	names := make([]string, 0, len(r.names))
	for name := range r.names {
		names = append(names, name)
	}
	basics := append([]basicPattern(nil), r.basics...)
	version := r.version
	r.mu.Unlock()
	sort.Strings(names)
	var patterns []*scanPattern
	for _, name := range names {
		cc := r.snap.byName[name]
		if cc == nil {
			return nil, 0, errors.New("替换记录包含未知凭据")
		}
		for _, form := range cc.cleanForms {
			if len(form) == 0 {
				continue
			}
			patterns = append(patterns, &scanPattern{
				pattern:     form,
				replacement: []byte(cc.info.Dummy),
			})
		}
	}
	basicSeen := make(map[string]string, len(basics))
	for _, basic := range basics {
		if prev, ok := basicSeen[basic.sent]; ok {
			if prev != basic.dummy {
				return nil, 0, errors.New("Basic 清洗模式存在冲突")
			}
			continue
		}
		basicSeen[basic.sent] = basic.dummy
		patterns = append(patterns, &scanPattern{
			pattern:     []byte(basic.sent),
			replacement: []byte(basic.dummy),
		})
	}
	return patterns, version, nil
}

// Cleaner replaces encoded forms of replaced credentials in a response stream
// back to their placeholder tokens. The buffer size is derived from the longest
// pattern and is at least twice that length (VAULT_DESIGN 6.4). Call Flush
// after the last Write.
type Cleaner struct {
	*streamScanner
	bufferSize    int
	replaced      *ReplacedSet
	syncedVersion uint64
}

// NewCleaner creates a response cleaner for replaced. A nil or empty replaced
// set produces a cleaner that passes bytes through unchanged.
func NewCleaner(dst io.Writer, replaced *ReplacedSet) (*Cleaner, error) {
	return NewCleanerWithPotential(dst, replaced, nil)
}

// NewCleanerWithPotential creates a response cleaner that dynamically syncs new
// entries added to replaced while retaining enough tail bytes for potential.
func NewCleanerWithPotential(dst io.Writer, replaced, potential *ReplacedSet) (*Cleaner, error) {
	if dst == nil {
		return nil, errors.New("响应清洗的输出不能为空")
	}
	patterns, version, err := replaced.cleanPatternsWithVersion()
	if err != nil {
		return nil, err
	}
	set, err := newPatternSet(patterns)
	if err != nil {
		return nil, err
	}
	scanner, err := newStreamScanner(dst, set, nil)
	if err != nil {
		return nil, err
	}
	holdMaxLen := potential.MaxCleanLen()
	if set.maxLen > holdMaxLen {
		holdMaxLen = set.maxLen
	}
	scanner.holdMaxLen = holdMaxLen
	bufferSize := defaultChunkSize
	if doubled := 2 * holdMaxLen; doubled > bufferSize {
		bufferSize = doubled
	}
	return &Cleaner{
		streamScanner: scanner,
		bufferSize:    bufferSize,
		replaced:      replaced,
		syncedVersion: version,
	}, nil
}

func (c *Cleaner) sync() error {
	if c.replaced == nil {
		return nil
	}
	if c.replaced.snapshotVersion() == c.syncedVersion {
		return nil
	}
	patterns, version, err := c.replaced.cleanPatternsWithVersion()
	if err != nil {
		return err
	}
	set, err := newPatternSet(patterns)
	if err != nil {
		return err
	}
	c.set = set
	if set.maxLen > c.holdMaxLen {
		c.holdMaxLen = set.maxLen
	}
	c.syncedVersion = version
	return nil
}

func (c *Cleaner) Write(p []byte) (int, error) {
	if err := c.sync(); err != nil {
		return 0, err
	}
	return c.streamScanner.Write(p)
}

func (c *Cleaner) Flush() error {
	if err := c.sync(); err != nil {
		return err
	}
	return c.streamScanner.Flush()
}

// BufferSize returns a read buffer size that holds at least two copies of the
// longest cleaning pattern.
func (c *Cleaner) BufferSize() int { return c.bufferSize }

// CleanBytes returns src with encoded forms of replaced credentials replaced by
// their placeholder tokens.
func CleanBytes(src []byte, replaced *ReplacedSet) ([]byte, error) {
	var buf bytes.Buffer
	c, err := NewCleaner(&buf, replaced)
	if err != nil {
		return nil, err
	}
	if _, err := c.Write(src); err != nil {
		return nil, err
	}
	if err := c.Flush(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// CleanStream streams src through a response cleaner into dst.
func CleanStream(dst io.Writer, src io.Reader, replaced *ReplacedSet) error {
	c, err := NewCleaner(dst, replaced)
	if err != nil {
		return err
	}
	buf := make([]byte, c.BufferSize())
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, err := c.Write(buf[:n]); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return c.Flush()
		}
		if readErr != nil {
			return readErr
		}
	}
}
