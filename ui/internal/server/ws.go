package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"bearbot/ui/internal/auth"
	"bearbot/ui/internal/ctlclient"
)

type wsClientMsg struct {
	Type   string   `json:"type"`
	Topics []string `json:"topics"`
}

type wsServerMsg struct {
	Type  string `json:"type"`
	Topic string `json:"topic,omitempty"`
	TS    int64  `json:"ts"`
	Data  any    `json:"data,omitempty"`
}

type wsClient struct {
	conn        *websocket.Conn
	sessionHash string
	keyID       string
	expiresAt   time.Time
	send        chan []byte
	closeOnce   sync.Once
	closed      chan struct{}

	mu         sync.Mutex
	topics     map[string]bool
	logCancels map[string]context.CancelFunc
}

func (c *wsClient) enqueue(raw []byte) {
	select {
	case <-c.closed:
		return
	default:
	}
	if !c.expiresAt.IsZero() && !time.Now().Before(c.expiresAt) {
		return
	}
	select {
	case c.send <- raw:
	default:
	}
}

func (c *wsClient) close(code websocket.StatusCode, reason string) {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.mu.Lock()
		for _, cancel := range c.logCancels {
			cancel()
		}
		c.logCancels = nil
		c.mu.Unlock()
		_ = c.conn.Close(code, reason)
	})
}

type WSHub struct {
	ctl *ctlclient.Client
	log *log.Logger

	mu      sync.Mutex
	clients map[*wsClient]struct{}
}

func NewWSHub(ctl *ctlclient.Client, logger *log.Logger) *WSHub {
	if logger == nil {
		logger = log.Default()
	}
	return &WSHub{
		ctl:     ctl,
		log:     logger,
		clients: make(map[*wsClient]struct{}),
	}
}

func (h *WSHub) Broadcast(ev ctlclient.Event) {
	msg := wsServerMsg{
		Type:  "event",
		Topic: ev.Topic,
		TS:    ev.TS,
		Data:  ev.Data,
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.mu.Lock()
	for c := range h.clients {
		c.mu.Lock()
		want := c.topics[ev.Topic]
		c.mu.Unlock()
		if want {
			c.enqueue(raw)
		}
	}
	h.mu.Unlock()
}

func (h *WSHub) DisconnectSessions(sessionHashes []string) {
	if len(sessionHashes) == 0 {
		return
	}
	set := make(map[string]struct{}, len(sessionHashes))
	for _, s := range sessionHashes {
		set[s] = struct{}{}
	}
	var targets []*wsClient
	h.mu.Lock()
	for c := range h.clients {
		if _, ok := set[c.sessionHash]; ok {
			targets = append(targets, c)
		}
	}
	h.mu.Unlock()
	for _, c := range targets {
		c.close(websocket.StatusPolicyViolation, "session revoked")
	}
}

func (h *WSHub) CloseAll() {
	h.mu.Lock()
	targets := make([]*wsClient, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.Unlock()
	for _, c := range targets {
		c.close(websocket.StatusGoingAway, "server shutting down")
	}
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != s.baseURL {
		writeJSONError(w, http.StatusForbidden, "WebSocket Origin 校验失败")
		return
	}
	sess := s.currentSession(r)
	if sess == nil {
		writeJSONError(w, http.StatusUnauthorized, "未登录或会话已过期")
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin already strictly verified against s.baseURL above.
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(64 * 1024)
	client := &wsClient{
		conn:        conn,
		sessionHash: sess.Hash,
		keyID:       sess.KeyID,
		expiresAt:   sess.ExpiresAt,
		send:        make(chan []byte, 256),
		closed:      make(chan struct{}),
		topics:      make(map[string]bool),
		logCancels:  make(map[string]context.CancelFunc),
	}
	s.hub.mu.Lock()
	s.hub.clients[client] = struct{}{}
	s.hub.mu.Unlock()
	defer func() {
		s.hub.mu.Lock()
		delete(s.hub.clients, client)
		s.hub.mu.Unlock()
		client.close(websocket.StatusNormalClosure, "")
	}()
	expiryTimer := time.AfterFunc(time.Until(sess.ExpiresAt), func() {
		client.close(websocket.StatusPolicyViolation, "session expired")
	})
	defer expiryTimer.Stop()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Writer goroutine
	go func() {
		defer cancel()
		for {
			select {
			case raw := <-client.send:
				wctx, wcancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, raw)
				wcancel()
				if err != nil {
					return
				}
			case <-client.closed:
				return
			case <-ctx.Done():
				return
			}
		}
	}()

	// Reader loop
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var msg wsClientMsg
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "ping":
			if raw, err := json.Marshal(wsServerMsg{Type: "pong", TS: time.Now().UnixMilli()}); err == nil {
				client.enqueue(raw)
			}
		case "subscribe":
			for _, topic := range msg.Topics {
				topic = strings.TrimSpace(topic)
				if topic == "" {
					continue
				}
				s.hub.subscribeTopic(ctx, client, topic)
			}
		case "unsubscribe":
			for _, topic := range msg.Topics {
				s.hub.unsubscribeTopic(client, strings.TrimSpace(topic))
			}
		}
	}
}

func (h *WSHub) subscribeTopic(ctx context.Context, client *wsClient, topic string) {
	client.mu.Lock()
	if client.topics[topic] {
		client.mu.Unlock()
		return
	}
	client.topics[topic] = true
	if strings.HasPrefix(topic, "logs:") && client.logCancels != nil {
		target := strings.TrimPrefix(topic, "logs:")
		lctx, cancel := context.WithCancel(ctx)
		client.logCancels[topic] = cancel
		client.mu.Unlock()
		go h.pumpLogStream(lctx, client, topic, target)
		return
	}
	client.mu.Unlock()
}

func (h *WSHub) unsubscribeTopic(client *wsClient, topic string) {
	client.mu.Lock()
	delete(client.topics, topic)
	if cancel, ok := client.logCancels[topic]; ok {
		cancel()
		delete(client.logCancels, topic)
	}
	client.mu.Unlock()
}

func (h *WSHub) pumpLogStream(ctx context.Context, client *wsClient, topic, target string) {
	backoff := 500 * time.Millisecond
	for {
		started := time.Now()
		err := h.ctl.StreamLog(ctx, target, 0, func(line string) {
			raw, err := json.Marshal(wsServerMsg{
				Type:  "event",
				Topic: topic,
				TS:    time.Now().UnixMilli(),
				Data:  map[string]string{"line": line},
			})
			if err == nil {
				client.enqueue(raw)
			}
		})
		if ctx.Err() != nil {
			return
		}
		var apiErr *ctlclient.APIError
		if errors.As(err, &apiErr) && apiErr.Status >= 400 && apiErr.Status < 500 {
			return
		}
		if time.Since(started) >= 10*time.Second {
			backoff = 500 * time.Millisecond
		}
		h.log.Printf("日志流 %s 中断，将在 %s 后重连：%v", target, backoff, err)
		timer := time.NewTimer(backoff)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return
		}
		backoff = min(backoff*2, 10*time.Second)
	}
}

func (s *Server) currentSession(r *http.Request) *auth.Session {
	c, err := r.Cookie(auth.CookieSession)
	if err != nil {
		return nil
	}
	return s.sessions.Validate(c.Value)
}
