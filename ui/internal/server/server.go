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
)

type Options struct {
	BaseURL    string
	SessionTTL time.Duration
	Ctl        *ctlclient.Client
	Logger     *log.Logger
}

type Server struct {
	baseURL      string
	secureCookie bool
	ctl          *ctlclient.Client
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
	s := &Server{
		baseURL:      baseURL,
		secureCookie: strings.HasPrefix(strings.ToLower(baseURL), "https://"),
		ctl:          opts.Ctl,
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
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/register/begin", s.handlePasskeyRegisterBegin)
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/register/finish", s.handlePasskeyRegisterFinish)
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/login/begin", s.handlePasskeyLoginBegin)
	apiMux.HandleFunc("POST /ui/api/v1/auth/passkey/login/finish", s.handlePasskeyLoginFinish)
	apiMux.HandleFunc("POST /ui/api/v1/auth/logout", s.handleLogout)

	// WebSocket (performs its own Origin + session verification)
	apiMux.HandleFunc("GET /ui/api/v1/ws", s.handleWS)

	// Protected routes
	protected := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if s.currentSession(r) == nil {
				writeJSONError(w, http.StatusUnauthorized, "未登录或会话已过期")
				return
			}
			h(w, r)
		}
	}

	apiMux.HandleFunc("GET /ui/api/v1/auth/passkeys", protected(s.proxySimple("/ctl/v1/auth/passkeys", false)))
	apiMux.HandleFunc("DELETE /ui/api/v1/auth/passkeys/{id}", protected(s.proxyWithParam("id", "/ctl/v1/auth/passkeys/", "", false)))

	apiMux.HandleFunc("GET /ui/api/v1/overview", protected(s.proxySimple("/ctl/v1/overview", false)))
	apiMux.HandleFunc("GET /ui/api/v1/telemetry/summary", protected(s.proxySimple("/ctl/v1/telemetry/summary", false)))
	apiMux.HandleFunc("GET /ui/api/v1/sysmon", protected(s.proxySimple("/ctl/v1/sysmon", false)))

	apiMux.HandleFunc("GET /ui/api/v1/session", protected(s.proxySimple("/ctl/v1/session", false)))
	apiMux.HandleFunc("POST /ui/api/v1/session/action", protected(s.proxySimple("/ctl/v1/session/action", false)))
	apiMux.HandleFunc("POST /ui/api/v1/agent/restart", protected(s.proxySimple("/ctl/v1/agent/restart", false)))

	apiMux.HandleFunc("GET /ui/api/v1/subagents", protected(s.proxySimple("/ctl/v1/subagents", true)))
	apiMux.HandleFunc("GET /ui/api/v1/subagents/{id}", protected(s.proxyWithParam("id", "/ctl/v1/subagents/", "", true)))

	apiMux.HandleFunc("GET /ui/api/v1/workflows", protected(s.proxySimple("/ctl/v1/workflows", true)))
	apiMux.HandleFunc("GET /ui/api/v1/workflows/{id}", protected(s.proxyWithParam("id", "/ctl/v1/workflows/", "", true)))

	apiMux.HandleFunc("GET /ui/api/v1/threads", protected(s.proxySimple("/ctl/v1/threads", false)))
	apiMux.HandleFunc("GET /ui/api/v1/threads/{id}/messages", protected(s.proxyWithParam("id", "/ctl/v1/threads/", "/messages", false)))
	apiMux.HandleFunc("PUT /ui/api/v1/threads/{id}/name", protected(s.proxyWithParam("id", "/ctl/v1/threads/", "/name", false)))

	apiMux.HandleFunc("GET /ui/api/v1/vault/status", protected(s.proxySimple("/ctl/v1/vault/status", false)))
	apiMux.HandleFunc("GET /ui/api/v1/vault/credentials", protected(s.proxySimple("/ctl/v1/vault/credentials", false)))
	apiMux.HandleFunc("POST /ui/api/v1/vault/credentials", protected(s.proxySimple("/ctl/v1/vault/credentials", false)))
	apiMux.HandleFunc("PUT /ui/api/v1/vault/credentials/{name}", protected(s.proxyWithParam("name", "/ctl/v1/vault/credentials/", "", false)))
	apiMux.HandleFunc("POST /ui/api/v1/vault/credentials/{name}/rotate", protected(s.proxyWithParam("name", "/ctl/v1/vault/credentials/", "/rotate", false)))
	apiMux.HandleFunc("DELETE /ui/api/v1/vault/credentials/{name}", protected(s.proxyWithParam("name", "/ctl/v1/vault/credentials/", "", false)))
	apiMux.HandleFunc("POST /ui/api/v1/vault/credentials/{name}/reveal", protected(s.proxyWithParam("name", "/ctl/v1/vault/credentials/", "/reveal", true)))
	apiMux.HandleFunc("GET /ui/api/v1/vault/hosts", protected(s.proxySimple("/ctl/v1/vault/hosts", false)))
	apiMux.HandleFunc("POST /ui/api/v1/vault/hosts/clear", protected(s.proxySimple("/ctl/v1/vault/hosts/clear", false)))

	apiMux.HandleFunc("GET /ui/api/v1/logs", protected(s.proxySimple("/ctl/v1/logs", false)))

	apiMux.HandleFunc("GET /ui/api/v1/incidents", protected(s.proxySimple("/ctl/v1/incidents", false)))
	apiMux.HandleFunc("GET /ui/api/v1/incidents/{id}", protected(s.proxyWithParam("id", "/ctl/v1/incidents/", "", false)))
	apiMux.HandleFunc("POST /ui/api/v1/repair", protected(s.proxySimple("/ctl/v1/repair", false)))
	apiMux.HandleFunc("POST /ui/api/v1/resume", protected(s.proxySimple("/ctl/v1/resume", false)))
	apiMux.HandleFunc("POST /ui/api/v1/rollback", protected(s.proxySimple("/ctl/v1/rollback", false)))

	apiMux.HandleFunc("GET /ui/api/v1/snapshots", protected(s.proxySimple("/ctl/v1/snapshots", false)))
	apiMux.HandleFunc("GET /ui/api/v1/snapshots/diff", protected(s.proxySimple("/ctl/v1/snapshots/diff", false)))
	apiMux.HandleFunc("GET /ui/api/v1/diagnostics/classifier", protected(s.proxySimple("/ctl/v1/diagnostics/classifier", false)))
	apiMux.HandleFunc("GET /ui/api/v1/diagnostics/exits", protected(s.proxySimple("/ctl/v1/diagnostics/exits", false)))
	apiMux.HandleFunc("GET /ui/api/v1/diagnostics/checks", protected(s.proxySimple("/ctl/v1/diagnostics/checks", false)))
	apiMux.HandleFunc("GET /ui/api/v1/diagnostics/checks/{id}", protected(s.proxyWithParam("id", "/ctl/v1/diagnostics/checks/", "", false)))
	apiMux.HandleFunc("POST /ui/api/v1/diagnostics/check", protected(s.proxySimple("/ctl/v1/diagnostics/check", false)))
	apiMux.HandleFunc("GET /ui/api/v1/admins", protected(s.proxySimple("/ctl/v1/admins", false)))
	apiMux.HandleFunc("POST /ui/api/v1/admins/token", protected(s.proxySimple("/ctl/v1/admins/token", false)))
	apiMux.HandleFunc("DELETE /ui/api/v1/admins/{identity}", protected(s.proxyWithParam("identity", "/ctl/v1/admins/", "", false)))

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
