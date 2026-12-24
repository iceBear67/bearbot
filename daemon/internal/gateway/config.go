package gateway

import (
	"encoding/json"
	"fmt"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/fsutil"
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
		"platforms":                platforms,
	}
	if console {
		f["console"] = map[string]any{"inputFd": ConsoleInputFd, "outputFd": ConsoleOutputFd}
	}
	return f
}

func WriteFile(p layout.Paths, u *layout.Users, f File) error {
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	if err := fsutil.WriteFileAtomic(p.GatewayConfig, append(data, '\n'), fsutil.AtomicOptions{
		Pattern: ".gateway-*.json",
		Mode:    0o600,
		Chown:   func(name string) error { return u.Chown(name, u.Gateway) },
	}); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", p.GatewayConfig, err)
	}
	return nil
}
