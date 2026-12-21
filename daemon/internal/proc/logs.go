package proc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"sync"

	"gopkg.in/natefinch/lumberjack.v2"
)

const (
	LogMaxSizeMB     = 50
	LogMaxBackups    = 5
	MaxRingLineBytes = 16 * 1024
)

type Ring struct {
	mu      sync.Mutex
	lines   []string
	next    int
	full    bool
	partial []byte
}

func NewRing(n int) *Ring {
	if n <= 0 {
		panic("proc.NewRing: n must be positive")
	}
	return &Ring{lines: make([]string, n)}
}

func (r *Ring) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	add := func(b []byte) {
		if room := MaxRingLineBytes - len(r.partial); room > 0 {
			if len(b) > room {
				r.partial = append(append(r.partial, b[:room]...), "…"...)
			} else {
				r.partial = append(r.partial, b...)
			}
		}
	}
	for rest := p; len(rest) > 0; {
		i := bytes.IndexByte(rest, '\n')
		if i < 0 {
			add(rest)
			break
		}
		add(rest[:i])
		r.lines[r.next] = string(r.partial)
		r.next = (r.next + 1) % len(r.lines)
		r.full = r.full || r.next == 0
		r.partial, rest = r.partial[:0], rest[i+1:]
	}
	return len(p), nil
}

func (r *Ring) Lines(n int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var all []string
	if r.full {
		all = append(all, r.lines[r.next:]...)
	}
	all = append(all, r.lines[:r.next]...)
	if len(r.partial) > 0 {
		all = append(all, string(r.partial))
	}
	if n > 0 && len(all) > n {
		return all[len(all)-n:]
	}
	return all
}

type LogWriter struct {
	mu     sync.Mutex
	file   *lumberjack.Logger
	ring   *Ring
	subs   map[*Subscription]struct{}
	carry  []byte
	closed bool
}

func NewLogWriter(path string, ringLines int) *LogWriter {
	return &LogWriter{
		file: &lumberjack.Logger{Filename: path, MaxSize: LogMaxSizeMB, MaxBackups: LogMaxBackups},
		ring: NewRing(ringLines),
		subs: make(map[*Subscription]struct{}),
	}
}

func (w *LogWriter) Path() string        { return w.file.Filename }
func (w *LogWriter) Tail(n int) []string { return w.ring.Lines(n) }

func (w *LogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return 0, os.ErrClosed
	}
	w.ring.Write(p)
	if len(w.subs) == 0 {
		w.carry = w.carry[:0]
	} else if data := append(w.carry, p...); len(data) > 0 {
		if last := bytes.LastIndexByte(data, '\n'); last < 0 {
			w.carry = data
		} else {
			lines := strings.Split(string(data[:last]), "\n")
			w.carry = append([]byte{}, data[last+1:]...)
			for s := range w.subs {
				s.mu.Lock()
				s.queue = append(s.queue, lines...)
				s.mu.Unlock()
				s.wake()
			}
		}
	}
	return w.file.Write(p)
}

func (w *LogWriter) WriteRecord(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = w.Write(append(data, '\n'))
	return err
}

func (w *LogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	for s := range w.subs {
		s.end()
	}
	w.subs = nil
	return w.file.Close()
}

var ErrSubscriptionClosed = errors.New("log subscription closed")

type Subscription struct {
	w      *LogWriter
	mu     sync.Mutex
	queue  []string
	notify chan struct{}
	closed bool
}

func (w *LogWriter) SubscribeTail(n int) ([]string, *Subscription, error) {
	s := &Subscription{w: w, notify: make(chan struct{}, 1)}
	w.mu.Lock()
	defer w.mu.Unlock()
	lines, trailing, err := tailFile(w.Path(), n, !w.closed)
	if err != nil {
		return nil, nil, err
	}
	if w.closed {
		s.closed = true
		return lines, s, nil
	}
	if len(w.subs) == 0 && len(trailing) > 0 {
		w.carry = append(w.carry[:0], trailing...)
	}
	w.subs[s] = struct{}{}
	return lines, s, nil
}

func (w *LogWriter) Subscribe() *Subscription {
	s := &Subscription{w: w, notify: make(chan struct{}, 1)}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		s.closed = true
	} else {
		w.subs[s] = struct{}{}
	}
	return s
}

func (s *Subscription) wake() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *Subscription) end() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.wake()
}

func (s *Subscription) Next(ctx context.Context) (string, error) {
	for {
		s.mu.Lock()
		if len(s.queue) > 0 {
			line := s.queue[0]
			s.queue = s.queue[1:]
			s.mu.Unlock()
			return line, nil
		}
		closed := s.closed
		s.mu.Unlock()
		if closed {
			return "", ErrSubscriptionClosed
		}
		select {
		case <-s.notify:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
}

func (s *Subscription) Close() {
	s.w.mu.Lock()
	delete(s.w.subs, s)
	if len(s.w.subs) == 0 {
		s.w.carry = s.w.carry[:0]
	}
	s.w.mu.Unlock()
	s.end()
}

func TailFile(path string, n int) ([]string, error) {
	lines, _, err := tailFile(path, n, false)
	return lines, err
}

func tailFile(path string, n int, completeOnly bool) ([]string, []byte, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	var buf []byte
	var pos int64
	if n <= 0 {
		if buf, err = io.ReadAll(f); err != nil {
			return nil, nil, err
		}
	} else {
		for pos = info.Size(); pos > 0; {
			step := min(pos, int64(64*1024))
			pos -= step
			chunk := make([]byte, step)
			if _, err := f.ReadAt(chunk, pos); err != nil {
				return nil, nil, err
			}
			buf = append(chunk, buf...)
			if bytes.Count(buf, []byte{'\n'}) > n {
				break
			}
		}
	}
	var trailing []byte
	if completeOnly {
		lastNL := bytes.LastIndexByte(buf, '\n')
		if lastNL < 0 {
			return nil, bytes.Clone(buf), nil
		}
		trailing, buf = bytes.Clone(buf[lastNL+1:]), buf[:lastNL+1]
	}
	s := strings.TrimSuffix(string(buf), "\n")
	if s == "" {
		return nil, trailing, nil
	}
	lines := strings.Split(s, "\n")
	if pos > 0 && len(lines) > 0 {
		lines = lines[1:]
	}
	if n > 0 && len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines, trailing, nil
}
