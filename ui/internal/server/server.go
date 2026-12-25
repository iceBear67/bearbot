package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"bearbot/ui/internal/auth"
	"bearbot/ui/internal/ctlclient"
	"bearbot/ui/internal/subagent"
	"bearbot/ui/internal/telemetry"
	"bearbot/ui/internal/workflow"
)

type Options struct {
	BaseURL    string
	SessionTTL time.Duration
	Ctl        *ctlclient.Client
	Telemetry  *telemetry.Store
	Live       *telemetry.LiveState
	Subagents  *subagent.Store
	Workflows  *workflow.Store
	Logger     *log.Logger
}

type Server struct {
	baseURL      string
	secureCookie bool
	ctl          *ctlclient.Client
	telemetry    *telemetry.Store
	live         *telemetry.LiveState
	subagents    *subagent.Store
	workflows    *workflow.Store
	sessions     *auth.SessionStore
	hub          *WSHub
	log          *log.Logger
	handler      http.Handler
}

func New(opts Options) *Server {
	baseURL := strings.TrimRight(opts.BaseURL, "/")
	logger := opts.Logger
	if logger == nil {
		logger = log.Default()
	}
	live := opts.Live
	if live == nil {
		live = telemetry.NewLiveState()
	}
	subagents := opts.Subagents
	if subagents == nil {
		subagents = subagent.NewStore()
	}
	workflows := opts.Workflows
	if workflows == nil {
		workflows = workflow.NewStore()
	}
	s := &Server{
		baseURL:      baseURL,
		secureCookie: strings.HasPrefix(strings.ToLower(baseURL), "https://"),
		ctl:          opts.Ctl,
		telemetry:    opts.Telemetry,
		live:         live,
		subagents:    subagents,
		workflows:    workflows,
		sessions:     auth.NewSessionStore(opts.SessionTTL),
		hub:          NewWSHub(opts.Ctl, logger),
		log:          logger,
	}
	s.handler = s.buildHandler()
	return s
}

func (s *Server) Handler() http.Handler { return s.handler }
func (s *Server) Hub() *WSHub           { return s.hub }

func (s *Server) HandleDaemonEvent(ev ctlclient.Event) {
	if ev.Topic == "auth" {
		var payload struct {
			Kind  string `json:"kind"`
			KeyID string `json:"keyId"`
		}
		if json.Unmarshal(ev.Data, &payload) == nil && payload.Kind == "auth_revoked" && payload.KeyID != "" {
			revoked := s.sessions.RevokeByKeyID(payload.KeyID)
			s.hub.DisconnectSessions(revoked)
			s.log.Printf("已撤销 Passkey %s 关联的 %d 个会话", payload.KeyID, len(revoked))
		}
		return
	}
	if ev.Topic == "heartbeat" {
		return
	}
	if ev.Topic == "overview" {
		var payload struct {
			Kind   string `json:"kind"`
			State  string `json:"state"`
			Reason string `json:"reason"`
		}
		if json.Unmarshal(ev.Data, &payload) == nil && payload.Kind == "agent_state" {
			if payload.State != "running" && payload.State != "draining" {
				s.live.Reset()
			}
			s.hub.Broadcast(ev)
			s.publishLocal("session", map[string]any{
				"kind":       "state",
				"phase":      s.live.Snapshot().Phase,
				"agentState": payload.State,
				"reason":     payload.Reason,
			})
			return
		}
	}
	s.hub.Broadcast(ev)
}

func (s *Server) RevalidateSessions() {
	if s.ctl == nil {
		return
	}
	var res struct {
		Passkeys []struct {
			KeyID string `json:"keyId"`
		} `json:"passkeys"`
	}
	status, _, err := s.ctl.DoJSON(context.Background(), http.MethodGet, "/ctl/v1/auth/passkeys", nil, &res)
	if err != nil || status != http.StatusOK {
		s.log.Printf("重新校验 Passkey 会话失败（HTTP %d）：%v", status, err)
		return
	}
	valid := make(map[string]struct{}, len(res.Passkeys))
	for _, p := range res.Passkeys {
		if p.KeyID != "" {
			valid[p.KeyID] = struct{}{}
		}
	}
	revoked := s.sessions.RevokeMissing(valid)
	s.hub.DisconnectSessions(revoked)
	if len(revoked) > 0 {
		s.log.Printf("重新校验后撤销了 %d 个失效会话", len(revoked))
	}
}

func (s *Server) buildHandler() http.Handler {
	apiMux := http.NewServeMux()

	// Public auth routes
	apiMux.HandleFunc("GET /ui/api/v1/auth/config", s.handleAuthConfig)
	apiMux.HandleFunc("GET /ui/api/v1/auth/me", s.handleAuthMe)
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/register/challenge", s.handleCreateChallenge("passkey_register"))
	apiMux.HandleFunc("POST /ui/api/v1/auth/token/challenge", s.handleCreateChallenge("token_login"))
	apiMux.HandleFunc("GET /ui/api/v1/auth/challenges/{id}/wait", s.handleChallengeWait)
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/register/begin", s.handlePasskeyBegin(true))
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/register/finish", s.handlePasskeyFinish(true))
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/login/begin", s.handlePasskeyBegin(false))
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/login/finish", s.handlePasskeyFinish(false))
	apiMux.HandleFunc("POST /ui/api/v1/auth/logout", s.handleLogout)

	// WebSocket (performs its own Origin + session verification)
	apiMux.HandleFunc("GET /ui/api/v1/ws", s.handleWS)

	// Protected proxy allowlist (excludes internal /ctl/v1/events, /ctl/v1/logs/stream, and internal auth routes)
	protected := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if s.currentSession(r) == nil {
				writeJSONError(w, http.StatusUnauthorized, "未登录或会话已过期")
				return
			}
			h(w, r)
		}
	}

	// Local observability and daemon-aggregated routes
	apiMux.HandleFunc("GET /ui/api/v1/overview", protected(s.handleOverview))
	apiMux.HandleFunc("GET /ui/api/v1/telemetry/summary", protected(s.handleTelemetrySummary))
	apiMux.HandleFunc("GET /ui/api/v1/session", protected(s.handleSession))
	apiMux.HandleFunc("GET /ui/api/v1/threads/{id}/messages", protected(s.handleThreadMessages))
	apiMux.HandleFunc("GET /ui/api/v1/subagents", protected(s.handleSubagentsList))
	apiMux.HandleFunc("GET /ui/api/v1/subagents/{id}", protected(s.handleSubagentDetail()))
	apiMux.HandleFunc("GET /ui/api/v1/workflows", protected(s.handleWorkflowsList))
	apiMux.HandleFunc("GET /ui/api/v1/workflows/{id}", protected(s.handleWorkflowDetail()))

	standardProxy := protected(s.proxyPassThrough(false))
	noStoreProxy := protected(s.proxyPassThrough(true))
	for _, pat := range []string{
		"GET /ui/api/v1/auth/passkeys", "DELETE /ui/api/v1/auth/passkeys/{id}",
		"GET /ui/api/v1/sysmon",
		"POST /ui/api/v1/session/action", "POST /ui/api/v1/agent/restart",
		"GET /ui/api/v1/threads", "PUT /ui/api/v1/threads/{id}/name",
		"GET /ui/api/v1/vault/status", "GET /ui/api/v1/vault/credentials", "POST /ui/api/v1/vault/credentials",
		"PUT /ui/api/v1/vault/credentials/{name}", "POST /ui/api/v1/vault/credentials/{name}/rotate",
		"DELETE /ui/api/v1/vault/credentials/{name}", "GET /ui/api/v1/vault/hosts", "POST /ui/api/v1/vault/hosts/clear",
		"GET /ui/api/v1/logs",
		"GET /ui/api/v1/incidents", "GET /ui/api/v1/incidents/{id}",
		"POST /ui/api/v1/repair", "POST /ui/api/v1/resume", "POST /ui/api/v1/rollback",
		"GET /ui/api/v1/snapshots", "GET /ui/api/v1/snapshots/diff",
		"GET /ui/api/v1/diagnostics/classifier", "GET /ui/api/v1/diagnostics/exits",
		"GET /ui/api/v1/diagnostics/checks", "GET /ui/api/v1/diagnostics/checks/{id}", "POST /ui/api/v1/diagnostics/check",
		"GET /ui/api/v1/admins", "DELETE /ui/api/v1/admins/{identity}",
	} {
		apiMux.HandleFunc(pat, standardProxy)
	}
	for _, pat := range []string{
		"POST /ui/api/v1/vault/credentials/{name}/reveal",
		"POST /ui/api/v1/admins/token",
	} {
		apiMux.HandleFunc(pat, noStoreProxy)
	}

	apiMux.HandleFunc("/ui/api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSONError(w, http.StatusNotFound, "接口不存在："+r.URL.Path)
	})

	staticHandler := newStaticHandler()

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'")

		if r.URL.Path == "/" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			http.Redirect(w, r, "/ui", http.StatusTemporaryRedirect)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/ui/api/") {
			if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
				if r.Header.Get("X-Bearbot-UI") != "1" {
					writeJSONError(w, http.StatusForbidden, "缺少 X-Bearbot-UI 请求头")
					return
				}
				if r.Header.Get("Origin") != s.baseURL {
					writeJSONError(w, http.StatusForbidden, "Origin 校验失败")
					return
				}
			}
			apiMux.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/ui" || strings.HasPrefix(r.URL.Path, "/ui/") {
			staticHandler.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	})
}

func decodeJSONBody(r *http.Request, dst any) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		return errors.New("读取请求失败")
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil
	}
	if err := json.Unmarshal(trimmed, dst); err != nil {
		return errors.New("请求不是有效的 JSON")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	writeRawJSON(w, status, append(data, '\n'))
}

func writeRawJSON(w http.ResponseWriter, status int, raw []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
