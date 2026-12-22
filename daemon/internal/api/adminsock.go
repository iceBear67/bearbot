package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/rollback"
	"bearbot/daemon/internal/ui"
	"bearbot/daemon/internal/wire"
)

type stream struct {
	rc  *http.ResponseController
	enc *json.Encoder
	err error
}

func newStream(w http.ResponseWriter) *stream {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	return &stream{rc: http.NewResponseController(w), enc: json.NewEncoder(w)}
}

func (s *stream) write(v any) {
	if s.err == nil {
		if s.err = s.enc.Encode(v); s.err == nil {
			s.err = s.rc.Flush()
		}
	}
}

func (s *stream) line(text string)                 { s.write(map[string]string{"line": text}) }
func (s *stream) linef(format string, args ...any) { s.line(fmt.Sprintf(format, args...)) }
func (s *stream) text(t string)                    { s.lines(strings.Split(strings.TrimRight(t, "\n"), "\n")...) }
func (s *stream) lines(xs ...string) {
	for _, l := range xs {
		s.line(l)
	}
}

func (s *stream) done(err error) {
	rec := map[string]any{"done": true, "ok": err == nil}
	if err != nil {
		rec["error"] = err.Error()
	}
	s.write(rec)
}

func writeList[T any](out *stream, items []T, empty, header string, format func(T) string) {
	if len(items) == 0 {
		out.line(empty)
		return
	}
	out.linef(header, len(items))
	for _, it := range items {
		out.line("  " + format(it))
	}
}

func gwCall[R any](s *Server, method string, params any) (R, error) {
	var res R
	err := s.Gateway.Call(s.Ctx, method, params, &res)
	return res, err
}

func (s *Server) admin(h func(*http.Request, *stream) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out := newStream(w)
		err := h(r, out)
		if err != nil {
			s.Log.Info("admin.sock request failed", "path", r.URL.Path, "err", err)
		}
		out.done(err)
	}
}

func adminBody[T any](s *Server, h func(*stream, T) error) http.HandlerFunc {
	return s.admin(func(r *http.Request, out *stream) error {
		var body T
		if err := decode(r.Body, &body); err != nil {
			return err
		}
		return h(out, body)
	})
}

func adminText[T any](s *Server, h func(*stream, T) (string, error)) http.HandlerFunc {
	return adminBody(s, func(out *stream, body T) error {
		t, err := h(out, body)
		if err != nil {
			return err
		}
		out.text(t)
		return nil
	})
}

func (s *Server) AdminHandler() http.Handler {
	mux := http.NewServeMux()
	noArg := func(fn func() (string, error)) http.HandlerFunc {
		return adminText(s, func(_ *stream, _ struct{}) (string, error) { return fn() })
	}
	mux.HandleFunc("GET /admin/v1/status", s.admin(s.adminStatus))
	mux.HandleFunc("GET /admin/v1/logs", s.admin(s.adminLogs))
	mux.HandleFunc("POST /admin/v1/admin/token", adminBody(s, s.adminToken))
	mux.HandleFunc("POST /admin/v1/admin/list", adminBody(s, s.adminList))
	mux.HandleFunc("POST /admin/v1/admin/revoke", adminBody(s, s.adminRevoke))
	mux.HandleFunc("POST /admin/v1/restart", adminText(s, func(out *stream, _ struct{}) (string, error) {
		if err := s.Sup.Require("restart", wire.Running); err != nil {
			return "", err
		}
		out.line("正在重启 agent，等待当前回合结束……")
		return s.Sup.Restart()
	}))
	mux.HandleFunc("POST /admin/v1/incident/list", noArg(s.Sup.IncidentList))
	mux.HandleFunc("POST /admin/v1/incident/show", adminText(s, func(_ *stream, b idBody) (string, error) { return s.Sup.IncidentShow(b.ID) }))
	mux.HandleFunc("POST /admin/v1/repair", adminText(s, func(out *stream, b struct {
		Note  string `json:"note"`
		Force bool   `json:"force"`
	}) (string, error) {
		if err := s.Sup.Require("repair", agent.RepairStates(b.Force)...); err != nil {
			return "", err
		}
		out.line("正在运行 recovery 修复，可能需要较长时间……")
		return s.Sup.Repair(b.Note, b.Force)
	}))
	mux.HandleFunc("POST /admin/v1/resume", adminText(s, func(out *stream, _ struct{}) (string, error) {
		if st := s.Sup.CurrentState(); st == wire.Repairing || st == wire.Resuming {
			out.line("正在中断 recovery 修复并恢复运行，等待当前回合结束……")
		}
		return s.Sup.Resume()
	}))
	mux.HandleFunc("POST /admin/v1/rollback", adminText(s, func(_ *stream, b struct {
		Snapshot string `json:"snapshot"`
	}) (string, error) {
		return s.Sup.Rollback(s.Ctx, rollback.Request{Snapshot: b.Snapshot})
	}))
	mux.HandleFunc("POST /admin/v1/snapshot/list", noArg(func() (string, error) { return s.Sup.SnapshotList(s.Ctx) }))
	mux.HandleFunc("POST /admin/v1/snapshot/diff", adminText(s, func(_ *stream, b struct {
		Ref  string `json:"ref"`
		Ref2 string `json:"ref2"`
	}) (string, error) {
		return s.Sup.SnapshotDiff(s.Ctx, b.Ref, b.Ref2)
	}))
	s.registerVaultRoutes(mux)
	s.registerUIAdminRoutes(mux)
	mux.HandleFunc("/", s.admin(func(r *http.Request, _ *stream) error {
		return fmt.Errorf("没有这个接口：%s %s", r.Method, r.URL.Path)
	}))
	return mux
}

func (s *Server) adminStatus(_ *http.Request, out *stream) error {
	gi := s.Gateway.Info()
	procText := "没有运行中的进程"
	if gi.PID != nil {
		procText = fmt.Sprintf("PID %d，启动于 %s", *gi.PID, localTime(*gi.StartedAt))
	}
	connText := "没有连接（" + procText
	if gi.Connected {
		connText = fmt.Sprintf("已连接（%s，自 %s 起连接", procText, localTime(*gi.ConnectedAt))
	}
	out.linef("gateway：%s；已启动 %d 次，连续意外退出 %d 次）", connText, gi.Starts, gi.Crashes)
	platforms, err := gwCall[struct {
		Platforms []wire.PlatformStatus `json:"platforms"`
	}](s, "platforms.status", struct{}{})
	if err != nil {
		out.line("平台：无法取得（" + err.Error() + "）")
	} else {
		out.line("平台：")
		if len(platforms.Platforms) == 0 {
			out.line("  没有启用的平台")
		}
		for _, p := range platforms.Platforms {
			l := fmt.Sprintf("  %s：%s", p.Name, p.State) + optLocal("，自 ", p.Since) +
				optLocal("；最近断开 ", p.LastDisconnectAt) + optLocal("；最近重连 ", p.LastReconnectAt)
			if p.LastError != nil {
				l += fmt.Sprintf("；最近的错误（%s）：%s", isoLocal(p.LastErrorAt), *p.LastError)
			}
			out.line(l)
		}
	}
	info, err := s.Sup.Status(s.Ctx)
	if err != nil {
		return err
	}
	out.text(StatusText(info, time.Now()))
	s.writeVaultStatus(out)
	s.writeUIStatus(out)
	return nil
}

func StatusText(info *wire.StatusInfo, now time.Time) string {
	var b strings.Builder
	pidLine := "没有运行中的 agent 进程"
	if info.PID != nil {
		uptime := ""
		if t, err := time.Parse(time.RFC3339Nano, *info.StartedAt); err == nil {
			uptime = "，已运行 " + now.Sub(t).Round(time.Second).String()
		}
		pidLine = fmt.Sprintf("%d，启动于 %s%s", *info.PID, isoLocal(info.StartedAt), uptime)
	}
	fmt.Fprintf(&b, "agent：%s%s\n  PID：%s\n  重启次数：%d，crash_window 内意外退出：%d 次\n  会话：%s\n",
		info.State, optWrap("（", info.Reason, "）"), pidLine, info.Restarts, info.CrashesInWindow, orDefault(info.SessionID, "无"))
	if info.ProbationUntil != nil {
		fmt.Fprintf(&b, "  观察期：到 %s 为止\n", isoLocal(info.ProbationUntil))
	}
	fmt.Fprintf(&b, "  runningSnapshot：%s，last-good：%s\n", orDefault(info.RunningSnapshot, "无"), orDefault(info.LastGood, "无"))
	if pa := info.PendingApply; pa != nil {
		fmt.Fprintf(&b, "  待应用：%s（%s）\n", pa.Snapshot, pa.Summary)
	}
	incLine := "无"
	if inc := info.Incident; inc != nil {
		incLine = fmt.Sprintf("%s（%s，已尝试修复 %d 次）", inc.ID, inc.Trigger, inc.Attempts)
	}
	maintLine := "否"
	if m := info.Maintenance; m != nil {
		maintLine = fmt.Sprintf("%s（故障 %s，开始于 %s）", m.Reason, orDefault(m.IncidentID, "无"), isoLocal(&m.Since))
	}
	fmt.Fprintf(&b, "  当前故障：%s\n  维护状态：%s\n", incLine, maintLine)
	if rb := info.Rollback; rb != nil {
		fmt.Fprintf(&b, "  回滚记录：#%d，目标 %s，%s\n", rb.ID, rb.Target, ifElse(rb.Notified, "已通知 agent", "尚未通知 agent"))
	}
	fmt.Fprintf(&b, "控制台：%s\n", ifElse(info.Console, "已启用", "没有启用"))
	return b.String()
}

func (s *Server) adminLogs(r *http.Request, out *stream) error {
	q := r.URL.Query()
	target, f := q.Get("target"), q.Get("follow")
	n, err := lineCount(q.Get("n"))
	if err != nil {
		return err
	}
	if f != "" && f != "0" && f != "1" {
		return badRequest("follow 必须是 0 或 1")
	}
	follow := f == "1"
	var path string
	var writer *proc.LogWriter
	switch {
	case target == "daemon":
		path, writer = s.Paths.DaemonLog, s.DaemonLog
	case target == "gateway":
		path, writer = s.Paths.GatewayLog, s.Gateway.Log()
	case target == "agent":
		path, writer = s.Paths.AgentStderrLog, s.Sup.StderrLog()
	case target == "vault":
		if s.Vault == nil || !s.Vault.Enabled() {
			return badRequest("凭据库未启用")
		}
		if path, writer = s.Paths.VaultLog, s.Vault.Log(); path == "" {
			return badRequest("凭据库日志路径未配置")
		}
		if follow && writer == nil {
			return badRequest("凭据库日志写入器不可用，无法跟随新日志")
		}
	case target == "ui":
		if s.UIRuntime == nil || !s.UIRuntime.Enabled() {
			return badRequest("Web UI 未启用")
		}
		if path, writer = s.Paths.UILog, s.UIRuntime.Log(); path == "" {
			return badRequest("Web UI 日志路径未配置")
		}
		if follow && writer == nil {
			return badRequest("Web UI 日志写入器不可用，无法跟随新日志")
		}
	case strings.HasPrefix(target, "recovery:"):
		id := strings.TrimPrefix(target, "recovery:")
		if !incident.ValidID(id) {
			return badRequest("无效的故障 id %q（格式为 inc-<14 位数字>）", id)
		}
		path, writer = s.Paths.RecoveryLog(id), s.Sup.RecoveryLog(id)
	default:
		return badRequest("日志必须是 daemon、gateway、agent、vault、ui 或 recovery:<故障id>，收到 %q", target)
	}
	var lines []string
	var sub *proc.Subscription
	if follow && writer != nil {
		if lines, sub, err = writer.SubscribeTail(n); err != nil {
			return err
		}
		defer sub.Close()
	} else if lines, err = proc.TailFile(path, n); err != nil {
		return err
	}
	out.lines(lines...)
	if !follow {
		return nil
	}
	if sub == nil {
		out.line("（这个故障现在没有在修复，没有新的日志）")
		return nil
	}
	for {
		l, err := sub.Next(r.Context())
		if err != nil {
			if errors.Is(err, proc.ErrSubscriptionClosed) {
				return nil
			}
			return err
		}
		if out.line(l); out.err != nil {
			return out.err
		}
	}
}

func (s *Server) adminToken(out *stream, body struct {
	TTL string `json:"ttl"`
}) error {
	ttl := s.Config.Gateway.TokenTTL
	if body.TTL != "" {
		d, err := config.ParseDuration(body.TTL)
		if err != nil || d <= 0 {
			return badRequest("ttl %q 不是有效的时长（例如 10m、1h、1d）", body.TTL)
		}
		ttl = d
	}
	res, err := gwCall[struct {
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
	}](s, "admin.createToken", map[string]int64{"ttlMs": ttl.Milliseconds()})
	if err != nil {
		return err
	}
	out.line(res.Token)
	out.linef("有效期 %s，到 %s 为止。在 gateway 能收到消息的任意聊天中发送这段令牌（私聊机器人最可靠），发送者即成为 bearbot 管理员。", ttl, isoLocal(&res.ExpiresAt))
	return nil
}

func (s *Server) adminList(out *stream, _ struct{}) error {
	res, err := gwCall[struct {
		Admins []wire.AdminInfo `json:"admins"`
	}](s, "admin.list", struct{}{})
	if err != nil {
		return err
	}
	writeList(out, res.Admins, "还没有管理员：用 bearbotd admin token 生成令牌", "管理员（%d 个）：", func(a wire.AdminInfo) string {
		return a.Identity + optWrap("（", a.DisplayName, "）") + ifElse(a.Builtin, "  内置，不能撤销", "") +
			"  通知会话串：" + orDefault(a.NotifyThread, "无") + optWrap("  添加者：", a.AddedBy, "") + optLocal("  添加于 ", a.AddedAt)
	})
	return nil
}

func (s *Server) adminRevoke(out *stream, body struct {
	Identity string `json:"identity"`
}) error {
	if body.Identity == "" {
		return badRequest("需要身份，例如 telegram:123456")
	}
	if err := s.Gateway.Call(s.Ctx, "admin.revoke", map[string]string{"identity": body.Identity}, nil); err != nil {
		if ce, ok := errors.AsType[*gateway.CtlError](err); ok {
			return errors.New(ce.Message)
		}
		return err
	}
	out.line("已撤销 " + body.Identity + " 的管理员身份")
	return nil
}

func (s *Server) registerUIAdminRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /admin/v1/ui/approve", adminBody(s, func(out *stream, b struct {
		Token string `json:"token"`
	}) error {
		if s.UIAuth == nil {
			return errors.New("Web UI 未启用")
		}
		info, err := s.UIAuth.ApproveToken(b.Token)
		if err != nil {
			return err
		}
		if info.Purpose == ui.PurposePasskeyRegister {
			out.linef("已批准新设备 Passkey 注册：%s（请在浏览器中点击「创建 Passkey」完成绑定）", info.DeviceName)
		} else {
			out.linef("已批准浏览器登录：%s", info.DeviceName)
		}
		return nil
	}))
	mux.HandleFunc("POST /admin/v1/ui/passkey/list", adminBody(s, func(out *stream, _ struct{}) error {
		if s.UIAuth == nil {
			return errors.New("Web UI 未启用")
		}
		list, err := s.UIAuth.ListPasskeys()
		if err != nil {
			return err
		}
		writeList(out, list, "还没有已注册的 Passkey 设备", "已注册 Passkey（%d 个）：", func(r ui.PasskeyRecord) string {
			return fmt.Sprintf("%s  %s  创建于 %s  最近使用 %s",
				r.KeyID, r.Name, localTime(time.UnixMilli(r.CreatedAt)), localTime(time.UnixMilli(r.LastUsedAt)))
		})
		return nil
	}))
	mux.HandleFunc("POST /admin/v1/ui/passkey/revoke", adminBody(s, func(out *stream, b struct {
		ID string `json:"id"`
	}) error {
		if s.UIAuth == nil {
			return errors.New("Web UI 未启用")
		}
		name, err := s.UIAuth.RevokePasskey(b.ID)
		if err != nil {
			return err
		}
		out.linef("已撤销 Passkey %s（%s），关联的活跃会话将立即失效", b.ID, name)
		return nil
	}))
}

func (s *Server) writeUIStatus(out *stream) {
	if s.UIRuntime == nil || !s.UIRuntime.Enabled() {
		out.line("Web UI：未启用")
		return
	}
	info := s.UIRuntime.Info()
	procText := "未运行"
	if info.Running {
		procText = "运行中"
		if info.PID != nil {
			started := ""
			if info.StartedAt != nil {
				started = "，启动于 " + localTime(*info.StartedAt)
			}
			procText += fmt.Sprintf("（PID %d%s）", *info.PID, started)
		}
	}
	mode := "Passkey + CLI 注册审批"
	if !info.Passkey {
		mode = "仅 CLI 一次性令牌"
	}
	out.lines(
		"Web UI：已启用",
		"  进程："+procText,
		fmt.Sprintf("  监听地址：%s，访问地址：%s/ui", info.Listen, info.BaseURL),
		"  认证模式："+mode,
	)
	if s.UIAuth != nil {
		if cfg, err := s.UIAuth.Config(); err == nil {
			out.linef("  已注册 Passkey：%d 个", cfg.PasskeyCount)
		}
	}
}
