package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/subagent"
	"bearbot/daemon/internal/sysmon"
	"bearbot/daemon/internal/telemetry"
	"bearbot/daemon/internal/ui"
	"bearbot/daemon/internal/vault"
	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

type Server struct {
	Sup          *agent.Supervisor
	Gateway      *gateway.Supervisor
	Vault        *vault.Runtime
	Telemetry    *telemetry.Store
	Live         *telemetry.LiveState
	RecoveryLive *RecoveryLiveTracker
	Subagents    *subagent.Store
	Workflows    *workflow.Store
	Sysmon       *sysmon.Monitor
	UIHub        *ui.Hub
	UIAuth       *ui.AuthManager
	UIRuntime    *ui.Runtime
	Users        *layout.Users
	Paths        layout.Paths
	Config       *config.Config
	Log          *slog.Logger
	DaemonLog    *proc.LogWriter
	Ctx          context.Context // daemon lifetime so lost connections do not interrupt operations (DESIGN 3)
}

func ListenUnix(path string, mode os.FileMode, uid, gid uint32, users *layout.Users) (*net.UnixListener, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("删除旧的 %s 失败：%w", path, err)
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	l.SetUnlinkOnClose(true)
	if err := os.Chmod(path, mode); err != nil {
		l.Close()
		return nil, fmt.Errorf("修改 %s 的权限失败：%w", path, err)
	}
	if err := users.ChownIDs(path, uid, gid); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// NewHTTPServer returns an HTTP server without write timeouts (event and log streams stay open).
func NewHTTPServer(h http.Handler, log *slog.Logger) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
}

type (
	requestError struct{ msg string }
	idBody       struct {
		ID string `json:"id"`
	}
)

func (e *requestError) Error() string             { return e.msg }
func badRequest(format string, args ...any) error { return &requestError{fmt.Sprintf(format, args...)} }

func decodeStrict(data []byte, v any) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func decode(r io.Reader, v any) error {
	data, err := io.ReadAll(io.LimitReader(r, 16<<20))
	if err != nil {
		return badRequest("读取请求失败：%v", err)
	}
	if err := decodeStrict(data, v); err != nil {
		return badRequest("请求不是有效的 JSON：%v", err)
	}
	return nil
}

func statusOf(err error) int {
	var se *agent.StateError
	var ue *agent.UserError
	var ce *agent.ConflictError
	var re *requestError
	switch {
	case errors.As(err, &se), errors.As(err, &ce):
		return http.StatusConflict
	case errors.As(err, &ue), errors.As(err, &re):
		return http.StatusBadRequest
	default:
		return http.StatusInternalServerError
	}
}

func textResult(t string, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	return wire.TextResult{Text: t}, nil
}

func ifElse(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

func orDefault(s *string, def string) string {
	if s == nil {
		return def
	}
	return *s
}

func optWrap(prefix string, s *string, suffix string) string {
	if s == nil {
		return ""
	}
	return prefix + *s + suffix
}

func localTime(t time.Time) string { return t.Local().Format(time.DateTime) }

func isoLocal(s *string) string {
	if s == nil {
		return "无"
	}
	if t, err := time.Parse(time.RFC3339Nano, *s); err == nil {
		return localTime(t)
	}
	return *s
}

func optLocal(prefix string, s *string) string {
	if s == nil {
		return ""
	}
	return prefix + isoLocal(s)
}
