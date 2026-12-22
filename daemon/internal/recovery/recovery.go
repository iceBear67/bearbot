package recovery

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

var OverrideFiles = []string{"settings.json", "models.json", "auth.json"}

func PrepareProfile(p layout.Paths, u *layout.Users) error {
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
	for _, name := range OverrideFiles {
		if err := copyInto(filepath.Join(p.RecoveryOverrideDir, name), name, true); err != nil {
			return err
		}
	}
	return nil
}

func RemoveProfile(p layout.Paths) error {
	if err := os.RemoveAll(p.RecoveryAgentDir); err != nil {
		return fmt.Errorf("删除 recovery profile %s 失败：%w", p.RecoveryAgentDir, err)
	}
	return nil
}

func Provider(p layout.Paths) (string, error) {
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

func CheckCredentials(ctx context.Context, p layout.Paths, u *layout.Users, cfg *config.Config, node, incidentID string) error {
	provider, err := Provider(p)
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

type TurnEnd struct {
	Aborted                  bool
	StopReason, ErrorMessage string
}

func (t TurnEnd) Failed() bool { return !t.Aborted && t.StopReason == "error" }

type Options struct {
	Paths            layout.Paths
	Users            *layout.Users
	Config           *config.Config
	Node, IncidentID string
	Log              *proc.LogWriter
	Logger           *slog.Logger
	OnEvent          func(pirpc.Event)
}

type Process struct {
	opts      Options
	p         *proc.Process
	rpc       *pirpc.Client
	stderr    *proc.Ring
	mu        sync.Mutex
	assistant *pirpc.AssistantEnd
	turns     chan TurnEnd
}

const StderrTailLines = 200

func Start(ctx context.Context, opts Options) (*Process, error) {
	rp := &Process{opts: opts, stderr: proc.NewRing(StderrTailLines), turns: make(chan TurnEnd, 16)}
	fmt.Fprintf(opts.Log, "=== recovery 进程启动于 %s（故障 %s） ===\n", time.Now().Format(time.RFC3339), opts.IncidentID)
	p, err := proc.Start(proc.Spec{
		Path: opts.Node, Args: append([]string{opts.Paths.PiBin}, opts.Paths.RecoveryArgs(opts.IncidentID)...),
		Env: opts.Paths.RecoveryEnv(opts.Config, opts.IncidentID), Dir: opts.Paths.RecoveryCwd(),
		Credential: opts.Users.Credential(opts.Users.Bearbot), StdinPipe: true, Stderr: io.MultiWriter(opts.Log, rp.stderr),
	})
	if err != nil {
		return nil, fmt.Errorf("启动 recovery 进程失败：%w", err)
	}
	rp.p = p
	rp.rpc = pirpc.New(p.Stdin, p.Stdout, pirpc.Options{OnEvent: rp.onEvent, IDPrefix: "recovery-"})
	go func() { <-p.Done(); rp.rpc.Close() }()
	callCtx, cancel := context.WithTimeout(ctx, opts.Config.Agent.StartTimeout)
	defer cancel()
	if _, err := rp.rpc.GetState(callCtx, "boot"); err != nil {
		reason := fmt.Sprintf("recovery 进程没有在 %s 内响应 get_state：%v", opts.Config.Agent.StartTimeout, err)
		if p.Exited() {
			reason = fmt.Sprintf("recovery 进程在启动完成前退出（%s）", p.Exit())
		}
		stopErr := rp.Close()
		if tail := strings.Join(rp.StderrTail(30), "\n"); tail != "" {
			reason += "\nstderr 最后的内容：\n" + tail
		}
		return nil, errors.Join(errors.New(reason), stopErr)
	}
	return rp, nil
}

func (rp *Process) onEvent(ev pirpc.Event) {
	if ev.Type == "message_end" || ev.Type == "tool_execution_start" || ev.Type == "tool_execution_end" || ev.RPCLogged() {
		if _, err := rp.opts.Log.Write(append(ev.LogRecord(), '\n')); err != nil {
			rp.opts.Logger.Error("write recovery log", "err", err)
		}
	}
	if rp.opts.OnEvent != nil {
		rp.opts.OnEvent(ev)
	}
	var settled *TurnEnd
	rp.mu.Lock()
	if end, ok := ev.AssistantMessageEnd(); ok {
		rp.assistant = &end
	} else if ev.Type == "agent_start" {
		rp.assistant = nil
	}
	if aborted, ok := ev.AgentSettled(); ok {
		end := TurnEnd{Aborted: aborted}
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
			rp.opts.Logger.Warn("recovery turn results are not consumed", "incident", rp.opts.IncidentID)
		}
	}
	if r, ok := ev.UIRequest(); ok {
		rp.opts.Logger.Info("recovery extension UI request", "method", r.Method, "message", r.Message, "autoCancelled", ev.AutoCancelled)
	}
}

func (rp *Process) IncidentID() string        { return rp.opts.IncidentID }
func (rp *Process) PID() int                  { return rp.p.PID() }
func (rp *Process) Done() <-chan struct{}     { return rp.p.Done() }
func (rp *Process) Exit() proc.ExitStatus     { return rp.p.Exit() }
func (rp *Process) Turns() <-chan TurnEnd     { return rp.turns }
func (rp *Process) StderrTail(n int) []string { return rp.stderr.Lines(n) }

func (rp *Process) Prompt(ctx context.Context, text string) error {
	fmt.Fprintf(rp.opts.Log, "=== daemon 发送提示（%d 字符） ===\n%s\n=== 提示结束 ===\n", len([]rune(text)), text)
	callCtx, cancel := context.WithTimeout(ctx, rp.opts.Config.Agent.RPCTimeout)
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

func (rp *Process) Steer(ctx context.Context, text string) error {
	fmt.Fprintf(rp.opts.Log, "=== daemon 发送 steer（%d 字符） ===\n%s\n=== steer 结束 ===\n", len([]rune(text)), text)
	callCtx, cancel := context.WithTimeout(ctx, rp.opts.Config.Agent.RPCTimeout)
	defer cancel()
	_, err := rp.rpc.Steer(callCtx, text)
	return err
}

func (rp *Process) Exited() bool { return rp.p.Exited() }

func (rp *Process) Abort(ctx context.Context) error {
	callCtx, cancel := context.WithTimeout(ctx, rp.opts.Config.Agent.RPCTimeout)
	defer cancel()
	return rp.rpc.Abort(callCtx)
}

func (rp *Process) Close() error {
	if rp.p.Exited() {
		rp.rpc.Close()
		return nil
	}
	err := rp.p.Stop(rp.opts.Config.Daemon.TermGrace)
	rp.rpc.Close()
	fmt.Fprintf(rp.opts.Log, "=== recovery 进程已停止（%s） ===\n", rp.p.Exit())
	return err
}
