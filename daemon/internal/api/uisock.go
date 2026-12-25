package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/subagent"
	"bearbot/daemon/internal/telemetry"
	"bearbot/daemon/internal/ui"
	"bearbot/daemon/internal/vault"
	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

type PeerCredListener struct {
	*net.UnixListener
	Check func(*unix.Ucred) bool
	Log   *slog.Logger
}

func (l *PeerCredListener) Accept() (net.Conn, error) {
	for {
		nc, err := l.UnixListener.AcceptUnix()
		if err != nil {
			return nil, err
		}
		ucred, cerr := readPeerCred(nc)
		if cerr != nil {
			if l.Log != nil {
				l.Log.Warn("ui-ctl.sock peer cred read failed", "err", cerr)
			}
			nc.Close()
			continue
		}
		if l.Check != nil && !l.Check(ucred) {
			if l.Log != nil {
				l.Log.Warn("ui-ctl.sock peer rejected", "uid", ucred.Uid, "pid", ucred.Pid)
			}
			nc.Close()
			continue
		}
		return nc, nil
	}
}

func readPeerCred(nc *net.UnixConn) (*unix.Ucred, error) {
	raw, err := nc.SyscallConn()
	if err != nil {
		return nil, err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return nil, err
	}
	return cred, credErr
}

type serviceUnavailableError struct{ msg string }

func (e *serviceUnavailableError) Error() string { return e.msg }

func uiStatusOf(err error) int {
	var su *serviceUnavailableError
	if errors.As(err, &su) {
		return http.StatusServiceUnavailable
	}
	var ae *ui.AuthError
	if errors.As(err, &ae) {
		switch {
		case errors.Is(ae, ui.ErrForbidden):
			return http.StatusForbidden
		case errors.Is(ae, ui.ErrNotFound):
			return http.StatusNotFound
		case errors.Is(ae, ui.ErrExpired):
			return http.StatusGone
		default:
			return http.StatusBadRequest
		}
	}
	return statusOf(err)
}

func (s *Server) uiError(w http.ResponseWriter, r *http.Request, err error) {
	status := uiStatusOf(err)
	if status >= 500 && s.Log != nil {
		s.Log.Error("ui-ctl.sock request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	}
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func (s *Server) requireUIAuth() (*ui.AuthManager, error) {
	if s.UIAuth == nil {
		return nil, &serviceUnavailableError{msg: "Web UI 认证未初始化"}
	}
	return s.UIAuth, nil
}

func (s *Server) uiAuthJSON(fn func(*http.Request, *ui.AuthManager) (any, error)) http.HandlerFunc {
	return s.uiJSON(func(r *http.Request) (any, error) {
		auth, err := s.requireUIAuth()
		if err != nil {
			return nil, err
		}
		return fn(r, auth)
	})
}

func uiAuthDecode[T any](s *Server, fn func(*http.Request, *ui.AuthManager, T) (any, error)) http.HandlerFunc {
	return s.uiAuthJSON(func(r *http.Request, auth *ui.AuthManager) (any, error) {
		var body T
		if err := decode(r.Body, &body); err != nil {
			return nil, err
		}
		return fn(r, auth, body)
	})
}

func (s *Server) uiJSON(fn func(*http.Request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		res, err := fn(r)
		if err != nil {
			s.uiError(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}
}

func uiDecode[T any](s *Server, fn func(*http.Request, T) (any, error)) http.HandlerFunc {
	return s.uiJSON(func(r *http.Request) (any, error) {
		var body T
		if err := decode(r.Body, &body); err != nil {
			return nil, err
		}
		return fn(r, body)
	})
}

func (s *Server) uiText(fn func(*http.Request) (string, error)) http.HandlerFunc {
	return s.uiJSON(func(r *http.Request) (any, error) { return textResult(fn(r)) })
}

func uiTextDecode[T any](s *Server, fn func(*http.Request, T) (string, error)) http.HandlerFunc {
	return uiDecode(s, func(r *http.Request, body T) (any, error) { return textResult(fn(r, body)) })
}

func (s *Server) uiVaultChange(fn func(*vault.Manager) (vault.ChangeResult, error)) (any, error) {
	m, err := s.vaultManager()
	if err != nil {
		return nil, err
	}
	res, err := fn(m)
	if err != nil {
		return nil, &agent.UserError{Err: err}
	}
	s.publishVaultEvent("sync", map[string]any{"version": res.Version, "synced": res.Synced})
	return map[string]any{"version": res.Version, "synced": res.Synced, "syncError": res.SyncErrorText()}, nil
}

func (s *Server) vaultStatusPayload(withEnabled bool) any {
	if s.Vault == nil {
		if withEnabled {
			return map[string]any{"enabled": false}
		}
		return nil
	}
	info := s.Vault.Info()
	var st *vault.Status
	if info.Enabled {
		if m := s.Vault.Manager(); m != nil {
			v := m.Status()
			st = &v
		}
	}
	res := map[string]any{"runtime": info, "status": st}
	if withEnabled {
		res["enabled"] = info.Enabled
	}
	return res
}

func uiRunDetail[R any](s *Server, label string, valid func(string) bool, get func(string) (R, bool), getAfter func(string, int64) (R, bool, bool)) http.HandlerFunc {
	return s.uiJSON(func(r *http.Request) (any, error) {
		id := r.PathValue("id")
		if !valid(id) {
			return nil, badRequest("%s id %q 不合法", label, id)
		}
		afterSeq, err := parseOptionalInt64Param(r.URL.Query().Get("afterSeq"))
		if err != nil {
			return nil, badRequest("afterSeq 必须是非负整数，收到 %q", r.URL.Query().Get("afterSeq"))
		}
		var (
			run   R
			reset bool
			ok    bool
		)
		if afterSeq != nil {
			run, reset, ok = getAfter(id, *afterSeq)
		} else {
			run, ok = get(id)
		}
		if !ok {
			return nil, &ui.AuthError{Kind: ui.ErrNotFound, Msg: fmt.Sprintf("没有这个%s：%s", label, id)}
		}
		return map[string]any{"run": run, "reset": reset}, nil
	})
}

func (s *Server) UIHandler() http.Handler {
	mux := http.NewServeMux()

	// --- Auth endpoints ---
	mux.HandleFunc("GET /ctl/v1/auth/config", s.uiAuthJSON(func(_ *http.Request, auth *ui.AuthManager) (any, error) {
		return auth.Config()
	}))
	mux.HandleFunc("POST /ctl/v1/auth/challenge", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		Purpose       string `json:"purpose"`
		DeviceName    string `json:"deviceName"`
		BrowserSecret string `json:"browserSecret"`
	}) (any, error) {
		return auth.CreateChallenge(b.Purpose, b.DeviceName, b.BrowserSecret)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/challenge/{id}/wait", uiAuthDecode(s, func(r *http.Request, auth *ui.AuthManager, b struct {
		BrowserSecret string `json:"browserSecret"`
	}) (any, error) {
		return auth.WaitChallenge(r.Context(), r.PathValue("id"), b.BrowserSecret)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/token/consume", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		ID            string `json:"id"`
		BrowserSecret string `json:"browserSecret"`
	}) (any, error) {
		return auth.ConsumeTokenLogin(b.ID, b.BrowserSecret)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/passkey/register/begin", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		ChallengeID    string `json:"challengeId"`
		BrowserSecret  string `json:"browserSecret"`
		CeremonySecret string `json:"ceremonySecret"`
	}) (any, error) {
		return auth.BeginPasskeyRegister(b.ChallengeID, b.BrowserSecret, b.CeremonySecret)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/passkey/register/finish", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		CeremonyID     string          `json:"ceremonyId"`
		CeremonySecret string          `json:"ceremonySecret"`
		Response       json.RawMessage `json:"response"`
	}) (any, error) {
		return auth.FinishPasskeyRegister(b.CeremonyID, b.CeremonySecret, b.Response)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/passkey/login/begin", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		CeremonySecret string `json:"ceremonySecret"`
	}) (any, error) {
		return auth.BeginPasskeyLogin(b.CeremonySecret)
	}))
	mux.HandleFunc("POST /ctl/v1/auth/passkey/login/finish", uiAuthDecode(s, func(_ *http.Request, auth *ui.AuthManager, b struct {
		CeremonyID     string          `json:"ceremonyId"`
		CeremonySecret string          `json:"ceremonySecret"`
		Response       json.RawMessage `json:"response"`
	}) (any, error) {
		return auth.FinishPasskeyLogin(b.CeremonyID, b.CeremonySecret, b.Response)
	}))
	mux.HandleFunc("GET /ctl/v1/auth/passkeys", s.uiAuthJSON(func(_ *http.Request, auth *ui.AuthManager) (any, error) {
		list, err := auth.ListPasskeys()
		if err != nil {
			return nil, err
		}
		return map[string]any{"passkeys": list}, nil
	}))
	mux.HandleFunc("DELETE /ctl/v1/auth/passkeys/{id}", s.uiAuthJSON(func(r *http.Request, auth *ui.AuthManager) (any, error) {
		name, err := auth.RevokePasskey(r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		return map[string]any{"revoked": true, "id": r.PathValue("id"), "name": name}, nil
	}))

	// --- Overview, Telemetry, Sysmon ---
	mux.HandleFunc("GET /ctl/v1/overview", s.uiJSON(s.uiOverview))
	mux.HandleFunc("GET /ctl/v1/telemetry/summary", s.uiJSON(func(r *http.Request) (any, error) {
		if s.Telemetry == nil {
			return map[string]any{}, nil
		}
		start, end := parseOverviewDateRange(r)
		sum, err := s.Telemetry.SummaryRange(time.Now(), start, end)
		if err != nil {
			if errors.Is(err, telemetry.ErrInvalidDateRange) {
				return nil, badRequest("%s", err.Error())
			}
			return nil, err
		}
		return sum, nil
	}))
	mux.HandleFunc("GET /ctl/v1/sysmon", s.uiJSON(func(*http.Request) (any, error) {
		if s.Sysmon == nil {
			return map[string]any{"latest": nil, "history": []any{}}, nil
		}
		return s.Sysmon.Snapshot(), nil
	}))

	// --- Main Session & Agent Controls ---
	mux.HandleFunc("GET /ctl/v1/session", s.uiJSON(func(r *http.Request) (any, error) {
		q := r.URL.Query()
		pageQuery, err := parseSessionPageQuery(q, agent.SessionEventsDefaultLimit, q.Get("sessionId"))
		if err != nil {
			return nil, err
		}
		status, err := s.Sup.Status(s.Ctx)
		if err != nil {
			return nil, err
		}
		page, err := s.Sup.SessionEventsPage(pageQuery)
		if err != nil {
			return nil, err
		}
		resp := map[string]any{
			"status":      status,
			"events":      page.Events,
			"startOffset": page.StartOffset,
			"nextOffset":  page.NextOffset,
			"hasMore":     page.HasMore,
			"reset":       page.Reset,
		}
		if q.Get("includeLive") != "0" || page.Reset {
			var live any
			if s.Live != nil {
				live = s.Live.Snapshot()
			}
			resp["live"] = live
		}
		return resp, nil
	}))
	mux.HandleFunc("POST /ctl/v1/session/action", uiTextDecode(s, func(_ *http.Request, b struct {
		Action       string `json:"action"`
		Instructions string `json:"instructions"`
	}) (string, error) {
		return s.Sup.Session(s.Ctx, b.Action, b.Instructions)
	}))
	mux.HandleFunc("POST /ctl/v1/agent/restart", s.uiText(func(*http.Request) (string, error) {
		return s.Sup.Restart()
	}))

	// --- Subagents ---
	mux.HandleFunc("GET /ctl/v1/subagents", s.uiJSON(func(*http.Request) (any, error) {
		return map[string]any{"runs": s.Subagents.List()}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/subagents/{id}", uiRunDetail(s, "子代理", subagent.ValidID, s.Subagents.Get, s.Subagents.GetAfter))

	// --- Workflows ---
	mux.HandleFunc("GET /ctl/v1/workflows", s.uiJSON(func(*http.Request) (any, error) {
		return map[string]any{"runs": s.Workflows.List()}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/workflows/{id}", uiRunDetail(s, "工作流", workflow.ValidID, s.Workflows.Get, s.Workflows.GetAfter))
	mux.HandleFunc("POST /ctl/v1/workflows/{id}/reply", uiDecode(s, func(r *http.Request, b struct {
		AskID      string `json:"askId"`
		Option     string `json:"option"`
		Answer     string `json:"answer"`
		Note       string `json:"note"`
		AnsweredBy string `json:"answeredBy"`
	}) (any, error) {
		id := r.PathValue("id")
		if !workflow.ValidID(id) {
			return nil, badRequest("工作流 id %q 不合法", id)
		}
		if strings.TrimSpace(b.Option) == "" && strings.TrimSpace(b.Answer) == "" {
			return nil, badRequest("请提供 option 或 answer 进行答复")
		}
		return s.dispatchWorkflowCommand(r.Context(), workflow.Command{
			Action:     "reply",
			WorkflowID: id,
			AskID:      strings.TrimSpace(b.AskID),
			Option:     b.Option,
			Answer:     b.Answer,
			Note:       b.Note,
			AnsweredBy: strings.TrimSpace(b.AnsweredBy),
		})
	}))
	mux.HandleFunc("POST /ctl/v1/workflows/{id}/cancel", uiDecode(s, func(r *http.Request, b struct {
		Reason string `json:"reason"`
	}) (any, error) {
		id := r.PathValue("id")
		if !workflow.ValidID(id) {
			return nil, badRequest("工作流 id %q 不合法", id)
		}
		return s.dispatchWorkflowCommand(r.Context(), workflow.Command{
			Action:     "cancel",
			WorkflowID: id,
			Reason:     strings.TrimSpace(b.Reason),
		})
	}))

	// --- Threads (via Gateway) ---
	mux.HandleFunc("GET /ctl/v1/threads", s.uiJSON(func(r *http.Request) (any, error) {
		limit := parseIntParam(r.URL.Query().Get("limit"), 100, 1, 500)
		search := r.URL.Query().Get("search")
		params := map[string]any{"limit": limit}
		if search != "" {
			params["search"] = search
		}
		var res json.RawMessage
		if err := s.Gateway.Call(s.Ctx, "threads.list", params, &res); err != nil {
			return nil, err
		}
		return res, nil
	}))
	mux.HandleFunc("GET /ctl/v1/threads/{id}/messages", s.uiJSON(func(r *http.Request) (any, error) {
		threadID := r.PathValue("id")
		limit := parseIntParam(r.URL.Query().Get("limit"), 50, 1, 200)
		params := map[string]any{"threadId": threadID, "limit": limit}
		if beforeStr := r.URL.Query().Get("before"); beforeStr != "" {
			if before, err := strconv.Atoi(beforeStr); err == nil && before > 0 {
				params["before"] = before
			}
		}
		if search := r.URL.Query().Get("search"); search != "" {
			params["search"] = search
		}
		var gwRes map[string]any
		if err := s.Gateway.Call(s.Ctx, "threads.messages", params, &gwRes); err != nil {
			return nil, err
		}
		if s.Telemetry != nil {
			if turns, usages, err := s.Telemetry.ThreadMetrics(threadID, 100); err == nil {
				gwRes["turns"] = turns
				gwRes["usages"] = usages
			}
		}
		return gwRes, nil
	}))
	mux.HandleFunc("PUT /ctl/v1/threads/{id}/name", uiDecode(s, func(r *http.Request, b struct {
		ChannelName *string `json:"channelName"`
	}) (any, error) {
		threadID := r.PathValue("id")
		params := map[string]any{"threadId": threadID, "channelName": b.ChannelName}
		var gwRes struct {
			Thread any `json:"thread"`
		}
		if err := s.Gateway.Call(s.Ctx, "threads.rename", params, &gwRes); err != nil {
			if ce, ok := errors.AsType[*gateway.CtlError](err); ok {
				return nil, &agent.UserError{Err: errors.New(ce.Message)}
			}
			return nil, err
		}
		if s.UIHub != nil && gwRes.Thread != nil {
			s.UIHub.Publish("threads", map[string]any{
				"kind":   "thread_updated",
				"thread": gwRes.Thread,
			})
		}
		return gwRes, nil
	}))

	// --- Vault ---
	mux.HandleFunc("GET /ctl/v1/vault/status", s.uiJSON(func(*http.Request) (any, error) {
		return s.vaultStatusPayload(true), nil
	}))
	mux.HandleFunc("GET /ctl/v1/vault/credentials", s.uiJSON(func(*http.Request) (any, error) {
		m, err := s.vaultManager()
		if err != nil {
			return nil, err
		}
		return map[string]any{"credentials": m.List(), "status": m.Status()}, nil
	}))
	mux.HandleFunc("POST /ctl/v1/vault/credentials", uiDecode(s, func(_ *http.Request, b struct {
		Name          string   `json:"name"`
		Secret        string   `json:"secret"`
		Hosts         []string `json:"hosts"`
		PathPrefixes  []string `json:"pathPrefixes"`
		Placements    []string `json:"placements"`
		ApplyToHTTP   bool     `json:"applyToHttp"`
		CleanResponse bool     `json:"cleanResponse"`
	}) (any, error) {
		return s.uiVaultChange(func(m *vault.Manager) (vault.ChangeResult, error) {
			return m.AddWithOptions(b.Name, b.Secret, b.Hosts, b.PathPrefixes, b.Placements, b.ApplyToHTTP, b.CleanResponse)
		})
	}))
	mux.HandleFunc("PUT /ctl/v1/vault/credentials/{name}", uiDecode(s, func(r *http.Request, b struct {
		Hosts         *[]string `json:"hosts"`
		PathPrefixes  *[]string `json:"pathPrefixes"`
		Placements    *[]string `json:"placements"`
		ApplyToHTTP   *bool     `json:"applyToHttp"`
		CleanResponse *bool     `json:"cleanResponse"`
	}) (any, error) {
		return s.uiVaultChange(func(m *vault.Manager) (vault.ChangeResult, error) {
			return m.UpdateFieldsWithOptions(r.PathValue("name"), b.Hosts, b.PathPrefixes, b.Placements, b.ApplyToHTTP, b.CleanResponse)
		})
	}))
	mux.HandleFunc("POST /ctl/v1/vault/credentials/{name}/rotate", uiDecode(s, func(r *http.Request, b struct {
		Secret string `json:"secret"`
	}) (any, error) {
		return s.uiVaultChange(func(m *vault.Manager) (vault.ChangeResult, error) {
			return m.Rotate(r.PathValue("name"), b.Secret)
		})
	}))
	mux.HandleFunc("DELETE /ctl/v1/vault/credentials/{name}", s.uiJSON(func(r *http.Request) (any, error) {
		return s.uiVaultChange(func(m *vault.Manager) (vault.ChangeResult, error) {
			return m.Remove(r.PathValue("name"))
		})
	}))
	mux.HandleFunc("POST /ctl/v1/vault/credentials/{name}/reveal", s.uiJSON(func(r *http.Request) (any, error) {
		m, err := s.vaultManager()
		if err != nil {
			return nil, err
		}
		name := r.PathValue("name")
		cred, err := m.Get(name, true)
		if err != nil {
			return nil, &agent.UserError{Err: err}
		}
		s.Log.Info("ui audit: vault credential revealed", "name", name)
		return map[string]any{"name": cred.Name, "secret": cred.Secret}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/vault/hosts", s.uiJSON(func(*http.Request) (any, error) {
		m, err := s.vaultManager()
		if err != nil {
			return nil, err
		}
		entries, err := m.HostEntries()
		if err != nil {
			return nil, err
		}
		return map[string]any{"hosts": entries, "audit": m.Status().Audit}, nil
	}))
	mux.HandleFunc("POST /ctl/v1/vault/hosts/clear", s.uiJSON(func(*http.Request) (any, error) {
		m, err := s.vaultManager()
		if err != nil {
			return nil, err
		}
		if err := m.ClearHosts(); err != nil {
			return nil, err
		}
		s.publishVaultEvent("audit_hosts", map[string]any{"cleared": true})
		return map[string]bool{"ok": true}, nil
	}))

	// --- Logs ---
	mux.HandleFunc("GET /ctl/v1/logs", s.uiJSON(func(r *http.Request) (any, error) {
		q := r.URL.Query()
		n, err := lineCount(q.Get("n"))
		if err != nil {
			return nil, err
		}
		path, _, err := s.resolveLogTarget(q.Get("target"), false)
		if err != nil {
			return nil, err
		}
		lines, err := proc.TailFile(path, n)
		if err != nil {
			return nil, err
		}
		if lines == nil {
			lines = []string{}
		}
		return map[string]any{"target": q.Get("target"), "lines": lines}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/logs/stream", s.uiLogStream)

	// --- Incidents & Recovery ---
	mux.HandleFunc("GET /ctl/v1/incidents", s.uiJSON(func(*http.Request) (any, error) {
		list, err := s.Sup.Incidents()
		if err != nil {
			return nil, err
		}
		return map[string]any{"incidents": list}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/incidents/{id}", s.uiJSON(func(r *http.Request) (any, error) {
		id := r.PathValue("id")
		rec, err := s.Sup.Incident(id)
		if err != nil {
			return nil, err
		}
		q := r.URL.Query()
		logLines, _ := proc.TailFile(s.Paths.RecoveryLog(id), 300)
		if logLines == nil {
			logLines = []string{}
		}
		pageQuery, err := parseSessionPageQuery(q, 500, id)
		if err != nil {
			return nil, err
		}
		page, err := s.Sup.RecoverySessionEventsPage(id, pageQuery)
		if err != nil {
			return nil, err
		}
		resp := map[string]any{
			"incident":       rec,
			"recoveryEvents": page.Events,
			"recoveryLog":    logLines,
			"startOffset":    page.StartOffset,
			"nextOffset":     page.NextOffset,
			"hasMore":        page.HasMore,
			"reset":          page.Reset,
		}
		if q.Get("includeLive") != "0" || page.Reset {
			var live any
			if s.RecoveryLive != nil {
				live = s.RecoveryLive.Snapshot(id)
			}
			resp["recoveryLive"] = live
		}
		return resp, nil
	}))
	mux.HandleFunc("POST /ctl/v1/repair", uiTextDecode(s, func(_ *http.Request, b struct {
		Note  string `json:"note"`
		Force bool   `json:"force"`
	}) (string, error) {
		return s.Sup.Repair(b.Note, b.Force)
	}))
	mux.HandleFunc("POST /ctl/v1/resume", s.uiText(func(*http.Request) (string, error) {
		return s.Sup.Resume()
	}))
	mux.HandleFunc("POST /ctl/v1/rollback", uiTextDecode(s, func(_ *http.Request, b struct {
		Snapshot string `json:"snapshot"`
	}) (string, error) {
		return s.Sup.Rollback(s.Ctx, agent.RollbackRequest{Snapshot: b.Snapshot})
	}))

	// --- Diagnostics, Snapshots, Admins ---
	mux.HandleFunc("GET /ctl/v1/snapshots", s.uiJSON(func(*http.Request) (any, error) {
		return s.Sup.SnapshotListing(s.Ctx)
	}))
	mux.HandleFunc("GET /ctl/v1/snapshots/diff", s.uiJSON(func(r *http.Request) (any, error) {
		ref := r.URL.Query().Get("ref")
		ref2 := r.URL.Query().Get("ref2")
		stat, err := s.Sup.SnapshotDiff(s.Ctx, ref, ref2)
		if err != nil {
			return nil, err
		}
		unified, err := s.Sup.SnapshotDiffUnified(s.Ctx, ref, ref2)
		if err != nil {
			return nil, err
		}
		return map[string]any{"ref": ref, "ref2": ref2, "stat": stat, "unified": unified}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/diagnostics/classifier", s.uiJSON(func(r *http.Request) (any, error) {
		n := parseIntParam(r.URL.Query().Get("n"), 200, 1, 2000)
		return map[string]any{"decisions": readJSONLFile(s.Paths.AgentClassifierLog, n)}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/diagnostics/exits", s.uiJSON(func(r *http.Request) (any, error) {
		n := parseIntParam(r.URL.Query().Get("n"), 100, 1, 1000)
		return map[string]any{"exits": readJSONLFile(s.Paths.AgentExitsLog, n)}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/diagnostics/checks", s.uiJSON(func(*http.Request) (any, error) {
		checks, err := s.listChecks()
		if err != nil {
			return nil, err
		}
		return map[string]any{"checks": checks}, nil
	}))
	mux.HandleFunc("GET /ctl/v1/diagnostics/checks/{id}", s.uiJSON(func(r *http.Request) (any, error) {
		id := r.PathValue("id")
		if id == "" || strings.ContainsAny(id, "/\\\x00") || strings.Contains(id, "..") {
			return nil, badRequest("无效的检查报告 id")
		}
		data, err := os.ReadFile(filepath.Join(s.Paths.CheckDir(id), "report.json"))
		if err != nil {
			return nil, &agent.UserError{Err: fmt.Errorf("读取检查报告 %s 失败：%w", id, err)}
		}
		var rep check.Report
		if err := json.Unmarshal(data, &rep); err != nil {
			return nil, err
		}
		return rep, nil
	}))
	mux.HandleFunc("POST /ctl/v1/diagnostics/check", s.uiJSON(func(*http.Request) (any, error) {
		return s.Sup.Check(s.Ctx)
	}))
	mux.HandleFunc("GET /ctl/v1/admins", s.uiJSON(func(*http.Request) (any, error) {
		var res struct {
			Admins []wire.AdminInfo `json:"admins"`
		}
		if err := s.Gateway.Call(s.Ctx, "admin.list", struct{}{}, &res); err != nil {
			return nil, err
		}
		if res.Admins == nil {
			res.Admins = []wire.AdminInfo{}
		}
		return res, nil
	}))
	mux.HandleFunc("POST /ctl/v1/admins/token", uiDecode(s, func(_ *http.Request, b struct {
		TTL string `json:"ttl"`
	}) (any, error) {
		ttl := s.Config.Gateway.TokenTTL
		if b.TTL != "" {
			d, err := config.ParseDuration(b.TTL)
			if err != nil || d <= 0 {
				return nil, badRequest("ttl %q 不是有效的时长", b.TTL)
			}
			ttl = d
		}
		var res struct {
			Token     string `json:"token"`
			ExpiresAt string `json:"expiresAt"`
		}
		if err := s.Gateway.Call(s.Ctx, "admin.createToken", map[string]int64{"ttlMs": ttl.Milliseconds()}, &res); err != nil {
			return nil, err
		}
		return res, nil
	}))
	mux.HandleFunc("DELETE /ctl/v1/admins/{identity}", s.uiJSON(func(r *http.Request) (any, error) {
		identity := r.PathValue("identity")
		if err := s.Gateway.Call(s.Ctx, "admin.revoke", map[string]string{"identity": identity}, nil); err != nil {
			if ce, ok := errors.AsType[*gateway.CtlError](err); ok {
				return nil, &agent.UserError{Err: errors.New(ce.Message)}
			}
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	}))

	// --- Event Stream ---
	mux.HandleFunc("GET /ctl/v1/events", s.uiEventsStream)

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": fmt.Sprintf("没有这个接口：%s %s", r.Method, r.URL.Path)})
	})
	return mux
}

func (s *Server) publishVaultEvent(kind string, extra map[string]any) {
	if s.UIHub == nil {
		return
	}
	payload := map[string]any{"kind": kind}
	for k, v := range extra {
		payload[k] = v
	}
	s.UIHub.Publish("vault", payload)
}

func (s *Server) uiLogStream(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	n, err := lineCount(q.Get("n"))
	if err != nil {
		s.uiError(w, r, err)
		return
	}
	path, writer, err := s.resolveLogTarget(q.Get("target"), false)
	if err != nil {
		s.uiError(w, r, err)
		return
	}
	lines, sub, err := openLogTail(path, writer, n, true, q.Get("tail") == "0")
	if err != nil {
		s.uiError(w, r, err)
		return
	}
	if sub != nil {
		defer sub.Close()
	}
	out := newStream(w)
	out.lines(lines...)
	if out.err != nil || sub == nil {
		return
	}
	_ = followLogStream(r.Context(), out, sub)
}

func (s *Server) uiEventsStream(w http.ResponseWriter, r *http.Request) {
	if s.UIHub == nil {
		s.uiError(w, r, errors.New("实时事件总线未初始化"))
		return
	}
	sub := s.UIHub.Subscribe()
	defer s.UIHub.Unsubscribe(sub)
	out := newStream(w)
	if out.err = out.rc.Flush(); out.err != nil {
		return
	}
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case ev := <-sub.Events():
			out.write(ev)
			if out.err != nil {
				return
			}
		case <-ticker.C:
			out.write(map[string]any{"topic": "heartbeat", "ts": time.Now().UnixMilli()})
			if out.err != nil {
				return
			}
		case <-sub.Done():
			return
		case <-r.Context().Done():
			return
		}
	}
}

func parseOverviewDateRange(r *http.Request) (string, string) {
	q := r.URL.Query()
	start := strings.TrimSpace(q.Get("start"))
	end := strings.TrimSpace(q.Get("end"))
	if start == "" && end == "" {
		if single := strings.TrimSpace(q.Get("date")); single != "" {
			return single, single
		}
	}
	return start, end
}

func (s *Server) uiOverview(r *http.Request) (any, error) {
	start, end := parseOverviewDateRange(r)
	var telSummary any
	if s.Telemetry != nil {
		sum, err := s.Telemetry.SummaryRange(time.Now(), start, end)
		if err != nil {
			if errors.Is(err, telemetry.ErrInvalidDateRange) {
				return nil, badRequest("%s", err.Error())
			}
			return nil, err
		}
		telSummary = sum
	}
	agentStatus, err := s.Sup.Status(s.Ctx)
	if err != nil {
		return nil, err
	}
	gi := s.Gateway.Info()
	var platforms []wire.PlatformStatus
	var platRes struct {
		Platforms []wire.PlatformStatus `json:"platforms"`
	}
	if err := s.Gateway.Call(s.Ctx, "platforms.status", struct{}{}, &platRes); err == nil {
		platforms = platRes.Platforms
	}
	if platforms == nil {
		platforms = []wire.PlatformStatus{}
	}
	var threadStats map[string]any
	var tlRes struct {
		TotalThreads  int   `json:"totalThreads"`
		TotalInbound  int64 `json:"totalInbound"`
		TotalOutbound int64 `json:"totalOutbound"`
	}
	if err := s.Gateway.Call(s.Ctx, "threads.stats", struct{}{}, &tlRes); err == nil {
		threadStats = map[string]any{
			"totalThreads":  tlRes.TotalThreads,
			"totalInbound":  tlRes.TotalInbound,
			"totalOutbound": tlRes.TotalOutbound,
		}
	}

	vaultInfo := s.vaultStatusPayload(false)
	var uiInfo any
	if s.UIRuntime != nil {
		uiInfo = s.UIRuntime.Info()
	}
	var liveSnap any
	if s.Live != nil {
		liveSnap = s.Live.Snapshot()
	}
	var sysSnap any
	if s.Sysmon != nil {
		sysSnap = s.Sysmon.Snapshot()
	}
	return map[string]any{
		"agent":     agentStatus,
		"gateway":   gi,
		"platforms": platforms,
		"threads":   threadStats,
		"vault":     vaultInfo,
		"ui":        uiInfo,
		"telemetry": telSummary,
		"live":      liveSnap,
		"sysmon":    sysSnap,
	}, nil
}

func (s *Server) listChecks() ([]check.Report, error) {
	entries, err := os.ReadDir(s.Paths.ChecksDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []check.Report{}, nil
		}
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	if len(names) > 50 {
		names = names[:50]
	}
	out := make([]check.Report, 0, len(names))
	for _, name := range names {
		data, err := os.ReadFile(filepath.Join(s.Paths.CheckDir(name), "report.json"))
		if err != nil {
			continue
		}
		var rep check.Report
		if json.Unmarshal(data, &rep) == nil {
			out = append(out, rep)
		}
	}
	return out, nil
}

func readJSONLFile(path string, limit int) []json.RawMessage {
	lines, err := proc.TailFile(path, limit)
	if err != nil {
		return []json.RawMessage{}
	}
	out := make([]json.RawMessage, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && json.Valid([]byte(trimmed)) {
			out = append(out, json.RawMessage(trimmed))
		}
	}
	return out
}

func parseSessionPageQuery(q url.Values, defaultLimit int, sessionID string) (agent.SessionEventsQuery, error) {
	limit := parseIntParam(q.Get("limit"), defaultLimit, 1, agent.SessionEventsMaxLimit)
	maxBytes := int64(parseIntParam(q.Get("maxBytes"), agent.SessionEventsDefaultMaxBytes, 1, agent.SessionEventsMaxBytes))
	after, err := parseOptionalInt64Param(q.Get("after"))
	if err != nil {
		return agent.SessionEventsQuery{}, badRequest("after 必须是非负整数，收到 %q", q.Get("after"))
	}
	before, err := parseOptionalInt64Param(q.Get("before"))
	if err != nil {
		return agent.SessionEventsQuery{}, badRequest("before 必须是非负整数，收到 %q", q.Get("before"))
	}
	if after != nil && before != nil {
		return agent.SessionEventsQuery{}, badRequest("after 与 before 不能同时指定")
	}
	return agent.SessionEventsQuery{
		SessionID: sessionID,
		Limit:     limit,
		MaxBytes:  maxBytes,
		After:     after,
		Before:    before,
	}, nil
}

func parseIntParam(raw string, def, minVal, maxVal int) int {
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return def
	}
	return max(minVal, min(n, maxVal))
}

func (s *Server) dispatchWorkflowCommand(ctx context.Context, cmd workflow.Command) (any, error) {
	if s.Workflows == nil {
		return nil, httpErr(http.StatusServiceUnavailable, "工作流存储未初始化")
	}
	res, err := s.Workflows.DispatchCommand(ctx, cmd)
	if err != nil {
		switch {
		case errors.Is(err, workflow.ErrAgentDisconnected):
			return nil, httpErr(http.StatusServiceUnavailable, "%s", err.Error())
		case errors.Is(err, workflow.ErrCommandTimeout):
			return nil, httpErr(http.StatusGatewayTimeout, "%s", err.Error())
		default:
			return nil, err
		}
	}
	if !res.OK {
		status := res.Status
		if status < 400 || status >= 600 {
			status = http.StatusBadRequest
		}
		msg := res.Error
		if msg == "" {
			msg = "工作流控制命令执行失败"
		}
		return nil, httpErr(status, "%s", msg)
	}
	if len(res.Data) > 0 && json.Valid(res.Data) {
		return res.Data, nil
	}
	return map[string]bool{"ok": true}, nil
}

func parseOptionalInt64Param(raw string) (*int64, error) {
	if raw == "" {
		return nil, nil
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return nil, errors.New("invalid int64")
	}
	return &v, nil
}
