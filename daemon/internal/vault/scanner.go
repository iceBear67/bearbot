package vault

import (
	"bytes"
	"errors"
	"io"
	"maps"
	"slices"
	"sync"
)

const defaultChunkSize = 32 * 1024

type scanPattern struct {
	pattern, replacement []byte
	credName             string
}

type patternSet struct {
	maxLen   int
	patterns []*scanPattern
}

func newPatternSet(patterns []*scanPattern) (*patternSet, error) {
	set := &patternSet{patterns: make([]*scanPattern, 0, len(patterns))}
	seen := make(map[string]struct{}, len(patterns))
	for _, p := range patterns {
		if p == nil || len(p.pattern) == 0 {
			return nil, errors.New("替换模式不能为空")
		}
		if _, ok := seen[string(p.pattern)]; !ok {
			seen[string(p.pattern)] = struct{}{}
			set.maxLen = max(set.maxLen, len(p.pattern))
			set.patterns = append(set.patterns, p)
		}
	}
	return set, nil
}

type flushWriter interface {
	io.Writer
	Flush() error
}

type streamScanner struct {
	dst        io.Writer
	set        *patternSet
	holdMaxLen int
	buf        []byte
	base       int
	rec        *ReplacedSet
}

func (s *streamScanner) writeOut(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	if n, err := s.dst.Write(p); err != nil {
		return err
	} else if n != len(p) {
		return io.ErrShortWrite
	}
	return nil
}

func (s *streamScanner) process(final bool) error {
	if len(s.buf) == 0 {
		return nil
	}
	pos, limit := s.base, len(s.buf)
	if !final {
		if retain := max(s.set.maxLen, s.holdMaxLen); retain > 0 {
			if limit = len(s.buf) - retain + 1; limit <= pos {
				s.compact()
				return nil
			}
		}
	}
	if n := len(s.set.patterns); n > 0 {
		// next[i]: 0 = unsearched, -1 = absent, >0 = match index + 1.
		next := make([]int, n)
		for pos < limit {
			bestPos := limit
			var best *scanPattern
			for i, p := range s.set.patterns {
				if next[i] == -1 {
					continue
				}
				if next[i] <= pos {
					end := min(len(s.buf), limit-1+len(p.pattern))
					idx := -1
					if end-pos >= len(p.pattern) {
						idx = bytes.Index(s.buf[pos:end], p.pattern)
					}
					if idx < 0 {
						next[i] = -1
						continue
					}
					next[i] = pos + idx + 1
				}
				m := next[i] - 1
				if m < bestPos || (m == bestPos && len(p.pattern) > len(best.pattern)) {
					bestPos, best = m, p
				}
			}
			if best == nil {
				break
			}
			if err := s.writeOut(s.buf[pos:bestPos]); err != nil {
				return err
			}
			if s.rec != nil && best.credName != "" {
				s.rec.addName(best.credName)
			}
			if err := s.writeOut(best.replacement); err != nil {
				return err
			}
			pos = bestPos + len(best.pattern)
		}
	}
	if pos < limit {
		if err := s.writeOut(s.buf[pos:limit]); err != nil {
			return err
		}
		pos = limit
	}
	if final {
		s.buf, s.base = s.buf[:0], 0
		return nil
	}
	s.base = pos
	s.compact()
	return nil
}

func (s *streamScanner) compact() {
	if s.base > 0 && s.base*2 >= len(s.buf) {
		s.buf, s.base = s.buf[:copy(s.buf, s.buf[s.base:])], 0
	}
}

func (s *streamScanner) Write(p []byte) (int, error) {
	if s.set.maxLen == 0 && s.holdMaxLen == 0 {
		if err := s.writeOut(p); err != nil {
			return 0, err
		}
		return len(p), nil
	}
	s.buf = append(s.buf, p...)
	return len(p), s.process(false)
}

func (s *streamScanner) Flush() error {
	if s.set.maxLen == 0 && s.holdMaxLen == 0 {
		return nil
	}
	return s.process(true)
}

func runBuffer(src []byte, makeWriter func(io.Writer) (flushWriter, error)) ([]byte, error) {
	var buf bytes.Buffer
	w, err := makeWriter(&buf)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(src); err != nil {
		return nil, err
	}
	if err := w.Flush(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func runStream(w flushWriter, src io.Reader, bufSize int) error {
	if _, err := io.CopyBuffer(w, src, make([]byte, bufSize)); err != nil {
		return err
	}
	return w.Flush()
}

type ReplacePair struct {
	Dummy string
	Value []byte
	snap  *Snapshot
}

// StreamReplacer retains at most the longest token length minus one byte between writes.
type StreamReplacer struct{ *streamScanner }

func (r *StreamReplacer) Replaced() *ReplacedSet {
	if r == nil || r.streamScanner == nil {
		return nil
	}
	return r.rec
}

func resolvePair(snap *Snapshot, pair ReplacePair) (*compiledCredential, error) {
	if pair.snap != nil && pair.snap != snap {
		return nil, errors.New("替换对来自其他凭据快照")
	}
	if cc := snap.byDummy[pair.Dummy]; cc != nil {
		return cc, nil
	}
	return nil, errors.New("替换对包含未知占位令牌")
}

func NewStreamReplacer(dst io.Writer, pairs []ReplacePair, replaced *ReplacedSet) (*StreamReplacer, error) {
	if replaced == nil || replaced.snap == nil {
		return nil, errors.New("替换操作缺少替换记录集合")
	}
	if dst == nil {
		return nil, errors.New("流式扫描的输出不能为空")
	}
	patterns := make([]*scanPattern, 0, len(pairs))
	seen := make(map[string]struct{}, len(pairs))
	for _, pair := range pairs {
		if pair.Dummy == "" {
			return nil, errors.New("替换对缺少占位令牌")
		}
		cc, err := resolvePair(replaced.snap, pair)
		if err != nil {
			return nil, err
		}
		if _, ok := seen[pair.Dummy]; ok {
			return nil, errors.New("替换对包含重复的占位令牌")
		}
		seen[pair.Dummy] = struct{}{}
		patterns = append(patterns, &scanPattern{
			pattern: []byte(pair.Dummy), replacement: append([]byte(nil), pair.Value...), credName: cc.info.Name,
		})
	}
	set, err := newPatternSet(patterns)
	if err != nil {
		return nil, err
	}
	return &StreamReplacer{streamScanner: &streamScanner{dst: dst, set: set, rec: replaced}}, nil
}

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

func (m *Matcher) ReplaceBytes(src []byte, pairs []ReplacePair, replaced *ReplacedSet) ([]byte, error) {
	return runBuffer(src, func(dst io.Writer) (flushWriter, error) { return m.NewStreamReplacer(dst, pairs, replaced) })
}

func ReplaceBytes(src []byte, pairs []ReplacePair, replaced *ReplacedSet) ([]byte, error) {
	return runBuffer(src, func(dst io.Writer) (flushWriter, error) { return NewStreamReplacer(dst, pairs, replaced) })
}

func ReplaceStream(dst io.Writer, src io.Reader, pairs []ReplacePair, replaced *ReplacedSet) error {
	r, err := NewStreamReplacer(dst, pairs, replaced)
	if err != nil {
		return err
	}
	return runStream(r, src, defaultChunkSize)
}

type basicPattern struct{ sent, dummy string }

type ReplacedSet struct {
	snap    *Snapshot
	mu      sync.Mutex
	names   map[string]struct{}
	basics  []basicPattern
	version uint64
}

func (s *Snapshot) NewReplacedSet() *ReplacedSet {
	return &ReplacedSet{snap: s, names: make(map[string]struct{})}
}
func (m *Matcher) NewReplacedSet() *ReplacedSet { return m.snapshot.NewReplacedSet() }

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

func (r *ReplacedSet) RecordPotentialPairs(pairs []ReplacePair) error {
	if r == nil || r.snap == nil {
		return errors.New("替换记录集合缺少快照")
	}
	for _, pair := range pairs {
		if pair.Dummy == "" {
			continue
		}
		cc, err := resolvePair(r.snap, pair)
		if err != nil {
			return err
		}
		if !cc.info.CleanResponse {
			continue
		}
		r.addName(cc.info.Name)
	}
	return nil
}

func (r *ReplacedSet) HasCleanable() bool {
	if r == nil || r.snap == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.basics) > 0 {
		return true
	}
	for name := range r.names {
		if cc := r.snap.byName[name]; cc != nil && cc.info.CleanResponse {
			return true
		}
	}
	return false
}

func (r *ReplacedSet) MaxCleanLen() int {
	if r == nil || r.snap == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	maxLen := 0
	for name := range r.names {
		if cc := r.snap.byName[name]; cc != nil {
			for _, form := range cc.cleanForms {
				maxLen = max(maxLen, len(form))
			}
		}
	}
	for _, basic := range r.basics {
		maxLen = max(maxLen, len(basic.sent))
	}
	return maxLen
}

func (r *ReplacedSet) snapshotVersion() uint64 {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.version
}

func (r *ReplacedSet) Empty() bool {
	if r == nil {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.names) == 0 && len(r.basics) == 0
}

func (r *ReplacedSet) Names() []string {
	if r == nil {
		return []string{}
	}
	r.mu.Lock()
	out := slices.Sorted(maps.Keys(r.names))
	r.mu.Unlock()
	if out == nil {
		return []string{}
	}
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
	names := slices.Collect(maps.Keys(other.names))
	basics := append([]basicPattern(nil), other.basics...)
	other.mu.Unlock()
	if len(names) == 0 && len(basics) == 0 {
		return nil
	}
	r.mu.Lock()
	for _, name := range names {
		r.names[name] = struct{}{}
	}
	r.basics = append(r.basics, basics...)
	r.version++
	r.mu.Unlock()
	return nil
}

func (r *ReplacedSet) buildCleanPatternSet() (*patternSet, uint64, error) {
	if r == nil || r.snap == nil {
		set, err := newPatternSet(nil)
		return set, 0, err
	}
	r.mu.Lock()
	names, basics, version := slices.Sorted(maps.Keys(r.names)), append([]basicPattern(nil), r.basics...), r.version
	r.mu.Unlock()

	var patterns []*scanPattern
	for _, name := range names {
		cc := r.snap.byName[name]
		if cc == nil {
			return nil, 0, errors.New("替换记录包含未知凭据")
		}
		dummy := []byte(cc.info.Dummy)
		for _, form := range cc.cleanForms {
			if len(form) > 0 {
				patterns = append(patterns, &scanPattern{pattern: form, replacement: dummy})
			}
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
		patterns = append(patterns, &scanPattern{pattern: []byte(basic.sent), replacement: []byte(basic.dummy)})
	}
	set, err := newPatternSet(patterns)
	return set, version, err
}

type Cleaner struct {
	*streamScanner
	bufferSize    int
	replaced      *ReplacedSet
	syncedVersion uint64
}

func NewCleaner(dst io.Writer, replaced *ReplacedSet) (*Cleaner, error) {
	return NewCleanerWithPotential(dst, replaced, nil)
}

func NewCleanerWithPotential(dst io.Writer, replaced, potential *ReplacedSet) (*Cleaner, error) {
	if dst == nil {
		return nil, errors.New("响应清洗的输出不能为空")
	}
	set, version, err := replaced.buildCleanPatternSet()
	if err != nil {
		return nil, err
	}
	holdMaxLen := max(potential.MaxCleanLen(), set.maxLen)
	return &Cleaner{
		streamScanner: &streamScanner{dst: dst, set: set, holdMaxLen: holdMaxLen},
		bufferSize:    max(defaultChunkSize, 2*holdMaxLen),
		replaced:      replaced,
		syncedVersion: version,
	}, nil
}

func (c *Cleaner) sync() error {
	if c.replaced == nil || c.replaced.snapshotVersion() == c.syncedVersion {
		return nil
	}
	set, version, err := c.replaced.buildCleanPatternSet()
	if err != nil {
		return err
	}
	c.set, c.holdMaxLen, c.syncedVersion = set, max(c.holdMaxLen, set.maxLen), version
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

func (c *Cleaner) BufferSize() int { return c.bufferSize }

func CleanBytes(src []byte, replaced *ReplacedSet) ([]byte, error) {
	return runBuffer(src, func(dst io.Writer) (flushWriter, error) { return NewCleaner(dst, replaced) })
}

func CleanStream(dst io.Writer, src io.Reader, replaced *ReplacedSet) error {
	c, err := NewCleaner(dst, replaced)
	if err != nil {
		return err
	}
	return runStream(c, src, c.BufferSize())
}
