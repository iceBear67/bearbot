package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
)

const (
	SessionEventsDefaultLimit    = 20
	SessionEventsMaxLimit        = 2000
	SessionEventsDefaultMaxBytes = 64 * 1024
	SessionEventsMaxBytes        = 1024 * 1024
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
	if limit > SessionEventsMaxLimit {
		limit = SessionEventsMaxLimit
	}
	maxBytes := q.MaxBytes
	if maxBytes <= 0 {
		maxBytes = SessionEventsDefaultMaxBytes
	}
	if maxBytes > SessionEventsMaxBytes {
		maxBytes = SessionEventsMaxBytes
	}

	target, err := findSessionJSONL(dir, currentSessionID)
	if err != nil {
		return SessionEventsPage{}, err
	}
	sessionMismatch := q.SessionID != "" && q.SessionID != currentSessionID
	emptyReset := func() bool {
		return sessionMismatch ||
			(q.After == nil && q.Before == nil) ||
			(q.After != nil && *q.After != 0) ||
			(q.Before != nil && *q.Before != 0)
	}
	if target == "" {
		return SessionEventsPage{
			SessionID: currentSessionID,
			Events:    []json.RawMessage{},
			Reset:     emptyReset(),
		}, nil
	}

	f, err := os.Open(target)
	if errors.Is(err, os.ErrNotExist) {
		return SessionEventsPage{
			SessionID: currentSessionID,
			Events:    []json.RawMessage{},
			Reset:     emptyReset(),
		}, nil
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
	if q.After != nil && resetLimit > SessionEventsDefaultLimit {
		resetLimit = SessionEventsDefaultLimit
	}
	tailReset := func() (SessionEventsPage, error) {
		events, startOff, nextOff, err := readJSONLBackward(f, fileSize, resetLimit, maxBytes)
		if err != nil {
			return SessionEventsPage{}, err
		}
		return SessionEventsPage{
			SessionID:   currentSessionID,
			Events:      events,
			StartOffset: startOff,
			NextOffset:  nextOff,
			HasMore:     startOff > 0,
			Reset:       true,
		}, nil
	}

	if sessionMismatch || (q.After == nil && q.Before == nil) {
		return tailReset()
	}

	if q.After != nil {
		after := *q.After
		if after < 0 || after > fileSize {
			return tailReset()
		}
		if after == fileSize {
			return SessionEventsPage{
				SessionID:   currentSessionID,
				Events:      []json.RawMessage{},
				StartOffset: after,
				NextOffset:  after,
				HasMore:     after > 0,
				Reset:       false,
			}, nil
		}
		if after > 0 {
			ok, err := isNewlineAtAfterCursor(f, after)
			if err != nil {
				return SessionEventsPage{}, err
			}
			if !ok {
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
		return SessionEventsPage{
			SessionID:   currentSessionID,
			Events:      []json.RawMessage{},
			StartOffset: 0,
			NextOffset:  0,
			HasMore:     false,
			Reset:       false,
		}, nil
	}
	ok, err := isNewlineBeforeCursor(f, before)
	if err != nil {
		return SessionEventsPage{}, err
	}
	if !ok {
		return tailReset()
	}
	events, startOff, nextOff, err := readJSONLBackward(f, before, limit, maxBytes)
	if err != nil {
		return SessionEventsPage{}, err
	}
	return SessionEventsPage{
		SessionID:   currentSessionID,
		Events:      events,
		StartOffset: startOff,
		NextOffset:  nextOff,
		HasMore:     startOff > 0,
		Reset:       false,
	}, nil
}

func isNewlineAtAfterCursor(f *os.File, after int64) (bool, error) {
	var pair [2]byte
	if _, err := f.ReadAt(pair[:], after-1); err != nil {
		return false, err
	}
	return pair[0] == '\n' || pair[1] == '\n', nil
}

func isNewlineBeforeCursor(f *os.File, before int64) (bool, error) {
	var b [1]byte
	if _, err := f.ReadAt(b[:], before-1); err != nil {
		return false, err
	}
	return b[0] == '\n', nil
}

type jsonlSpan struct {
	start int64
	raw   json.RawMessage
}

func readJSONLBackward(f *os.File, endOffset int64, limit int, maxBytes int64) ([]json.RawMessage, int64, int64, error) {
	if endOffset <= 0 {
		return []json.RawMessage{}, 0, 0, nil
	}
	windowSize := min(endOffset, maxBytes)
	windowStart := endOffset - windowSize
	buf := make([]byte, windowSize)
	if _, err := f.ReadAt(buf, windowStart); err != nil {
		return nil, 0, 0, err
	}

	left := 0
	if windowStart > 0 {
		firstNL := bytes.IndexByte(buf, '\n')
		if firstNL < 0 {
			return []json.RawMessage{}, 0, endOffset, nil
		}
		left = firstNL + 1
	}

	rev := make([]jsonlSpan, 0, min(limit, 32))
	nextOffset := endOffset

	lastNL := bytes.LastIndexByte(buf[left:], '\n')
	if lastNL < 0 {
		trimmed := bytes.TrimSpace(buf[left:])
		if len(trimmed) > 0 {
			if json.Valid(trimmed) {
				rev = append(rev, jsonlSpan{
					start: windowStart + int64(left),
					raw:   json.RawMessage(bytes.Clone(trimmed)),
				})
			} else {
				nextOffset = windowStart + int64(left)
			}
		}
	} else {
		trailingStart := left + lastNL + 1
		trailing := bytes.TrimSpace(buf[trailingStart:])
		if len(trailing) > 0 {
			if json.Valid(trailing) {
				rev = append(rev, jsonlSpan{
					start: windowStart + int64(trailingStart),
					raw:   json.RawMessage(bytes.Clone(trailing)),
				})
			} else {
				nextOffset = windowStart + int64(trailingStart)
			}
		}

		cur := left + lastNL
		for cur > left && len(rev) < limit {
			prev := bytes.LastIndexByte(buf[left:cur], '\n')
			lineRelStart := left
			if prev >= 0 {
				lineRelStart = left + prev + 1
			}
			trimmed := bytes.TrimSpace(buf[lineRelStart:cur])
			if len(trimmed) > 0 && json.Valid(trimmed) {
				rev = append(rev, jsonlSpan{
					start: windowStart + int64(lineRelStart),
					raw:   json.RawMessage(bytes.Clone(trimmed)),
				})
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
	return out, startOffset, nextOffset, nil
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
	pos := 0
	for pos < len(buf) {
		nl := bytes.IndexByte(buf[pos:], '\n')
		var rawLine []byte
		hasNL := false
		if nl >= 0 {
			rawLine = buf[pos : pos+nl+1]
			hasNL = true
			pos += nl + 1
		} else {
			rawLine = buf[pos:]
			pos = len(buf)
		}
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
