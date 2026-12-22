package api

import (
	"cmp"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"bearbot/daemon/internal/vault"
)

func (s *Server) vaultManager() (*vault.Manager, error) {
	if s.Vault != nil && s.Vault.Enabled() {
		if m := s.Vault.Manager(); m != nil {
			return m, nil
		}
	}
	return nil, errors.New("凭据库未启用")
}

type vaultName struct {
	Name string `json:"name"`
}

func (n vaultName) credName() string { return n.Name }

type vaultUpdateBody struct {
	vaultName
	Hosts         *[]string `json:"hosts"`
	PathPrefixes  *[]string `json:"pathPrefixes"`
	Placements    *[]string `json:"placements"`
	ApplyToHTTP   *bool     `json:"applyToHttp"`
	CleanResponse *bool     `json:"cleanResponse"`
}

func adminVault[T any](s *Server, h func(*vault.Manager, *stream, T) error) http.HandlerFunc {
	return adminBody(s, func(out *stream, body T) error {
		m, err := s.vaultManager()
		if err != nil {
			return err
		}
		return h(m, out, body)
	})
}

func vaultChange[T interface{ credName() string }](s *Server, action string, fn func(*vault.Manager, T) (vault.ChangeResult, error)) http.HandlerFunc {
	return adminVault(s, func(m *vault.Manager, out *stream, b T) error {
		name := b.credName()
		if name == "" {
			return badRequest("缺少凭据名称")
		}
		res, err := fn(m, b)
		if err != nil {
			return err
		}
		out.linef("%s %q，快照版本 %d", action, name, res.Version)
		switch {
		case res.SyncErr != nil:
			out.line("尚未同步到 vault：" + res.SyncErr.Error())
		case res.Synced:
			out.linef("vault 已同步确认快照版本 %d", res.Version)
		default:
			out.line("尚未同步到 vault")
		}
		s.publishVaultEvent("sync", map[string]any{"version": res.Version, "synced": res.Synced})
		return nil
	})
}

func joinOr(xs []string, fallback string) string {
	if len(xs) == 0 {
		return fallback
	}
	return strings.Join(xs, "、")
}

func credentialConditions(c vault.Credential) (hosts, paths, placements, httpText string) {
	return joinOr(c.Hosts, "所有主机"), joinOr(c.PathPrefixes, "所有路径"), joinOr(c.Placements, "全部位置"), ifElse(c.ApplyToHTTP, "是", "否")
}

func (s *Server) registerVaultRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /admin/v1/vault/enabled", s.admin(func(_ *http.Request, _ *stream) error { _, err := s.vaultManager(); return err }))
	mux.HandleFunc("POST /admin/v1/vault/add", vaultChange(s, "已添加凭据", func(m *vault.Manager, b struct {
		vaultName
		Secret       string   `json:"secret"`
		Hosts         []string `json:"hosts"`
		PathPrefixes  []string `json:"pathPrefixes"`
		Placements    []string `json:"placements"`
		ApplyToHTTP   bool     `json:"applyToHttp"`
		CleanResponse bool     `json:"cleanResponse"`
	}) (vault.ChangeResult, error) {
		return m.AddWithOptions(b.Name, b.Secret, b.Hosts, b.PathPrefixes, b.Placements, b.ApplyToHTTP, b.CleanResponse)
	}))
	mux.HandleFunc("POST /admin/v1/vault/update", vaultChange(s, "已更新凭据", func(m *vault.Manager, b vaultUpdateBody) (vault.ChangeResult, error) {
		return m.UpdateFieldsWithOptions(b.Name, b.Hosts, b.PathPrefixes, b.Placements, b.ApplyToHTTP, b.CleanResponse)
	}))
	mux.HandleFunc("POST /admin/v1/vault/rotate", vaultChange(s, "已轮换凭据", func(m *vault.Manager, b struct {
		vaultName
		Secret string `json:"secret"`
	}) (vault.ChangeResult, error) {
		return m.Rotate(b.Name, b.Secret)
	}))
	mux.HandleFunc("POST /admin/v1/vault/remove", vaultChange(s, "已删除凭据", func(m *vault.Manager, b vaultName) (vault.ChangeResult, error) { return m.Remove(b.Name) }))
	mux.HandleFunc("POST /admin/v1/vault/get", adminVault(s, func(m *vault.Manager, out *stream, b struct {
		vaultName
		Reveal bool `json:"reveal"`
	}) error {
		if b.Name == "" {
			return badRequest("缺少凭据名称")
		}
		cred, err := m.Get(b.Name, b.Reveal)
		if err != nil {
			return err
		}
		hosts, paths, placements, httpText := credentialConditions(cred)
		out.lines("名称："+cred.Name, "占位令牌："+cred.Dummy, "主机后缀："+hosts, "路径前缀："+paths,
			"替换位置："+placements, "允许明文 HTTP："+httpText, "更新时间："+localTime(cred.UpdatedAt))
		if b.Reveal {
			out.line("真实凭据：" + cred.Secret)
		}
		return nil
	}))
	mux.HandleFunc("POST /admin/v1/vault/list", adminVault(s, func(m *vault.Manager, out *stream, _ struct{}) error {
		writeList(out, m.List(), "还没有凭据", "凭据（%d 个）：", func(c vault.Credential) string {
			hosts, paths, placements, httpText := credentialConditions(c)
			return fmt.Sprintf("%s：占位令牌 %s；主机后缀：%s；路径前缀：%s；替换位置：%s；允许明文 HTTP：%s；更新时间：%s",
				c.Name, c.Dummy, hosts, paths, placements, httpText, localTime(c.UpdatedAt))
		})
		return nil
	}))
	mux.HandleFunc("GET /admin/v1/vault/status", adminVault(s, func(m *vault.Manager, out *stream, _ struct{}) error {
		st := m.Status()
		out.lines(vaultStatusLines(s.Vault.Info(), &st)...)
		return nil
	}))
	mux.HandleFunc("GET /admin/v1/vault/hosts", adminVault(s, func(m *vault.Manager, out *stream, _ struct{}) error {
		hosts, err := m.Hosts()
		if err != nil {
			return err
		}
		writeList(out, hosts, "还没有主机记录", "已审计主机（%d 个）：", func(h string) string { return h })
		return nil
	}))
	mux.HandleFunc("POST /admin/v1/vault/hosts/clear", adminVault(s, func(m *vault.Manager, out *stream, _ struct{}) error {
		err := m.ClearHosts()
		if err == nil {
			out.line("已清空主机审计记录，并通知 vault 清空上报状态")
			s.publishVaultEvent("audit_hosts", map[string]any{"cleared": true})
		}
		return err
	}))
}

func vaultStatusLines(info vault.RuntimeInfo, st *vault.Status) []string {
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
	lines := []string{
		"凭据库：已启用",
		"  vault 进程：" + procText,
		fmt.Sprintf("  启动次数：%d，重启次数：%d；最近退出：%s", info.Starts, info.Restarts, cmp.Or(info.LastExit, "无")),
		fmt.Sprintf("  vault 就绪：%s，控制连接：%s", ifElse(info.Ready, "是", "否"), ifElse(info.Connected, "已连接", "未连接")),
	}
	if st == nil {
		return append(lines, "  凭据管理器尚未就绪")
	}
	lines = append(lines, fmt.Sprintf("  凭据版本：%d，vault 已确认版本：%d，%s", st.Version, st.VaultVersion, ifElse(st.Synced, "已同步", "尚未同步")))
	if st.LastSyncError != "" {
		lines = append(lines, "  最近同步错误："+st.LastSyncError)
	}
	audit := ifElse(st.Audit.Accepting, "接受上报", "已暂停上报") + ifElse(st.Audit.RetryScheduled, "，已安排重试", "") +
		ifElse(st.Audit.LastCleanupError != "", "；最近清理错误："+st.Audit.LastCleanupError, "")
	return append(lines, "  主机审计："+audit)
}

func (s *Server) writeVaultStatus(out *stream) {
	if s.Vault == nil {
		out.line("凭据库：不可用（运行时未初始化）")
		return
	}
	info := s.Vault.Info()
	if !info.Enabled {
		out.line("凭据库：未启用")
		return
	}
	var st *vault.Status
	if m := s.Vault.Manager(); m != nil {
		status := m.Status()
		st = &status
	}
	out.lines(vaultStatusLines(info, st)...)
}
