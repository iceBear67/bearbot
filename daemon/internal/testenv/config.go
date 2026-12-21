package testenv

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"text/template"
)

type Config struct {
	LogLevel      string
	ShutdownGrace string
	TermGrace     string

	StartTimeout      string
	ReadyTimeout      string
	HeartbeatInterval string
	RPCTimeout        string
	CrashLimit        int
	CrashWindow       string
	Probation         string
	DrainTimeout      string
	AgentEnv          map[string]string

	GatewayUserName   string
	GatewayCrashLimit int
	TokenTTL          string
	ReplayWindow      string
	MessageRetention  string
	AttachmentTimeout string
	ImageMaxBytes     int64
	MaintenanceNotice string
	GatewayEnv        map[string]string
	HTTPListen        string

	TelegramEnabled  bool
	TelegramBotToken string
	QQEnabled        bool
	QQAppID          string
	QQClientSecret   string
	QQSandbox        bool
	QQMarkdown       bool
	SlackEnabled     bool
	SlackBotToken    string
	SlackAppToken    string
	ConsoleEnabled   bool

	ObserveLimit       int
	QueuedSummaryAfter int
	HoldWarnAfter      string
	ErrorNotice        string

	ClassifierEnabled bool
	ClassifierModel   string
	ClassifierTimeout string
	RulesMaxBytes     int64

	RecoveryTimeout  string
	RecoveryAttempts int
	RecoveryEnv      map[string]string

	OnEnter     []string
	OnExit      []string
	HookTimeout string

	UIEnabled       bool
	UIListen        string
	UIBaseURL       string
	UIPasskey       bool
	UIRPID          string
	UIRPName        string
	UISessionTTL    string
	UILoginTokenTTL string
}

func DefaultConfig() Config {
	return Config{
		LogLevel:           "debug",
		ShutdownGrace:      "10s",
		TermGrace:          "2s",
		StartTimeout:       "60s",
		ReadyTimeout:       "30s",
		HeartbeatInterval:  "5s",
		RPCTimeout:         "10s",
		CrashLimit:         3,
		CrashWindow:        "1m",
		Probation:          "5s",
		DrainTimeout:       "1m",
		AgentEnv:           map[string]string{},
		GatewayUserName:    "bearbot",
		GatewayCrashLimit:  5,
		TokenTTL:           "10m",
		ReplayWindow:       "10m",
		MessageRetention:   "30d",
		AttachmentTimeout:  "60s",
		ImageMaxBytes:      5242880,
		MaintenanceNotice:  "bearbot 正在修复，暂时无法回复。",
		GatewayEnv:         map[string]string{},
		HTTPListen:         "",
		QQMarkdown:         true,
		ConsoleEnabled:     true,
		ObserveLimit:       30,
		QueuedSummaryAfter: 10,
		HoldWarnAfter:      "10m",
		ErrorNotice:        "处理时出现错误，已通知管理员。",
		ClassifierEnabled:  true,
		ClassifierModel:    "anthropic/claude-haiku-4-5-20251001",
		ClassifierTimeout:  "15s",
		RulesMaxBytes:      32768,
		RecoveryTimeout:    "5m",
		RecoveryAttempts:   2,
		RecoveryEnv:        map[string]string{},
		OnEnter:            []string{},
		OnExit:             []string{},
		HookTimeout:        "10s",
		UIEnabled:          false,
		UIListen:           "127.0.0.1:18080",
		UIBaseURL:          "http://localhost:18080",
		UIPasskey:          true,
		UIRPID:             "",
		UIRPName:           "bearbot",
		UISessionTTL:       "12h",
		UILoginTokenTTL:    "5m",
	}
}

func tomlString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20 || r == 0x7f:
			fmt.Fprintf(&b, `\u%04X`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func tomlList(l []string) string {
	parts := make([]string, len(l))
	for i, s := range l {
		parts[i] = tomlString(s)
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

var configTemplate = template.Must(template.New("bearbot.toml").Funcs(template.FuncMap{
	"q":    tomlString,
	"list": tomlList,
}).Parse(`[daemon]
log_level = {{q .LogLevel}}
shutdown_grace = {{q .ShutdownGrace}}
term_grace = {{q .TermGrace}}

[agent]
start_timeout = {{q .StartTimeout}}
ready_timeout = {{q .ReadyTimeout}}
heartbeat_interval = {{q .HeartbeatInterval}}
rpc_timeout = {{q .RPCTimeout}}
crash_limit = {{.CrashLimit}}
crash_window = {{q .CrashWindow}}
probation = {{q .Probation}}
drain_timeout = {{q .DrainTimeout}}

[agent.env]
{{range $k, $v := .AgentEnv}}{{$k}} = {{q $v}}
{{end}}
[gateway]
user_name = {{q .GatewayUserName}}
crash_limit = {{.GatewayCrashLimit}}
token_ttl = {{q .TokenTTL}}
replay_window = {{q .ReplayWindow}}
message_retention = {{q .MessageRetention}}
attachment_timeout = {{q .AttachmentTimeout}}
image_max_bytes = {{.ImageMaxBytes}}
maintenance_notice = {{q .MaintenanceNotice}}
[gateway.env]
{{range $k, $v := .GatewayEnv}}{{$k}} = {{q $v}}
{{end}}
[gateway.http]
listen = {{q .HTTPListen}}

[platforms.telegram]
enabled = {{.TelegramEnabled}}
bot_token = {{q .TelegramBotToken}}

[platforms.qq]
enabled = {{.QQEnabled}}
app_id = {{q .QQAppID}}
client_secret = {{q .QQClientSecret}}
sandbox = {{.QQSandbox}}
markdown = {{.QQMarkdown}}

[platforms.slack]
enabled = {{.SlackEnabled}}
bot_token = {{q .SlackBotToken}}
app_token = {{q .SlackAppToken}}

[platforms.wecom]
enabled = false

[platforms.console]
enabled = {{.ConsoleEnabled}}

[bridge]
observe_limit = {{.ObserveLimit}}
queued_summary_after = {{.QueuedSummaryAfter}}
hold_warn_after = {{q .HoldWarnAfter}}
error_notice = {{q .ErrorNotice}}

[classifier]
enabled = {{.ClassifierEnabled}}
model = {{q .ClassifierModel}}
timeout = {{q .ClassifierTimeout}}
rules_max_bytes = {{.RulesMaxBytes}}

[recovery]
timeout = {{q .RecoveryTimeout}}
attempts = {{.RecoveryAttempts}}
[recovery.env]
{{range $k, $v := .RecoveryEnv}}{{$k}} = {{q $v}}
{{end}}
[maintenance]
on_enter = {{list .OnEnter}}
on_exit = {{list .OnExit}}
hook_timeout = {{q .HookTimeout}}

[ui]
enabled = {{.UIEnabled}}
listen = {{q .UIListen}}
base_url = {{q .UIBaseURL}}
passkey = {{.UIPasskey}}
rp_id = {{q .UIRPID}}
rp_name = {{q .UIRPName}}
session_ttl = {{q .UISessionTTL}}
login_token_ttl = {{q .UILoginTokenTTL}}
`))

func RenderConfig(cfg Config) ([]byte, error) {
	var buf bytes.Buffer
	if err := configTemplate.Execute(&buf, cfg); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (e *Env) WriteConfig(t testing.TB, cfg Config) {
	t.Helper()
	data, err := RenderConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.ConfigPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

type Model struct {
	BaseURL string
	APIKey  string
	ID      string
}

const Provider = "testprovider"

func (m Model) Ref() string { return Provider + "/" + m.ID }

func ModelsJSON(m Model) []byte {
	data, err := json.MarshalIndent(map[string]any{
		"providers": map[string]any{
			Provider: map[string]any{
				"baseUrl": m.BaseURL,
				"api":     "openai-completions",
				"apiKey":  m.APIKey,
				"models":  []map[string]any{{"id": m.ID}},
			},
		},
	}, "", "  ")
	if err != nil {
		panic(err)
	}
	return append(data, '\n')
}

func SettingsJSON(m Model) []byte {
	data, err := json.MarshalIndent(map[string]any{
		"quietStartup":        true,
		"defaultProjectTrust": "never",
		"defaultProvider":     Provider,
		"defaultModel":        m.ID,
	}, "", "  ")
	if err != nil {
		panic(err)
	}
	return append(data, '\n')
}

func (e *Env) InstallModel(t testing.TB, m Model) {
	t.Helper()
	for _, dir := range []string{e.Paths.AgentDir, e.Paths.RecoveryOverrideDir} {
		if err := os.MkdirAll(dir, 0o775); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "models.json"), ModelsJSON(m), 0o664); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "settings.json"), SettingsJSON(m), 0o664); err != nil {
			t.Fatal(err)
		}
	}
}
