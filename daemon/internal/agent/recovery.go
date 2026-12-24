package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
)

var recoveryOverrideFiles = []string{"settings.json", "models.json", "auth.json"}

const recoveryStderrTailLines = 200

func PrepareRecoveryProfile(p layout.Paths, u *layout.Users) error {
	if _, err := layout.EnsureDir(layout.DirSpec{Path: filepath.Dir(p.RecoveryAgentDir), Owner: layout.OwnerRoot, Mode: 0o755}, u); err != nil {
		return err
	}
	if err := os.RemoveAll(p.RecoveryAgentDir); err != nil {
		return fmt.Errorf("清空 %s 失败：%w", p.RecoveryAgentDir, err)
	}
	if _, err := layout.EnsureDir(layout.DirSpec{Path: p.RecoveryAgentDir, Owner: layout.OwnerBearbot, Mode: 0o700}, u); err != nil {
		return err
	}
	copyInto := func(src, name string, strict bool) error {
		info, err := os.Stat(src)
		if errors.Is(err, os.ErrNotExist) && strict {
			return nil
		}
		if err != nil {
			return fmt.Errorf("读取 %s 失败：%w", src, err)
		}
		if !info.Mode().IsRegular() {
			if strict {
				return fmt.Errorf("%s 不是普通文件", src)
			}
			return nil
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return fmt.Errorf("读取 %s 失败：%w", src, err)
		}
		dst := filepath.Join(p.RecoveryAgentDir, name)
		if err := os.Remove(dst); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("替换 %s 失败：%w", dst, err)
		}
		return layout.WriteNewFile(dst, data, 0o600, layout.OwnerBearbot, u)
	}
	entries, err := os.ReadDir(p.RecoveryProfileTemplate)
	if err != nil {
		return fmt.Errorf("读取 recovery profile 模板 %s 失败：%w", p.RecoveryProfileTemplate, err)
	}
	for _, e := range entries {
		if err := copyInto(filepath.Join(p.RecoveryProfileTemplate, e.Name()), e.Name(), false); err != nil {
			return err
		}
	}
	for _, name := range recoveryOverrideFiles {
		if err := copyInto(filepath.Join(p.RecoveryOverrideDir, name), name, true); err != nil {
			return err
		}
	}
	return nil
}

func RemoveRecoveryProfile(p layout.Paths) error {
	if err := os.RemoveAll(p.RecoveryAgentDir); err != nil {
		return fmt.Errorf("删除 recovery profile %s 失败：%w", p.RecoveryAgentDir, err)
	}
	return nil
}

func recoveryProvider(p layout.Paths) (string, error) {
	path := filepath.Join(p.RecoveryAgentDir, "settings.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("recovery profile 中没有 settings.json（模板 %s 与覆盖目录 %s 中都没有）", p.RecoveryProfileTemplate, p.RecoveryOverrideDir)
	}
	if err != nil {
		return "", fmt.Errorf("读取 %s 失败：%w", path, err)
	}
	var settings struct {
		DefaultProvider string `json:"defaultProvider"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		return "", fmt.Errorf("recovery profile 的 settings.json 不是有效的 JSON：%w", err)
	}
	if settings.DefaultProvider == "" {
		return "", errors.New("recovery profile 的 settings.json 中没有 defaultProvider")
	}
	return settings.DefaultProvider, nil
}

func checkRecoveryCredentials(ctx context.Context, p layout.Paths, u *layout.Users, cfg *config.Config, node, incidentID string) error {
	provider, err := recoveryProvider(p)
	if err != nil {
		return err
	}
	res, err := proc.Run(ctx, u.RunSpec(u.Bearbot, node, []string{p.PiBin, "auth", "check", "--provider", provider, "--json"},
		p.RecoveryEnv(cfg, incidentID), p.RecoveryCwd(), cfg.Agent.StartTimeout))
	if err != nil {
		return fmt.Errorf("检查 recovery 的凭据失败：%w", err)
	}
	if res.OK() {
		return nil
	}
	if res.TimedOut {
		return fmt.Errorf("检查 recovery 的凭据超过 %s 没有结束", cfg.Agent.StartTimeout)
	}
	var answer struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if json.Unmarshal(res.Stdout, &answer) == nil && answer.Status != "" {
		return fmt.Errorf("没有 %s 的可用凭据（%s：%s）：auth.json、[recovery.env] 与 models.json 都没有提供", provider, answer.Status, answer.Reason)
	}
	return fmt.Errorf("检查 recovery 的凭据失败：%w", res.Err())
}

type recoveryTurnEnd struct {
	Aborted                  bool
	StopReason, ErrorMessage string
}

func (t recoveryTurnEnd) failed() bool { return !t.Aborted && t.StopReason == "error" }

type recoveryProcess struct {
	incidentID string
	cfg        *config.Config
	logw       *proc.LogWriter
	logger     *slog.Logger
	onEventFn  func(pirpc.Event)
	p          *proc.Process
	rpc        *pirpc.Client
	stderr     *proc.Ring
	mu         sync.Mutex
	assistant  *pirpc.AssistantEnd
	turns      chan recoveryTurnEnd
}

func startRecoveryProcess(ctx context.Context, paths layout.Paths, users *layout.Users, cfg *config.Config, node, incidentID string, logw *proc.LogWriter, logger *slog.Logger, onEvent func(pirpc.Event)) (*recoveryProcess, error) {
	rp := &recoveryProcess{
		incidentID: incidentID,
		cfg:        cfg,
		logw:       logw,
		logger:     logger,
		onEventFn:  onEvent,
		stderr:     proc.NewRing(recoveryStderrTailLines),
		turns:      make(chan recoveryTurnEnd, 16),
	}
	fmt.Fprintf(logw, "=== recovery 进程启动于 %s（故障 %s） ===\n", time.Now().Format(time.RFC3339), incidentID)
	p, err := proc.Start(proc.Spec{
		Path: node, Args: append([]string{paths.PiBin}, paths.RecoveryArgs(incidentID)...),
		Env: paths.RecoveryEnv(cfg, incidentID), Dir: paths.RecoveryCwd(),
		Credential: users.Credential(users.Bearbot), StdinPipe: true, Stderr: io.MultiWriter(logw, rp.stderr),
	})
	if err != nil {
		return nil, fmt.Errorf("启动 recovery 进程失败：%w", err)
	}
	rp.p = p
	rp.rpc = pirpc.New(p.Stdin, p.Stdout, pirpc.Options{OnEvent: rp.onEvent, IDPrefix: "recovery-"})
	go func() { <-p.Done(); rp.rpc.Close() }()
	if _, err := rp.rpc.Boot(ctx, cfg.Agent.StartTimeout); err != nil {
		reason := fmt.Sprintf("recovery 进程没有在 %s 内响应 get_state：%v", cfg.Agent.StartTimeout, err)
		if p.Exited() {
			reason = fmt.Sprintf("recovery 进程在启动完成前退出（%s）", p.Exit())
		}
		stopErr := rp.close()
		if tail := strings.Join(rp.stderr.Lines(30), "\n"); tail != "" {
			reason += "\nstderr 最后的内容：\n" + tail
		}
		return nil, errors.Join(errors.New(reason), stopErr)
	}
	return rp, nil
}

func (rp *recoveryProcess) onEvent(ev pirpc.Event) {
	if ev.Type == "message_end" || ev.Type == "tool_execution_start" || ev.Type == "tool_execution_end" || ev.RPCLogged() {
		if _, err := rp.logw.Write(append(ev.LogRecord(), '\n')); err != nil {
			rp.logger.Error("write recovery log", "err", err)
		}
	}
	if rp.onEventFn != nil {
		rp.onEventFn(ev)
	}
	var settled *recoveryTurnEnd
	rp.mu.Lock()
	if end, ok := ev.AssistantMessageEnd(); ok {
		rp.assistant = &end
	} else if ev.Type == "agent_start" {
		rp.assistant = nil
	}
	if aborted, ok := ev.AgentSettled(); ok {
		end := recoveryTurnEnd{Aborted: aborted}
		if rp.assistant != nil {
			end.StopReason, end.ErrorMessage = rp.assistant.StopReason, rp.assistant.ErrorMessage
		}
		rp.assistant = nil
		settled = &end
	}
	rp.mu.Unlock()
	if settled != nil {
		select {
		case rp.turns <- *settled:
		default:
			rp.logger.Warn("recovery turn results are not consumed", "incident", rp.incidentID)
		}
	}
	if r, ok := ev.UIRequest(); ok {
		rp.logger.Info("recovery extension UI request", "method", r.Method, "message", r.Message, "autoCancelled", ev.AutoCancelled)
	}
}

func (rp *recoveryProcess) prompt(ctx context.Context, text string) error {
	fmt.Fprintf(rp.logw, "=== daemon 发送提示（%d 字符） ===\n%s\n=== 提示结束 ===\n", len([]rune(text)), text)
	callCtx, cancel := context.WithTimeout(ctx, rp.cfg.Agent.RPCTimeout)
	defer cancel()
	disposition, err := rp.rpc.Prompt(callCtx, text)
	if err != nil {
		return err
	}
	if disposition != "started" {
		return fmt.Errorf("pi 没有开始处理提示（disposition %s）", disposition)
	}
	return nil
}

func (rp *recoveryProcess) steer(ctx context.Context, text string) error {
	fmt.Fprintf(rp.logw, "=== daemon 发送 steer（%d 字符） ===\n%s\n=== steer 结束 ===\n", len([]rune(text)), text)
	callCtx, cancel := context.WithTimeout(ctx, rp.cfg.Agent.RPCTimeout)
	defer cancel()
	_, err := rp.rpc.Steer(callCtx, text)
	return err
}

func (rp *recoveryProcess) abort(ctx context.Context) error {
	callCtx, cancel := context.WithTimeout(ctx, rp.cfg.Agent.RPCTimeout)
	defer cancel()
	return rp.rpc.Abort(callCtx)
}

func (rp *recoveryProcess) close() error {
	if rp.p.Exited() {
		rp.rpc.Close()
		return nil
	}
	err := rp.p.Stop(rp.cfg.Daemon.TermGrace)
	rp.rpc.Close()
	fmt.Fprintf(rp.logw, "=== recovery 进程已停止（%s） ===\n", rp.p.Exit())
	return err
}
