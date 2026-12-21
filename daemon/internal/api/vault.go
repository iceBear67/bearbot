package api

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"bearbot/daemon/internal/vault"
)

// vaultManager returns the credential manager of the enabled vault runtime.
// Every vault endpoint fails with 凭据库未启用 when the vault is disabled or
// its manager has not been initialized (VAULT_DESIGN 5.2, 5.3).
func (s *Server) vaultManager() (*vault.Manager, error) {
	if s.Vault == nil || !s.Vault.Enabled() {
		return nil, errors.New("凭据库未启用")
	}
	m := s.Vault.Manager()
	if m == nil {
		return nil, errors.New("凭据库未启用")
	}
	return m, nil
}

// writeVaultChange writes the committed snapshot version and whether the vault
// process confirmed the new snapshot (VAULT_DESIGN 5.2).
func writeVaultChange(out *stream, action, name string, res vault.ChangeResult) {
	out.line(fmt.Sprintf("%s %q，快照版本 %d", action, name, res.Version))
	switch {
	case res.SyncErr != nil:
		out.line(fmt.Sprintf("尚未同步到 vault：%s", res.SyncErr.Error()))
	case res.Synced:
		out.line(fmt.Sprintf("vault 已同步确认快照版本 %d", res.Version))
	default:
		out.line("尚未同步到 vault")
	}
}

// credentialConditions formats the matching conditions of a credential for
// get and list output (VAULT_DESIGN 5.1, 5.3).
func credentialConditions(c vault.Credential) (hosts, paths, placements, httpText string) {
	hosts = "所有主机"
	if len(c.Hosts) > 0 {
		hosts = strings.Join(c.Hosts, "、")
	}
	paths = "所有路径"
	if len(c.PathPrefixes) > 0 {
		paths = strings.Join(c.PathPrefixes, "、")
	}
	placements = "全部位置"
	if len(c.Placements) > 0 {
		placements = strings.Join(c.Placements, "、")
	}
	httpText = "否"
	if c.ApplyToHTTP {
		httpText = "是"
	}
	return hosts, paths, placements, httpText
}

// vaultUpdateBody is the request of POST /admin/v1/vault/update. Nil pointers
// mean the field was omitted or null, keeping the current credential value;
// arrays, including empty arrays, replace the list (VAULT_DESIGN 5.3).
type vaultUpdateBody struct {
	Name         string    `json:"name"`
	Hosts        *[]string `json:"hosts"`
	PathPrefixes *[]string `json:"pathPrefixes"`
	Placements   *[]string `json:"placements"`
	ApplyToHTTP  *bool     `json:"applyToHttp"`
}

// resolved merges the request into cur.
func (b vaultUpdateBody) resolved(cur vault.Credential) (hosts, pathPrefixes, placements []string, applyToHTTP bool) {
	hosts = cur.Hosts
	if b.Hosts != nil {
		hosts = *b.Hosts
	}
	pathPrefixes = cur.PathPrefixes
	if b.PathPrefixes != nil {
		pathPrefixes = *b.PathPrefixes
	}
	placements = cur.Placements
	if b.Placements != nil {
		placements = *b.Placements
	}
	applyToHTTP = cur.ApplyToHTTP
	if b.ApplyToHTTP != nil {
		applyToHTTP = *b.ApplyToHTTP
	}
	return hosts, pathPrefixes, placements, applyToHTTP
}

func (s *Server) adminVaultEnabled(_ *http.Request, _ *stream) error {
	_, err := s.vaultManager()
	return err
}

func (s *Server) adminVaultAdd(r *http.Request, out *stream) error {
	var body struct {
		Name         string   `json:"name"`
		Secret       string   `json:"secret"`
		Hosts        []string `json:"hosts"`
		PathPrefixes []string `json:"pathPrefixes"`
		Placements   []string `json:"placements"`
		ApplyToHTTP  bool     `json:"applyToHttp"`
	}
	if err := decode(r.Body, &body); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if body.Name == "" {
		return badRequest("缺少凭据名称")
	}
	res, err := m.Add(body.Name, body.Secret, body.Hosts, body.PathPrefixes, body.Placements, body.ApplyToHTTP)
	if err != nil {
		return err
	}
	writeVaultChange(out, "已添加凭据", body.Name, res)
	return nil
}

func (s *Server) adminVaultUpdate(r *http.Request, out *stream) error {
	var body vaultUpdateBody
	if err := decode(r.Body, &body); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if body.Name == "" {
		return badRequest("缺少凭据名称")
	}
	cur, err := m.Get(body.Name, false)
	if err != nil {
		return err
	}
	hosts, pathPrefixes, placements, applyToHTTP := body.resolved(cur)
	res, err := m.Update(body.Name, hosts, pathPrefixes, placements, applyToHTTP)
	if err != nil {
		return err
	}
	writeVaultChange(out, "已更新凭据", body.Name, res)
	return nil
}

func (s *Server) adminVaultRotate(r *http.Request, out *stream) error {
	var body struct {
		Name   string `json:"name"`
		Secret string `json:"secret"`
	}
	if err := decode(r.Body, &body); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if body.Name == "" {
		return badRequest("缺少凭据名称")
	}
	res, err := m.Rotate(body.Name, body.Secret)
	if err != nil {
		return err
	}
	writeVaultChange(out, "已轮换凭据", body.Name, res)
	return nil
}

func (s *Server) adminVaultGet(r *http.Request, out *stream) error {
	var body struct {
		Name   string `json:"name"`
		Reveal bool   `json:"reveal"`
	}
	if err := decode(r.Body, &body); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if body.Name == "" {
		return badRequest("缺少凭据名称")
	}
	cred, err := m.Get(body.Name, body.Reveal)
	if err != nil {
		return err
	}
	hosts, paths, placements, httpText := credentialConditions(cred)
	out.line("名称：" + cred.Name)
	out.line("占位令牌：" + cred.Dummy)
	out.line("主机后缀：" + hosts)
	out.line("路径前缀：" + paths)
	out.line("替换位置：" + placements)
	out.line("允许明文 HTTP：" + httpText)
	out.line("更新时间：" + localTime(cred.UpdatedAt))
	if body.Reveal {
		out.line("真实凭据：" + cred.Secret)
	}
	return nil
}

func (s *Server) adminVaultList(r *http.Request, out *stream) error {
	if err := decode(r.Body, &struct{}{}); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	creds := m.List()
	if len(creds) == 0 {
		out.line("还没有凭据")
		return nil
	}
	out.line(fmt.Sprintf("凭据（%d 个）：", len(creds)))
	for _, cred := range creds {
		hosts, paths, placements, httpText := credentialConditions(cred)
		out.line(fmt.Sprintf("  %s：占位令牌 %s；主机后缀：%s；路径前缀：%s；替换位置：%s；允许明文 HTTP：%s；更新时间：%s",
			cred.Name, cred.Dummy, hosts, paths, placements, httpText, localTime(cred.UpdatedAt)))
	}
	return nil
}

func (s *Server) adminVaultRemove(r *http.Request, out *stream) error {
	var body struct {
		Name string `json:"name"`
	}
	if err := decode(r.Body, &body); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if body.Name == "" {
		return badRequest("缺少凭据名称")
	}
	res, err := m.Remove(body.Name)
	if err != nil {
		return err
	}
	writeVaultChange(out, "已删除凭据", body.Name, res)
	return nil
}

func (s *Server) adminVaultHosts(r *http.Request, out *stream) error {
	if err := decode(r.Body, &struct{}{}); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	hosts, err := m.Hosts()
	if err != nil {
		return err
	}
	if len(hosts) == 0 {
		out.line("还没有主机记录")
		return nil
	}
	out.line(fmt.Sprintf("已审计主机（%d 个）：", len(hosts)))
	for _, host := range hosts {
		out.line("  " + host)
	}
	return nil
}

func (s *Server) adminVaultClearHosts(r *http.Request, out *stream) error {
	if err := decode(r.Body, &struct{}{}); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	if err := m.ClearHosts(); err != nil {
		return err
	}
	out.line("已清空主机审计记录，并通知 vault 清空上报状态")
	return nil
}

// vaultStatusLines formats the vault process state, snapshot sync state and
// host audit state for `bearbotd status` and `bearbotd vault status`
// (VAULT_DESIGN 5.2, 5.3, 6.6, 8.2). st is nil while the manager is not ready.
func vaultStatusLines(info vault.RuntimeInfo, st *vault.Status) []string {
	lines := []string{"凭据库：已启用"}
	procText := "未运行"
	if info.Running {
		procText = "运行中"
		if info.PID != nil {
			procText += fmt.Sprintf("（PID %d", *info.PID)
			if info.StartedAt != nil {
				procText += "，启动于 " + localTime(*info.StartedAt)
			}
			procText += "）"
		}
	}
	lines = append(lines, "  vault 进程："+procText)
	exitText := "无"
	if info.LastExit != "" {
		exitText = info.LastExit
	}
	lines = append(lines, fmt.Sprintf("  启动次数：%d，重启次数：%d；最近退出：%s", info.Starts, info.Restarts, exitText))
	readyText, connText := "否", "未连接"
	if info.Ready {
		readyText = "是"
	}
	if info.Connected {
		connText = "已连接"
	}
	lines = append(lines, fmt.Sprintf("  vault 就绪：%s，控制连接：%s", readyText, connText))
	if st == nil {
		lines = append(lines, "  凭据管理器尚未就绪")
		return lines
	}
	syncText := "尚未同步"
	if st.Synced {
		syncText = "已同步"
	}
	lines = append(lines, fmt.Sprintf("  凭据版本：%d，vault 已确认版本：%d，%s", st.Version, st.VaultVersion, syncText))
	if st.LastSyncError != "" {
		lines = append(lines, "  最近同步错误："+st.LastSyncError)
	}
	auditText := "已暂停上报"
	if st.Audit.Accepting {
		auditText = "接受上报"
	}
	if st.Audit.RetryScheduled {
		auditText += "，已安排重试"
	}
	if st.Audit.LastCleanupError != "" {
		auditText += "；最近清理错误：" + st.Audit.LastCleanupError
	}
	lines = append(lines, "  主机审计："+auditText)
	return lines
}

func (s *Server) adminVaultStatus(r *http.Request, out *stream) error {
	if err := decode(r.Body, &struct{}{}); err != nil {
		return err
	}
	m, err := s.vaultManager()
	if err != nil {
		return err
	}
	info := s.Vault.Info()
	st := m.Status()
	for _, line := range vaultStatusLines(info, &st) {
		out.line(line)
	}
	return nil
}

// writeVaultStatus appends the credential vault section to `bearbotd status`
// without changing the existing lines (VAULT_DESIGN 5.3, 8.2).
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
	for _, line := range vaultStatusLines(info, st) {
		out.line(line)
	}
}
