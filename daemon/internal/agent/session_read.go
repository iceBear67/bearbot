package agent

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
)

const (
	SessionEventsDefaultLimit = 60
	SessionEventsMaxLimit     = 2000
	sessionReadChunkSize      = 64 * 1024
)

type SessionEventsQuery struct {
	SessionID string
	Limit     int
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

	tailReset := func() (SessionEventsPage, error) {
		events, startOff, nextOff, err := readJSONLBackward(f, fileSize, limit)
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
		events, nextOff, overflow, err := readJSONLForward(f, after, fileSize, limit)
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
	events, startOff, nextOff, err := readJSONLBackward(f, before, limit)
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

func joinCarryParts(prefix []byte, carryParts [][]byte) []byte {
	total := len(prefix)
	for _, p := range carryParts {
		total += len(p)
	}
	buf := make([]byte, 0, total)
	buf = append(buf, prefix...)
	for i := len(carryParts) - 1; i >= 0; i-- {
		buf = append(buf, carryParts[i]...)
	}
	return buf
}

func readJSONLBackward(f *os.File, endOffset int64, limit int) ([]json.RawMessage, int64, int64, error) {
	if endOffset <= 0 {
		return []json.RawMessage{}, 0, 0, nil
	}
	rev := make([]jsonlSpan, 0, min(limit, 64))
	nextOffset := endOffset
	checkedTrailing := false

	processLine := func(raw []byte, lineStart int64) {
		trimmed := bytes.TrimSpace(raw)
		if !checkedTrailing {
			checkedTrailing = true
			if len(trimmed) > 0 && !json.Valid(trimmed) {
				nextOffset = lineStart
				return
			}
		}
		if len(trimmed) == 0 {
			return
		}
		if json.Valid(trimmed) {
			rev = append(rev, jsonlSpan{
				start: lineStart,
				raw:   json.RawMessage(bytes.Clone(trimmed)),
			})
		}
	}

	pos := endOffset
	var carryParts [][]byte

	for pos > 0 && len(rev) < limit {
		step := min(pos, int64(sessionReadChunkSize))
		pos -= step
		chunk := make([]byte, step)
		if _, err := f.ReadAt(chunk, pos); err != nil {
			return nil, 0, 0, err
		}
		hi := len(chunk)
		for len(rev) < limit {
			nl := bytes.LastIndexByte(chunk[:hi], '\n')
			if nl < 0 {
				if hi > 0 {
					carryParts = append(carryParts, chunk[:hi])
				}
				break
			}
			lineStart := pos + int64(nl) + 1
			var lineBytes []byte
			if len(carryParts) == 0 {
				lineBytes = chunk[nl+1 : hi]
			} else {
				lineBytes = joinCarryParts(chunk[nl+1:hi], carryParts)
				carryParts = nil
			}
			processLine(lineBytes, lineStart)
			hi = nl
		}
	}

	if pos == 0 && len(rev) < limit && (len(carryParts) > 0 || !checkedTrailing) {
		processLine(joinCarryParts(nil, carryParts), 0)
	}

	out := make([]json.RawMessage, len(rev))
	for i := range rev {
		out[len(rev)-1-i] = rev[i].raw
	}
	var startOffset int64
	if len(rev) == limit {
		startOffset = rev[len(rev)-1].start
	}
	return out, startOffset, nextOffset, nil
}

func readJSONLForward(f *os.File, after, fileSize int64, limit int) ([]json.RawMessage, int64, bool, error) {
	sr := io.NewSectionReader(f, after, fileSize-after)
	br := bufio.NewReaderSize(sr, sessionReadChunkSize)
	curOffset := after
	events := make([]json.RawMessage, 0)
	for {
		rawLine, readErr := br.ReadBytes('\n')
		if len(rawLine) > 0 {
			hasNL := rawLine[len(rawLine)-1] == '\n'
			trimmed := bytes.TrimSpace(rawLine)
			if len(trimmed) == 0 {
				if hasNL {
					curOffset += int64(len(rawLine))
				}
			} else if json.Valid(trimmed) {
				if len(events) >= limit {
					return nil, 0, true, nil
				}
				events = append(events, json.RawMessage(bytes.Clone(trimmed)))
				curOffset += int64(len(rawLine))
			} else {
				if !hasNL {
					break
				}
				curOffset += int64(len(rawLine))
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return nil, 0, false, readErr
		}
	}
	return events, curOffset, false, nil
}
