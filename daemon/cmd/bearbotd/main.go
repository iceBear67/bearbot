package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/api"
	"bearbot/daemon/internal/cli"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/recovery"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/subagent"
	"bearbot/daemon/internal/sysmon"
	"bearbot/daemon/internal/telemetry"
	"bearbot/daemon/internal/ui"
	"bearbot/daemon/internal/vault"
	"bearbot/daemon/internal/vault/proto"
	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

type globals struct {
	root     string
	rootless bool
}

func (g *globals) loadConfig(configPath string) (layout.Paths, *config.Config, *layout.Users, string, error) {
	paths, err := layout.NewPaths(g.root)
	if err != nil {
		return layout.Paths{}, nil, nil, "", err
	}
	if configPath == "" {
		configPath = paths.DefaultConfigFile
	}
	cfg, err := config.Load(configPath)
	if err != nil {
		return layout.Paths{}, nil, nil, "", err
	}
	users, err := layout.LookupUsers(g.rootless)
	return paths, cfg, users, configPath, err
}

func main() {
	var g globals
	root := &cobra.Command{Use: "bearbotd", Short: "bearbot 的 daemon 与管理命令", SilenceUsage: true, SilenceErrors: true}
	root.PersistentFlags().StringVar(&g.root, "root", "/", "所有路径的根目录前缀（本地测试时使用）")
	root.PersistentFlags().BoolVar(&g.rootless, "rootless", false, "以普通用户运行：子进程不切换用户，不修改属主（只用于本地测试）")

	configCmd := func(use, short string, fn func(*globals, string) error) *cobra.Command {
		var cfgPath string
		c := &cobra.Command{Use: use, Short: short, Args: cobra.NoArgs, RunE: func(*cobra.Command, []string) error { return fn(&g, cfgPath) }}
		c.Flags().StringVar(&cfgPath, "config", "", "bearbot.toml 的路径（默认为 <root>/bearbot/config/bearbot.toml）")
		return c
	}
	hiddenCmd := func(use string, fn func([]string) error) *cobra.Command {
		return &cobra.Command{Use: use, Hidden: true, DisableFlagParsing: true, Args: cobra.ArbitraryArgs, RunE: func(_ *cobra.Command, args []string) error { return fn(args) }}
	}

	python := &cobra.Command{Use: "python", Short: "Python 虚拟环境", Args: cobra.NoArgs}
	python.AddCommand(&cobra.Command{
		Use:   "rebuild",
		Short: "重建 Python 虚拟环境并装回旧环境中的包（daemon 没有运行时用 docker run --rm 执行）",
		Args:  cobra.NoArgs,
		RunE: func(*cobra.Command, []string) error {
			paths, err := layout.NewPaths(g.root)
			if err != nil {
				return err
			}
			users, err := layout.LookupUsers(g.rootless)
			if err != nil {
				return err
			}
			ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer stop()
			return layout.PythonRebuild(ctx, paths, users, os.Stdout)
		},
	})

	root.AddCommand(
		configCmd("run", "启动 daemon（容器入口）", runDaemon),
		configCmd("login", "以 bearbot 身份运行交互式 pi -ne，在其中执行 /login（需要 docker exec -it）", runLogin),
		python,
		hiddenCmd(snapshot.HelperCommand, snapshot.RunHelper),
		hiddenCmd(proc.HelperCommand, proc.RunHelper),
	)
	root.AddCommand(cli.Commands(func() (*cli.Client, error) {
		paths, err := layout.NewPaths(g.root)
		if err != nil {
			return nil, err
		}
		return &cli.Client{Socket: paths.AdminSock, Out: os.Stdout}, nil
	})...)

	if err := root.Execute(); err != nil {
		fmt.Fprintln(os.Stderr, "bearbotd："+err.Error())
		os.Exit(1)
	}
}

func runLogin(g *globals, configPath string) error {
	paths, cfg, users, _, err := g.loadConfig(configPath)
	if err != nil {
		return err
	}
	node, err := exec.LookPath("node")
	if err != nil {
		return fmt.Errorf("找不到 node 命令：%w", err)
	}
	if cfg.Vault.Enabled {
		for _, path := range []string{paths.VaultCABundle, paths.VaultRootCert} {
			if _, err := os.Stat(path); err != nil {
				return fmt.Errorf("凭据库已启用，但 %s 不可用：%w；请先启动 bearbotd daemon", path, err)
			}
		}
	}
	// Catch (not ignore) terminal signals so pi keeps default handling while bearbotd waits.
	signal.Notify(make(chan os.Signal, 8), syscall.SIGINT, syscall.SIGQUIT)
	status, err := proc.RunAttached(proc.AttachedSpec{
		Path: node, Args: append([]string{paths.PiBin}, paths.LoginArgs()...),
		Env: paths.AgentEnv(cfg), Dir: paths.BearbotHome, Credential: users.Credential(users.Bearbot),
	})
	if err != nil {
		return err
	}
	if !status.Success() {
		return fmt.Errorf("pi 以%s结束", status)
	}
	return nil
}

func runDaemon(g *globals, configPath string) error {
	unix.Umask(0o002)
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)

	paths, cfg, users, configPath, err := g.loadConfig(configPath)
	if err != nil {
		return err
	}
	if !cfg.Vault.Enabled {
		if err := vault.CleanupDisabled(paths, users); err != nil {
			return err
		}
	}
	baseCtx, cancelBase := context.WithCancel(context.Background())
	defer cancelBase()

	initRes, err := layout.Init(baseCtx, paths, users)
	if err != nil {
		return err
	}
	daemonLog := proc.NewLogWriter(paths.DaemonLog, 2000)
	defer daemonLog.Close()
	lvl := slog.LevelInfo
	if m := map[string]slog.Level{"debug": slog.LevelDebug, "warn": slog.LevelWarn, "error": slog.LevelError}; m[cfg.Daemon.LogLevel] != 0 {
		lvl = m[cfg.Daemon.LogLevel]
	}
	log := slog.New(slog.NewTextHandler(daemonLog, &slog.HandlerOptions{Level: lvl}))
	log.Info("bearbotd starting", "pid", os.Getpid(), "root", paths.Root, "rootless", g.rootless, "config", configPath,
		"createdDirs", initRes.CreatedDirs, "wroteSettings", initRes.WroteSettings, "wroteTemplates", initRes.WroteTemplates,
		"createdVenv", initRes.CreatedVenv, "python", initRes.PythonVersion)

	if err := serve(baseCtx, paths, users, cfg, log, daemonLog, signals); err != nil {
		log.Error("bearbotd exits because of an error", "err", err)
		return err
	}
	log.Info("bearbotd stopped")
	return nil
}

func serve(baseCtx context.Context, paths layout.Paths, users *layout.Users, cfg *config.Config, log *slog.Logger, daemonLog *proc.LogWriter, signals chan os.Signal) (retErr error) {
	vaultRt, err := vault.NewRuntime(vault.RuntimeOptions{
		Paths: paths, Users: users, Config: cfg, Logger: log.With("component", "vault"), GenerateCA: proto.GenerateCA,
	})
	if err != nil {
		return err
	}
	if cfg.Vault.Enabled {
		if err := vaultRt.Start(baseCtx); err != nil {
			return err
		}
	}
	defer func() {
		if err := vaultRt.Stop(); err != nil {
			log.Error("stop vault runtime", "err", err)
			retErr = errors.Join(retErr, err)
		}
	}()

	repo, err := snapshot.Open(paths, users, cfg)
	if err != nil {
		return err
	}
	created, err := repo.Init(baseCtx)
	if err != nil {
		return err
	}
	log.Info("snapshot repository ready", "created", created)

	st, exists, err := state.Load(paths.StateFile)
	if err != nil {
		return err
	}
	if !exists {
		if err := state.Save(paths.StateFile, st); err != nil {
			return err
		}
	}
	if err := recovery.RemoveProfile(paths); err != nil {
		return err
	}
	node, err := exec.LookPath("node")
	if err != nil {
		return fmt.Errorf("找不到 node 命令：%w", err)
	}

	capable, kind, err := gateway.ConsoleInput(os.Stdin)
	if err != nil {
		return err
	}
	console := cfg.Platforms.Console.Enabled && capable
	log.Info("console decision", "enabled", console, "configEnabled", cfg.Platforms.Console.Enabled, "stdin", kind)

	gw, err := gateway.New(gateway.Options{
		Paths: paths, Users: users, Config: cfg, Logger: log.With("component", "gateway"),
		Console: console, Stdin: os.Stdin, Stdout: os.Stdout,
		OnCrashLimit: func(reason, report string) {
			incident.RunHooks(baseCtx, paths, cfg.Maintenance.OnEnter, cfg.Maintenance.HookTimeout,
				incident.HookEvent{Event: incident.EventGatewayCrash, Reason: reason, Report: report}, log)
		},
	})
	if err != nil {
		return err
	}
	sup := agent.New(agent.Options{
		Paths: paths, Users: users, Config: cfg, Repo: repo, Gateway: gw,
		Logger: log.With("component", "agent"), State: st, Console: console, Node: node,
	})
	defer func() {
		if err := sup.Close(); err != nil {
			log.Error("close agent logs", "err", err)
		}
	}()
	if err := sup.Prepare(baseCtx, created); err != nil {
		return err
	}

	var (
		telStore     *telemetry.Store
		liveState    *telemetry.LiveState
		recoveryLive *api.RecoveryLiveTracker
		subagents    = subagent.NewStore()
		workflows    = workflow.NewStore()
		uiHub        *ui.Hub
		uiAuthStore  *ui.AuthStore
		uiAuthMgr    *ui.AuthManager
		uiRt         *ui.Runtime
		mon          *sysmon.Monitor
	)
	daemonStartedAt := time.Now()
	if cfg.UI.Enabled {
		if err := users.ValidateUI(); err != nil {
			return err
		}
		if telStore, err = telemetry.OpenStore(paths.TelemetryDB, users.Rootless); err != nil {
			return err
		}
		defer func() {
			if err := telStore.Close(); err != nil {
				log.Error("close telemetry store", "err", err)
			}
		}()
		liveState = telemetry.NewLiveState()
		recoveryLive = api.NewRecoveryLiveTracker()
		uiHub = ui.NewHub()
		sup.SetOnRecoveryEvent(func(incidentID string, ev pirpc.Event) {
			liveEv, ok := recoveryLive.HandleEvent(incidentID, ev)
			if !ok {
				return
			}
			uiHub.Publish("recovery:"+incidentID, liveEv)
			if ev.Type == "recovery_start" || ev.Type == "recovery_stop" {
				uiHub.Publish("incidents", map[string]any{
					"kind":       ev.Type,
					"incidentId": incidentID,
				})
			}
		})
		vaultRt.SetAuditObserver(func() {
			uiHub.Publish("vault", map[string]any{"kind": "audit_hosts"})
		})
		if uiAuthStore, err = ui.OpenAuthStore(paths.UIAuthDB, users.Rootless); err != nil {
			return err
		}
		defer func() {
			if err := uiAuthStore.Close(); err != nil {
				log.Error("close ui auth store", "err", err)
			}
		}()
		if uiAuthMgr, err = ui.NewAuthManager(cfg.UI, uiAuthStore, uiHub, log.With("component", "ui-auth")); err != nil {
			return err
		}
		if uiRt, err = ui.NewRuntime(ui.RuntimeOptions{
			Paths: paths, Users: users, Config: cfg, Logger: log.With("component", "ui"),
		}); err != nil {
			return err
		}

		mon = sysmon.New(sysmon.Options{
			Interval: sysmon.DefaultInterval,
			Processes: func() []sysmon.ProcessRef {
				dpid := os.Getpid()
				gi := gw.Info()
				gwStatus := "stopped"
				if gi.Connected {
					gwStatus = "connected"
				} else if gi.PID != nil {
					gwStatus = "starting"
				}
				apid, astarted, astate := sup.ProcessInfo()
				vi := vaultRt.Info()
				vStatus := "disabled"
				if vi.Enabled {
					vStatus = "stopped"
					if vi.Ready {
						vStatus = "ready"
					} else if vi.Running {
						vStatus = "starting"
					}
				}
				uinfo := uiRt.Info()
				uStatus := "stopped"
				if uinfo.Running {
					uStatus = "running"
				}
				return []sysmon.ProcessRef{
					{Name: "bearbotd", Status: "running", PID: &dpid, StartedAt: &daemonStartedAt},
					{Name: "gateway", Status: gwStatus, PID: gi.PID, StartedAt: gi.StartedAt},
					{Name: "agent", Status: string(astate), PID: apid, StartedAt: astarted},
					{Name: "bearbot-vault", Status: vStatus, PID: vi.PID, StartedAt: vi.StartedAt},
					{Name: "bearbot-ui", Status: uStatus, PID: uinfo.PID, StartedAt: uinfo.StartedAt},
				}
			},
			OnSample: func(sample sysmon.Sample) {
				uiHub.Publish("overview", map[string]any{"kind": "sysmon", "sample": sample})
			},
		})
		mon.Start()
		defer mon.Stop()

		sup.SetOnStateChange(func(st wire.AgentState, reason string) {
			if st != wire.Running && st != wire.Draining {
				liveState.Reset()
			}
			uiHub.Publish("overview", map[string]any{"kind": "agent_state", "state": st, "reason": reason})
			uiHub.Publish("session", map[string]any{"kind": "state", "phase": liveState.Snapshot().Phase, "agentState": st, "reason": reason})
			if st == wire.Incident || st == wire.Repairing || st == wire.Resuming || st == wire.Maintenance || st == wire.Running {
				uiHub.Publish("incidents", map[string]any{"kind": "agent_state", "state": st, "reason": reason})
			}
		})
		gw.SetNotificationHandler(func(method string, params json.RawMessage) {
			if method != "ui.threadEvent" {
				return
			}
			var payload struct {
				Thread  json.RawMessage `json:"thread"`
				Message struct {
					ThreadID string `json:"threadId"`
				} `json:"message"`
				RawMessage json.RawMessage `json:"-"`
			}
			_ = json.Unmarshal(params, &payload)
			if len(payload.Thread) > 0 {
				uiHub.Publish("threads", map[string]any{"kind": "thread_updated", "thread": payload.Thread})
			}
			if payload.Message.ThreadID != "" {
				var full map[string]json.RawMessage
				if json.Unmarshal(params, &full) == nil {
					uiHub.Publish("thread:"+payload.Message.ThreadID, map[string]any{"kind": "message", "message": full["message"]})
				}
			}
		})
	}

	server := &api.Server{
		Sup: sup, Gateway: gw, Vault: vaultRt,
		Telemetry: telStore, Live: liveState, RecoveryLive: recoveryLive, Subagents: subagents, Workflows: workflows, Sysmon: mon,
		UIHub: uiHub, UIAuth: uiAuthMgr, UIRuntime: uiRt,
		Users: users, Paths: paths, Config: cfg,
		Log: log.With("component", "api"), DaemonLog: daemonLog, Ctx: baseCtx,
	}
	gw.SetHandler(server)
	gw.SetStateSource(sup.WireState)

	agentLn, err := api.ListenUnix(paths.AgentSock, 0o660, users.Root.UID, users.BearbotGroup, users)
	if err != nil {
		return err
	}
	adminLn, err := api.ListenUnix(paths.AdminSock, 0o600, users.Root.UID, users.Root.GID, users)
	if err != nil {
		agentLn.Close()
		return err
	}
	serveErr := make(chan error, 3)
	startHTTP := func(h http.Handler, l net.Listener) *http.Server {
		srv := api.NewHTTPServer(h, log)
		go func() {
			if err := srv.Serve(l); err != nil && !errors.Is(err, http.ErrServerClosed) {
				serveErr <- fmt.Errorf("HTTP 服务（%s）失败：%w", l.Addr(), err)
			} else {
				serveErr <- nil
			}
		}()
		return srv
	}
	agentSrv := startHTTP(server.AgentHandler(), agentLn)
	adminSrv := startHTTP(server.AdminHandler(), adminLn)
	defer func() { agentSrv.Close(); adminSrv.Close() }()

	if cfg.UI.Enabled {
		uiGID := users.UIGroup
		if users.Rootless {
			uiGID = users.Root.GID
		}
		uiRawLn, err := api.ListenUnix(paths.UICtlSock, 0o660, users.Root.UID, uiGID, users)
		if err != nil {
			return err
		}
		wantUID := users.UI.UID
		if users.Rootless {
			wantUID = users.Root.UID
		}
		uiLn := &api.PeerCredListener{
			UnixListener: uiRawLn,
			Log:          log.With("component", "ui-ctl"),
			Check: func(ucred *unix.Ucred) bool {
				wantPID := uiRt.CurrentPID()
				return wantPID > 0 && ucred.Uid == wantUID && int(ucred.Pid) == wantPID
			},
		}
		uiSrv := startHTTP(server.UIHandler(), uiLn)
		defer uiSrv.Close()
		defer func() {
			if err := uiRt.Stop(); err != nil {
				log.Error("stop ui runtime", "err", err)
				retErr = errors.Join(retErr, err)
			}
		}()
		if err := uiRt.Start(baseCtx); err != nil {
			return err
		}
	}

	if err := gateway.WriteFile(paths, users, gateway.BuildFile(paths, users, cfg, console)); err != nil {
		return err
	}
	gwDone := make(chan struct{})
	go func() { gw.Run(baseCtx); close(gwDone) }()
	stopGateway := func() {
		if err := gw.Stop(cfg.Daemon.TermGrace); err != nil {
			log.Error("stop gateway", "err", err)
		}
	}
	waitCtx, cancelWait := context.WithCancel(baseCtx)
	defer cancelWait()
	connected := make(chan error, 1)
	go func() { connected <- gw.WaitConnected(waitCtx) }()
	select {
	case <-connected:
		log.Info("gateway ready")
	case sig := <-signals:
		log.Info("signal before the gateway was ready, stopping", "signal", sig.String())
		stopGateway()
		return nil
	case err := <-serveErr:
		stopGateway()
		return err
	}

	if !cfg.Platforms.Console.Enabled && capable {
		go func() {
			if err := gateway.PromptUnavailable(os.Stdin, os.Stdout); err != nil {
				log.Error("console notice on stdin", "err", err)
			}
		}()
	}

	lifeCtx, cancelLife := context.WithCancel(baseCtx)
	defer cancelLife()
	supDone := make(chan error, 1)
	go func() { supDone <- sup.Run(lifeCtx) }()

	var runErr error
	select {
	case sig := <-signals:
		log.Info("shutting down", "signal", sig.String())
	case runErr = <-supDone:
		supDone = nil
		if runErr == nil {
			runErr = errors.New("agent supervisor stopped by itself")
		}
	case runErr = <-serveErr:
	}

	if err := gw.Drain(baseCtx); err != nil {
		log.Error("drain gateway", "err", err)
	}
	cancelLife()
	if supDone != nil {
		if err := <-supDone; err != nil && runErr == nil {
			runErr = err
		}
	}
	stopGateway()
	<-gwDone
	return runErr
}
