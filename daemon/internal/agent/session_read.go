package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
)

const (
	SessionEventsDefaultLimit    = 40
	SessionEventsMaxLimit        = 2000
	SessionEventsDefaultMaxBytes = 1024 * 1024
	SessionEventsMaxBytes        = 8 * 1024 * 1024
	SessionEventsMaxLineBytes    = 16 * 1024 * 1024
)

type SessionEventsQuery struct {
	SessionID string
	Limit     int
	MaxBytes  int64
	After     *int64
	Before    *int64
}

type SessionEventsPage struct {
	SessionID   string            `json:"sessionId"`
	Events      []json.RawMessage `json:"events"`
	StartOffset int64             `json:"startOffset"`
	NextOffset  int64             `json:"nextOffset"`
	HasMore     bool              `json:"hasMore"`
	Reset       bool              `json:"reset"`
}

func (s *Supervisor) SessionEventsPage(q SessionEventsQuery) (SessionEventsPage, error) {
	return readSessionJSONLPage(s.paths.AgentSessionsDir, s.CurrentSessionID(), q)
}

func readSessionJSONLPage(dir, currentSessionID string, q SessionEventsQuery) (SessionEventsPage, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = SessionEventsDefaultLimit
	}
	limit = min(limit, SessionEventsMaxLimit)
	maxBytes := q.MaxBytes
	if maxBytes <= 0 {
		maxBytes = SessionEventsDefaultMaxBytes
	}
	maxBytes = min(maxBytes, SessionEventsMaxBytes)

	sessionMismatch := q.SessionID != "" && q.SessionID != currentSessionID
	emptyPage := func(off int64, reset bool) SessionEventsPage {
		return SessionEventsPage{
			SessionID:   currentSessionID,
			Events:      []json.RawMessage{},
			StartOffset: off,
			NextOffset:  off,
			HasMore:     off > 0,
			Reset:       reset,
		}
	}
	emptyReset := sessionMismatch ||
		(q.After == nil && q.Before == nil) ||
		(q.After != nil && *q.After != 0) ||
		(q.Before != nil && *q.Before != 0)

	target, err := findSessionJSONL(dir, currentSessionID)
	if err != nil {
		return SessionEventsPage{}, err
	}
	if target == "" {
		return emptyPage(0, emptyReset), nil
	}
	f, err := os.Open(target)
	if errors.Is(err, os.ErrNotExist) {
		return emptyPage(0, emptyReset), nil
	}
	if err != nil {
		return SessionEventsPage{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return SessionEventsPage{}, err
	}
	fileSize := info.Size()

	resetLimit := limit
	if q.After != nil {
		resetLimit = min(resetLimit, SessionEventsDefaultLimit)
	}
	backwardPage := func(endOff int64, lim int, reset bool) (SessionEventsPage, error) {
		events, startOff, nextOff, err := readJSONLBackward(f, endOff, lim, maxBytes)
		if err != nil {
			return SessionEventsPage{}, err
		}
		return SessionEventsPage{
			SessionID:   currentSessionID,
			Events:      events,
			StartOffset: startOff,
			NextOffset:  nextOff,
			HasMore:     startOff > 0,
			Reset:       reset,
		}, nil
	}
	tailReset := func() (SessionEventsPage, error) { return backwardPage(fileSize, resetLimit, true) }

	if sessionMismatch || (q.After == nil && q.Before == nil) {
		return tailReset()
	}

	if q.After != nil {
		after := *q.After
		if after < 0 || after > fileSize {
			return tailReset()
		}
		if after == fileSize {
			return emptyPage(after, false), nil
		}
		if after > 0 {
			var pair [2]byte
			if _, err := f.ReadAt(pair[:], after-1); err != nil {
				return SessionEventsPage{}, err
			}
			if pair[0] != '\n' && pair[1] != '\n' {
				return tailReset()
			}
		}
		events, nextOff, overflow, err := readJSONLForward(f, after, fileSize, limit, maxBytes)
		if err != nil {
			return SessionEventsPage{}, err
		}
		if overflow {
			return tailReset()
		}
		return SessionEventsPage{
			SessionID:   currentSessionID,
			Events:      events,
			StartOffset: after,
			NextOffset:  nextOff,
			HasMore:     after > 0,
			Reset:       false,
		}, nil
	}

	before := *q.Before
	if before < 0 || before > fileSize {
		return tailReset()
	}
	if before == 0 {
		return emptyPage(0, false), nil
	}
	var b [1]byte
	if _, err := f.ReadAt(b[:], before-1); err != nil {
		return SessionEventsPage{}, err
	}
	if b[0] != '\n' {
		return tailReset()
	}
	return backwardPage(before, limit, false)
}

type jsonlSpan struct {
	start int64
	raw   json.RawMessage
}

func readJSONLBackward(f *os.File, endOffset int64, limit int, maxBytes int64) ([]json.RawMessage, int64, int64, error) {
	if endOffset <= 0 {
		return []json.RawMessage{}, 0, 0, nil
	}
	curEnd := endOffset
	nextOffset := endOffset
	atInitialEnd := true

	for curEnd > 0 {
		out, startOff, windowNextOff, windowStart, firstNL, err := readJSONLBackwardWindow(f, curEnd, limit, maxBytes)
		if err != nil {
			return nil, 0, 0, err
		}
		if atInitialEnd {
			nextOffset = windowNextOff
		}
		if len(out) > 0 || windowStart == 0 {
			return out, startOff, nextOffset, nil
		}

		// The maxBytes window before curEnd had no complete valid JSON line (e.g. a single
		// line larger than maxBytes, or blank/invalid lines spanning > maxBytes). Locate the
		// full line cut by windowStart so backward pagination never stops prematurely.
		hasNL := firstNL >= 0
		contentEnd := curEnd
		if hasNL {
			contentEnd = windowStart + int64(firstNL)
		}
		lineStart, err := findLineStartBackward(f, windowStart)
		if err != nil {
			return nil, 0, 0, err
		}
		lineLen := contentEnd - lineStart
		if lineLen > 0 && lineLen <= SessionEventsMaxLineBytes {
			raw := make([]byte, lineLen)
			if _, err := f.ReadAt(raw, lineStart); err != nil {
				return nil, 0, 0, err
			}
			trimmed := bytes.TrimSpace(raw)
			if len(trimmed) > 0 && json.Valid(trimmed) {
				return []json.RawMessage{json.RawMessage(bytes.Clone(trimmed))}, lineStart, nextOffset, nil
			}
			if atInitialEnd && !hasNL && len(trimmed) > 0 {
				nextOffset = lineStart
			}
		} else if atInitialEnd && !hasNL && lineLen > SessionEventsMaxLineBytes {
			nextOffset = lineStart
		}
		curEnd = lineStart
		atInitialEnd = false
	}
	return []json.RawMessage{}, 0, nextOffset, nil
}

func readJSONLBackwardWindow(f *os.File, endOffset int64, limit int, maxBytes int64) ([]json.RawMessage, int64, int64, int64, int, error) {
	windowSize := min(endOffset, maxBytes)
	windowStart := endOffset - windowSize
	buf := make([]byte, windowSize)
	if _, err := f.ReadAt(buf, windowStart); err != nil {
		return nil, 0, 0, 0, -1, err
	}

	left := 0
	firstNL := -1
	if windowStart > 0 {
		firstNL = bytes.IndexByte(buf, '\n')
		if firstNL < 0 {
			return []json.RawMessage{}, 0, endOffset, windowStart, -1, nil
		}
		left = firstNL + 1
	}

	rev := make([]jsonlSpan, 0, min(limit, 32))
	nextOffset := endOffset

	lastNL := bytes.LastIndexByte(buf[left:], '\n')
	trailingStart := left
	if lastNL >= 0 {
		trailingStart = left + lastNL + 1
	}
	if trailing := bytes.TrimSpace(buf[trailingStart:]); len(trailing) > 0 {
		if json.Valid(trailing) {
			rev = append(rev, jsonlSpan{start: windowStart + int64(trailingStart), raw: json.RawMessage(bytes.Clone(trailing))})
		} else {
			nextOffset = windowStart + int64(trailingStart)
		}
	}

	if lastNL >= 0 {
		for cur := left + lastNL; cur > left && len(rev) < limit; {
			prev := bytes.LastIndexByte(buf[left:cur], '\n')
			lineStart := left
			if prev >= 0 {
				lineStart = left + prev + 1
			}
			if trimmed := bytes.TrimSpace(buf[lineStart:cur]); len(trimmed) > 0 && json.Valid(trimmed) {
				rev = append(rev, jsonlSpan{start: windowStart + int64(lineStart), raw: json.RawMessage(bytes.Clone(trimmed))})
			}
			if prev < 0 {
				break
			}
			cur = left + prev
		}
	}

	out := make([]json.RawMessage, len(rev))
	for i := range rev {
		out[len(rev)-1-i] = rev[i].raw
	}
	var startOffset int64
	if len(rev) > 0 && (len(rev) == limit || windowStart > 0) {
		startOffset = rev[len(rev)-1].start
	}
	return out, startOffset, nextOffset, windowStart, firstNL, nil
}

func findLineStartBackward(f *os.File, pos int64) (int64, error) {
	const chunkSize int64 = 64 * 1024
	buf := make([]byte, chunkSize)
	for pos > 0 {
		n := min(pos, chunkSize)
		start := pos - n
		if _, err := f.ReadAt(buf[:n], start); err != nil {
			return 0, err
		}
		if idx := bytes.LastIndexByte(buf[:n], '\n'); idx >= 0 {
			return start + int64(idx) + 1, nil
		}
		pos = start
	}
	return 0, nil
}

func readJSONLForward(f *os.File, after, fileSize int64, limit int, maxBytes int64) ([]json.RawMessage, int64, bool, error) {
	delta := fileSize - after
	if delta > maxBytes {
		return nil, 0, true, nil
	}
	buf := make([]byte, delta)
	if _, err := f.ReadAt(buf, after); err != nil {
		return nil, 0, false, err
	}
	curOffset := after
	events := make([]json.RawMessage, 0)
	for pos := 0; pos < len(buf); {
		nl := bytes.IndexByte(buf[pos:], '\n')
		hasNL := nl >= 0
		end := len(buf)
		if hasNL {
			end = pos + nl + 1
		}
		rawLine := buf[pos:end]
		pos = end
		trimmed := bytes.TrimSpace(rawLine)
		if len(trimmed) == 0 {
			if hasNL {
				curOffset += int64(len(rawLine))
			}
			continue
		}
		if json.Valid(trimmed) {
			if len(events) >= limit {
				return nil, 0, true, nil
			}
			events = append(events, json.RawMessage(bytes.Clone(trimmed)))
			curOffset += int64(len(rawLine))
			continue
		}
		if !hasNL {
			break
		}
		curOffset += int64(len(rawLine))
	}
	return events, curOffset, false, nil
}
