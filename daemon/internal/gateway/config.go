package gateway

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
)

// Console file descriptors in the gateway: ExtraFiles[0] and [1] (contracts 2.4).
const (
	ConsoleInputFd  = 3
	ConsoleOutputFd = 4
)

type File map[string]any

func BuildFile(p layout.Paths, u *layout.Users, cfg *config.Config, console bool) File {
	platforms := map[string]any{}
	if t := cfg.Platforms.Telegram; t.Enabled {
		platforms["telegram"] = map[string]any{"botToken": t.BotToken}
	}
	if q := cfg.Platforms.QQ; q.Enabled {
		platforms["qq"] = map[string]any{
			"appId": q.AppID, "clientSecret": q.ClientSecret, "sandbox": q.Sandbox, "markdown": q.Markdown,
		}
	}
	if s := cfg.Platforms.Slack; s.Enabled {
		platforms["slack"] = map[string]any{"botToken": s.BotToken, "appToken": s.AppToken}
	}
	f := File{
		"logLevel":                 cfg.Daemon.LogLevel,
		"userName":                 cfg.Gateway.UserName,
		"gatewaySocket":            p.GatewaySock,
		"ctlSocket":                p.GatewayCtlSock,
		"socketGroupGid":           u.BearbotGroup,
		"database":                 p.GatewayDB,
		"consoleFilesDir":          p.ConsoleFilesDir,
		"workspaceDir":             p.WorkspaceDir,
		"tokenTtlMs":               cfg.Gateway.TokenTTL.Milliseconds(),
		"replayWindowMs":           cfg.Gateway.ReplayWindow.Milliseconds(),
		"messageRetentionMs":       cfg.Gateway.MessageRetention.Milliseconds(),
		"attachmentTimeoutMs":      cfg.Gateway.AttachmentTimeout.Milliseconds(),
		"imageMaxBytes":            cfg.Gateway.ImageMaxBytes,
		"maintenanceNotice":        cfg.Gateway.MaintenanceNotice,
		"classifierEnabledDefault": cfg.Classifier.Enabled,
		"uiThreadEvents":           cfg.UI.Enabled,
		"http":                     map[string]any{"listen": cfg.Gateway.HTTP.Listen},
		"platforms":                platforms,
	}
	if console {
		f["console"] = map[string]any{"inputFd": ConsoleInputFd, "outputFd": ConsoleOutputFd}
	}
	return f
}

func WriteFile(p layout.Paths, u *layout.Users, f File) (err error) {
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	wrap := func(e error) error { return fmt.Errorf("写入 %s 失败：%w", p.GatewayConfig, e) }
	tmp, err := os.CreateTemp(filepath.Dir(p.GatewayConfig), ".gateway-*.json")
	if err != nil {
		return wrap(err)
	}
	name := tmp.Name()
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(name)
		}
	}()
	for _, fn := range []func() error{
		func() error { return tmp.Chmod(0o600) },
		func() error { _, e := tmp.Write(append(data, '\n')); return e },
		tmp.Sync,
		tmp.Close,
	} {
		if err = fn(); err != nil {
			return wrap(err)
		}
	}
	if err = u.Chown(name, u.Gateway); err != nil {
		return err
	}
	if err = os.Rename(name, p.GatewayConfig); err != nil {
		return wrap(err)
	}
	return nil
}
