package ui

import (
	"encoding/json"
	"sync"
	"time"
)

type Event struct {
	Topic string          `json:"topic"`
	TS    int64           `json:"ts"`
	Data  json.RawMessage `json:"data"`
}

type Subscriber struct {
	ch   chan Event
	done chan struct{}
	once sync.Once
}

func (s *Subscriber) Events() <-chan Event  { return s.ch }
func (s *Subscriber) Done() <-chan struct{} { return s.done }
func (s *Subscriber) close()                { s.once.Do(func() { close(s.done) }) }

type Hub struct {
	mu   sync.Mutex
	subs map[*Subscriber]struct{}
}

func NewHub() *Hub {
	return &Hub{subs: make(map[*Subscriber]struct{})}
}

func (h *Hub) Subscribe() *Subscriber {
	sub := &Subscriber{
		ch:   make(chan Event, 256),
		done: make(chan struct{}),
	}
	h.mu.Lock()
	h.subs[sub] = struct{}{}
	h.mu.Unlock()
	return sub
}

func (h *Hub) Unsubscribe(sub *Subscriber) {
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
	sub.close()
}

func (h *Hub) Publish(topic string, data any) {
	raw, err := json.Marshal(data)
	if err != nil {
		panic(err)
	}
	ev := Event{
		Topic: topic,
		TS:    time.Now().UnixMilli(),
		Data:  raw,
	}
	h.mu.Lock()
	for sub := range h.subs {
		select {
		case sub.ch <- ev:
		default:
			sub.close()
			delete(h.subs, sub)
		}
	}
	h.mu.Unlock()
}

func (h *Hub) PublishRaw(topic string, raw json.RawMessage) {
	ev := Event{
		Topic: topic,
		TS:    time.Now().UnixMilli(),
		Data:  raw,
	}
	h.mu.Lock()
	for sub := range h.subs {
		select {
		case sub.ch <- ev:
		default:
			sub.close()
			delete(h.subs, sub)
		}
	}
	h.mu.Unlock()
}
