package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"bearbot/ui/internal/auth"
)

const maxPasskeyRespBytes = 1 << 20

func (s *Server) setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/ui",
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   s.secureCookie,
	})
}

func (s *Server) clearCookie(w http.ResponseWriter, name string) {
	s.setCookie(w, name, "", -1)
}

func (s *Server) handleAuthConfig(w http.ResponseWriter, r *http.Request) {
	s.proxyToDaemon(w, r, http.MethodGet, "/ctl/v1/auth/config", nil, false)
}

func (s *Server) handleAuthMe(w http.ResponseWriter, r *http.Request) {
	sess := s.currentSession(r)
	if sess == nil {
		writeJSON(w, http.StatusOK, map[string]any{"authenticated": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"keyId":         sess.KeyID,
		"deviceName":    sess.DeviceName,
		"expiresAt":     sess.ExpiresAt.UnixMilli(),
	})
}

func (s *Server) callDaemonJSON(w http.ResponseWriter, r *http.Request, method, path string, body, out any) ([]byte, bool) {
	status, raw, err := s.ctl.DoJSON(r.Context(), method, path, body, out)
	if err != nil {
		if r.Context().Err() == nil {
			writeJSONError(w, http.StatusBadGateway, "无法连接 bearbotd："+err.Error())
		}
		return nil, false
	}
	if status != http.StatusOK {
		writeRawJSON(w, status, raw)
		return nil, false
	}
	return raw, true
}

func (s *Server) handleCreateChallenge(purpose string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			DeviceName string `json:"deviceName"`
		}
		if err := decodeJSONBody(r, &body); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		browserSecret := auth.NewRandomSecret()
		raw, ok := s.callDaemonJSON(w, r, http.MethodPost, "/ctl/v1/auth/challenge", map[string]string{
			"purpose":       purpose,
			"deviceName":    body.DeviceName,
			"browserSecret": browserSecret,
		}, nil)
		if !ok {
			return
		}
		s.setCookie(w, auth.CookieChallenge, browserSecret, 3600)
		writeRawJSON(w, http.StatusOK, raw)
	}
}

func (s *Server) handleChallengeWait(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := r.Cookie(auth.CookieChallenge)
	if err != nil || c.Value == "" {
		writeJSONError(w, http.StatusForbidden, "缺少浏览器挑战绑定 Cookie")
		return
	}
	var res struct {
		ID         string `json:"id"`
		Purpose    string `json:"purpose"`
		DeviceName string `json:"deviceName"`
		Status     string `json:"status"`
		ExpiresAt  int64  `json:"expiresAt"`
	}
	raw, ok := s.callDaemonJSON(w, r, http.MethodPost, "/ctl/v1/auth/challenge/"+url.PathEscape(id)+"/wait", map[string]string{
		"browserSecret": c.Value,
	}, &res)
	if !ok {
		return
	}
	if res.Status == "approved" && res.Purpose == "token_login" {
		var consumed struct {
			ID         string `json:"id"`
			DeviceName string `json:"deviceName"`
		}
		if _, ok := s.callDaemonJSON(w, r, http.MethodPost, "/ctl/v1/auth/token/consume", map[string]string{
			"id":            id,
			"browserSecret": c.Value,
		}, &consumed); !ok {
			return
		}
		token, sess := s.sessions.Create("", consumed.DeviceName)
		s.setCookie(w, auth.CookieSession, token, int(time.Until(sess.ExpiresAt).Seconds()))
		s.clearCookie(w, auth.CookieChallenge)
		writeJSON(w, http.StatusOK, map[string]any{
			"id":            res.ID,
			"purpose":       res.Purpose,
			"deviceName":    consumed.DeviceName,
			"status":        "approved",
			"authenticated": true,
			"expiresAt":     sess.ExpiresAt.UnixMilli(),
		})
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (s *Server) handlePasskeyBegin(register bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ceremonySecret := auth.NewRandomSecret()
		payload := map[string]string{"ceremonySecret": ceremonySecret}
		path := "/ctl/v1/auth/passkey/login/begin"
		if register {
			chCookie, err := r.Cookie(auth.CookieChallenge)
			if err != nil || chCookie.Value == "" {
				writeJSONError(w, http.StatusForbidden, "缺少浏览器挑战绑定 Cookie")
				return
			}
			var body struct {
				ChallengeID string `json:"challengeId"`
			}
			if err := decodeJSONBody(r, &body); err != nil {
				writeJSONError(w, http.StatusBadRequest, err.Error())
				return
			}
			payload["challengeId"] = body.ChallengeID
			payload["browserSecret"] = chCookie.Value
			path = "/ctl/v1/auth/passkey/register/begin"
		}
		var res struct {
			CeremonyID string          `json:"ceremonyId"`
			Options    json.RawMessage `json:"options"`
		}
		if _, ok := s.callDaemonJSON(w, r, http.MethodPost, path, payload, &res); !ok {
			return
		}
		s.setCookie(w, auth.CookieCeremony, res.CeremonyID+"."+ceremonySecret, 180)
		writeRawJSON(w, http.StatusOK, res.Options)
	}
}

func (s *Server) handlePasskeyFinish(register bool) http.HandlerFunc {
	action, daemonPath := "登录", "/ctl/v1/auth/passkey/login/finish"
	if register {
		action, daemonPath = "注册", "/ctl/v1/auth/passkey/register/finish"
	}
	return func(w http.ResponseWriter, r *http.Request) {
		ceremonyID, ceremonySecret, ok := readCeremonyCookie(r)
		if !ok {
			writeJSONError(w, http.StatusForbidden, "缺少 Passkey "+action+"会话 Cookie")
			return
		}
		rawResp, err := io.ReadAll(io.LimitReader(r.Body, maxPasskeyRespBytes+1))
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "读取"+action+"响应失败")
			return
		}
		if len(rawResp) > maxPasskeyRespBytes {
			writeJSONError(w, http.StatusRequestEntityTooLarge, action+"响应体过大")
			return
		}
		rawResp = bytes.TrimSpace(rawResp)
		if len(rawResp) == 0 || !json.Valid(rawResp) {
			writeJSONError(w, http.StatusBadRequest, action+"响应不是有效的 JSON")
			return
		}
		var rec struct {
			KeyID      string `json:"keyId"`
			Name       string `json:"name"`
			CreatedAt  int64  `json:"createdAt"`
			LastUsedAt int64  `json:"lastUsedAt"`
		}
		if _, ok := s.callDaemonJSON(w, r, http.MethodPost, daemonPath, map[string]any{
			"ceremonyId":     ceremonyID,
			"ceremonySecret": ceremonySecret,
			"response":       json.RawMessage(rawResp),
		}, &rec); !ok {
			return
		}
		token, sess := s.sessions.Create(rec.KeyID, rec.Name)
		s.setCookie(w, auth.CookieSession, token, int(time.Until(sess.ExpiresAt).Seconds()))
		s.clearCookie(w, auth.CookieCeremony)
		if register {
			s.clearCookie(w, auth.CookieChallenge)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": true,
			"passkey":       rec,
			"expiresAt":     sess.ExpiresAt.UnixMilli(),
		})
	}
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(auth.CookieSession); err == nil && c.Value != "" {
		if hash := s.sessions.Delete(c.Value); hash != "" {
			s.hub.DisconnectSessions([]string{hash})
		}
	}
	s.clearCookie(w, auth.CookieSession)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func readCeremonyCookie(r *http.Request) (id, secret string, ok bool) {
	c, err := r.Cookie(auth.CookieCeremony)
	if err != nil || c.Value == "" {
		return "", "", false
	}
	id, secret, ok = strings.Cut(c.Value, ".")
	return id, secret, ok && id != "" && secret != ""
}
