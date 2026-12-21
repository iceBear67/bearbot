package config

import (
	"bytes"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	toml "github.com/pelletier/go-toml/v2"
)

type Config struct {
	Daemon      Daemon      `toml:"daemon"`
	Agent       Agent       `toml:"agent"`
	Gateway     Gateway     `toml:"gateway"`
	Platforms   Platforms   `toml:"platforms"`
	Bridge      Bridge      `toml:"bridge"`
	Classifier  Classifier  `toml:"classifier"`
	Recovery    Recovery    `toml:"recovery"`
	Maintenance Maintenance `toml:"maintenance"`
	Vault       Vault       `toml:"vault"`
	UI          UI          `toml:"ui"`
}

type Daemon struct {
	LogLevel      string        `toml:"log_level"`
	ShutdownGrace time.Duration `toml:"shutdown_grace"`
	TermGrace     time.Duration `toml:"term_grace"`
}

type Agent struct {
	StartTimeout      time.Duration     `toml:"start_timeout"`
	ReadyTimeout      time.Duration     `toml:"ready_timeout"`
	HeartbeatInterval time.Duration     `toml:"heartbeat_interval"`
	RPCTimeout        time.Duration     `toml:"rpc_timeout"`
	CrashLimit        int               `toml:"crash_limit" min:"1"`
	CrashWindow       time.Duration     `toml:"crash_window"`
	Probation         time.Duration     `toml:"probation"`
	DrainTimeout      time.Duration     `toml:"drain_timeout"`
	Env               map[string]string `toml:"env"`
}

type Gateway struct {
	UserName          string            `toml:"user_name" nonempty:"1"`
	CrashLimit        int               `toml:"crash_limit" min:"1"`
	TokenTTL          time.Duration     `toml:"token_ttl" dur:"ms"`
	ReplayWindow      time.Duration     `toml:"replay_window" dur:"ms"`
	MessageRetention  time.Duration     `toml:"message_retention" dur:"ms"`
	AttachmentTimeout time.Duration     `toml:"attachment_timeout" dur:"ms"`
	ImageMaxBytes     int64             `toml:"image_max_bytes" min:"1"`
	MaintenanceNotice string            `toml:"maintenance_notice" nonempty:"1"`
	Env               map[string]string `toml:"env"`
	HTTP              GatewayHTTP       `toml:"http"`
}

type GatewayHTTP struct {
	Listen string `toml:"listen"`
}
type Platforms struct {
	Telegram Telegram `toml:"telegram"`
	QQ       QQ       `toml:"qq"`
	Slack    Slack    `toml:"slack"`
	WeCom    WeCom    `toml:"wecom"`
	Console  Console  `toml:"console"`
}
type Telegram struct {
	Enabled  bool   `toml:"enabled"`
	BotToken string `toml:"bot_token" nonempty:"1"`
}
type QQ struct {
	Enabled      bool   `toml:"enabled"`
	AppID        string `toml:"app_id" nonempty:"1"`
	ClientSecret string `toml:"client_secret" nonempty:"1"`
	Sandbox      bool   `toml:"sandbox"`
	Markdown     bool   `toml:"markdown"`
}
type Slack struct {
	Enabled  bool   `toml:"enabled"`
	BotToken string `toml:"bot_token" nonempty:"1"`
	AppToken string `toml:"app_token" nonempty:"1"`
}
type WeCom struct {
	Enabled bool   `toml:"enabled"`
	BotID   string `toml:"bot_id"`
	Secret  string `toml:"secret"`
}
type Console struct {
	Enabled bool `toml:"enabled"`
}

type Bridge struct {
	ObserveLimit       int           `toml:"observe_limit" min:"0"`
	QueuedSummaryAfter int           `toml:"queued_summary_after" min:"1"`
	HoldWarnAfter      time.Duration `toml:"hold_warn_after" dur:"ms"`
	ErrorNotice        string        `toml:"error_notice" nonempty:"1"`
}

type Classifier struct {
	Enabled       bool          `toml:"enabled"`
	Model         string        `toml:"model"`
	Timeout       time.Duration `toml:"timeout" dur:"ms"`
	RulesMaxBytes int64         `toml:"rules_max_bytes" min:"1"`
}

func (c Classifier) ModelParts() (provider, modelID string) {
	provider, modelID, _ = strings.Cut(c.Model, "/")
	return provider, modelID
}

type Recovery struct {
	Timeout  time.Duration     `toml:"timeout"`
	Attempts int               `toml:"attempts" min:"1"`
	Env      map[string]string `toml:"env"`
}

type Maintenance struct {
	OnEnter     []string      `toml:"on_enter" nonempty:"1"`
	OnExit      []string      `toml:"on_exit" nonempty:"1"`
	HookTimeout time.Duration `toml:"hook_timeout"`
}

const VaultListenPort = 15001

type Vault struct {
	Enabled           bool   `toml:"enabled"`
	InterceptTCPPorts []int  `toml:"intercept_tcp_ports"`
	BlockUDPPorts     []int  `toml:"block_udp_ports"`
	UpstreamProxy     string `toml:"upstream_proxy"`
}

type UI struct {
	Enabled       bool          `toml:"enabled"`
	Listen        string        `toml:"listen"`
	BaseURL       string        `toml:"base_url"`
	Passkey       bool          `toml:"passkey"`
	RPID          string        `toml:"rp_id"`
	RPName        string        `toml:"rp_name" nonempty:"1"`
	SessionTTL    time.Duration `toml:"session_ttl"`
	LoginTokenTTL time.Duration `toml:"login_token_ttl"`
}

func (u UI) EffectiveRPID() string {
	if u.RPID != "" {
		return u.RPID
	}
	if parsed, err := url.Parse(u.BaseURL); err == nil {
		return strings.ToLower(parsed.Hostname())
	}
	return ""
}

func (u UI) SecureCookie() bool {
	return strings.HasPrefix(strings.ToLower(u.BaseURL), "https://")
}

var (
	durationType   = reflect.TypeFor[time.Duration]()
	rawConfigType  = makeRawType(reflect.TypeFor[Config]())
	refPattern     = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)
	envNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	dayPattern     = regexp.MustCompile(`^([0-9]+)d(.*)$`)
	listenPattern  = regexp.MustCompile(`^(?:.*:)?([0-9]+)$`)
)

func defaults() Config {
	return Config{
		Daemon: Daemon{LogLevel: "info", ShutdownGrace: 90 * time.Second, TermGrace: 10 * time.Second},
		Agent: Agent{
			StartTimeout: 60 * time.Second, ReadyTimeout: 30 * time.Second, HeartbeatInterval: 30 * time.Second,
			RPCTimeout: 30 * time.Second, CrashLimit: 3, CrashWindow: 10 * time.Minute,
			Probation: 10 * time.Minute, DrainTimeout: 30 * time.Minute, Env: map[string]string{},
		},
		Gateway: Gateway{
			UserName: "bearbot", CrashLimit: 5, TokenTTL: 10 * time.Minute, ReplayWindow: 10 * time.Minute,
			MessageRetention: 30 * 24 * time.Hour, AttachmentTimeout: 60 * time.Second, ImageMaxBytes: 5242880,
			MaintenanceNotice: "bearbot 正在修复，暂时无法回复。", Env: map[string]string{},
		},
		Platforms: Platforms{
			Telegram: Telegram{Enabled: true, BotToken: "${TELEGRAM_BOT_TOKEN}"},
			QQ:       QQ{AppID: "${QQ_BOT_APP_ID}", ClientSecret: "${QQ_BOT_CLIENT_SECRET}", Markdown: true},
			Slack:    Slack{BotToken: "${SLACK_BOT_TOKEN}", AppToken: "${SLACK_APP_TOKEN}"},
			WeCom:    WeCom{BotID: "${WECOM_BOT_ID}", Secret: "${WECOM_BOT_SECRET}"},
			Console:  Console{Enabled: true},
		},
		Bridge:      Bridge{ObserveLimit: 30, QueuedSummaryAfter: 10, HoldWarnAfter: 10 * time.Minute, ErrorNotice: "处理时出现错误，已通知管理员。"},
		Classifier:  Classifier{Enabled: true, Model: "anthropic/claude-haiku-4-5-20251001", Timeout: 15 * time.Second, RulesMaxBytes: 32768},
		Recovery:    Recovery{Timeout: 30 * time.Minute, Attempts: 2, Env: map[string]string{}},
		Maintenance: Maintenance{OnEnter: []string{}, OnExit: []string{}, HookTimeout: 30 * time.Second},
		Vault:       Vault{InterceptTCPPorts: []int{80, 443}, BlockUDPPorts: []int{443}},
		UI: UI{
			Enabled:       false,
			Listen:        "127.0.0.1:18080",
			BaseURL:       "http://localhost:18080",
			Passkey:       true,
			RPID:          "",
			RPName:        "bearbot",
			SessionTTL:    12 * time.Hour,
			LoginTokenTTL: 5 * time.Minute,
		},
	}
}

func makeRawType(t reflect.Type) reflect.Type {
	if t == durationType {
		return reflect.TypeFor[string]()
	}
	if t.Kind() != reflect.Struct {
		return t
	}
	fields := make([]reflect.StructField, t.NumField())
	for i := range fields {
		f := t.Field(i)
		f.Type = makeRawType(f.Type)
		fields[i] = f
	}
	return reflect.StructOf(fields)
}

func initRaw(dst, src reflect.Value) {
	for i := range src.NumField() {
		sf, df := src.Field(i), dst.Field(i)
		switch {
		case sf.Type() == durationType:
			df.SetString(sf.Interface().(time.Duration).String())
		case sf.Kind() == reflect.Struct:
			initRaw(df, sf)
		default:
			df.Set(sf)
		}
	}
}

func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取配置文件 %s 失败：%w", path, err)
	}
	cfg, err := Parse(data)
	if err != nil {
		return nil, fmt.Errorf("配置文件 %s：%w", path, err)
	}
	return cfg, nil
}

func Parse(data []byte) (*Config, error) {
	rawPtr := reflect.New(rawConfigType)
	initRaw(rawPtr.Elem(), reflect.ValueOf(defaults()))
	dec := toml.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(rawPtr.Interface()); err != nil {
		return nil, describeDecodeError(err)
	}
	cfg := &Config{}
	if err := applyRaw("", rawPtr.Elem(), reflect.ValueOf(cfg).Elem()); err != nil {
		return nil, err
	}
	if err := validate(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

func describeDecodeError(err error) error {
	var strict *toml.StrictMissingError
	if errors.As(err, &strict) {
		keys := make([]string, len(strict.Errors))
		for i := range strict.Errors {
			e := &strict.Errors[i]
			row, _ := e.Position()
			keys[i] = fmt.Sprintf("%s（第 %d 行）", strings.Join(e.Key(), "."), row)
		}
		return fmt.Errorf("未知的配置项：%s", strings.Join(keys, "，"))
	}
	var decErr *toml.DecodeError
	if errors.As(err, &decErr) {
		row, col := decErr.Position()
		detail := strings.TrimPrefix(decErr.Error(), "toml: ")
		if key := strings.Join(decErr.Key(), "."); key != "" {
			return fmt.Errorf("第 %d 行第 %d 列（%s）无法解析：%s", row, col, key, detail)
		}
		return fmt.Errorf("第 %d 行第 %d 列无法解析：%s", row, col, detail)
	}
	return fmt.Errorf("无法解析：%w", err)
}

func Expand(key, value string) (string, error) {
	var out strings.Builder
	for rest := value; ; {
		i := strings.Index(rest, "${")
		if i < 0 {
			out.WriteString(rest)
			return out.String(), nil
		}
		out.WriteString(rest[:i])
		loc := refPattern.FindStringSubmatchIndex(rest[i:])
		if loc == nil || loc[0] != 0 {
			return "", fmt.Errorf("%s：无效的变量引用（格式为 ${变量名}）", key)
		}
		name := rest[i+loc[2] : i+loc[3]]
		v, ok := os.LookupEnv(name)
		if !ok {
			return "", fmt.Errorf("%s 引用的环境变量 %s 不存在", key, name)
		}
		out.WriteString(v)
		rest = rest[i+loc[1]:]
	}
}

func applyRaw(section string, src, dst reflect.Value) error {
	if section == "platforms.wecom" {
		if src.FieldByName("Enabled").Bool() {
			return errors.New("[platforms.wecom] enabled = true 不受支持：这个版本没有实现企业微信适配器，请设为 false")
		}
		return nil
	}
	disabledPlatform := strings.HasPrefix(section, "platforms.") && src.FieldByName("Enabled").IsValid() && !src.FieldByName("Enabled").Bool()
	dt := dst.Type()
	for i := range dt.NumField() {
		f := dt.Field(i)
		tag := f.Tag.Get("toml")
		sub, key := tag, "["+section+"] "+tag
		if section != "" {
			sub = section + "." + tag
		}
		sf, df := src.Field(i), dst.Field(i)
		switch {
		case f.Type == durationType:
			s, err := Expand(key, sf.String())
			if err != nil {
				return err
			}
			d, err := ParseDuration(s)
			if err != nil {
				return fmt.Errorf("%s = %q 不是有效的时长（例如 30s、10m、1h、30d）", key, s)
			}
			if d <= 0 {
				return fmt.Errorf("%s 必须大于 0", key)
			}
			if f.Tag.Get("dur") == "ms" && d < time.Millisecond {
				return fmt.Errorf("%s 必须不小于 1ms", key)
			}
			df.SetInt(int64(d))
		case f.Type.Kind() == reflect.Struct:
			if err := applyRaw(sub, sf, df); err != nil {
				return err
			}
		case f.Type.Kind() == reflect.String:
			if disabledPlatform {
				continue
			}
			s, err := Expand(key, sf.String())
			if err != nil {
				return err
			}
			if f.Tag.Get("nonempty") != "" && strings.TrimSpace(s) == "" {
				return fmt.Errorf("%s 不能为空", key)
			}
			df.SetString(s)
		case f.Type.Kind() == reflect.Slice && f.Type.Elem().Kind() == reflect.String:
			out := make([]string, sf.Len())
			for j := range out {
				elemKey := fmt.Sprintf("%s[%d]", key, j)
				s, err := Expand(elemKey, sf.Index(j).String())
				if err != nil {
					return err
				}
				if f.Tag.Get("nonempty") != "" && strings.TrimSpace(s) == "" {
					return fmt.Errorf("%s 不能为空", elemKey)
				}
				out[j] = s
			}
			df.Set(reflect.ValueOf(out))
		case f.Type.Kind() == reflect.Map:
			m := sf.Interface().(map[string]string)
			out := make(map[string]string, len(m))
			for _, k := range slices.Sorted(maps.Keys(m)) {
				if !envNamePattern.MatchString(k) {
					return fmt.Errorf("[%s] 中的 %q 不是有效的环境变量名", sub, k)
				}
				s, err := Expand("["+sub+"] "+k, m[k])
				if err != nil {
					return err
				}
				out[k] = s
			}
			df.Set(reflect.ValueOf(out))
		default:
			df.Set(sf)
			if minTag := f.Tag.Get("min"); minTag != "" {
				minVal, _ := strconv.ParseInt(minTag, 10, 64)
				if df.Int() < minVal {
					return fmt.Errorf("%s 必须不小于 %d，当前为 %d", key, minVal, df.Int())
				}
			}
		}
	}
	return nil
}

func ParseDuration(s string) (time.Duration, error) {
	m := dayPattern.FindStringSubmatch(s)
	if m == nil {
		return time.ParseDuration(s)
	}
	days, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid number of days in %q: %w", s, err)
	}
	const day = 24 * time.Hour
	if days > int64(1<<63-1)/int64(day) {
		return 0, fmt.Errorf("duration %q is too large", s)
	}
	d := time.Duration(days) * day
	if m[2] == "" {
		return d, nil
	}
	if strings.HasPrefix(m[2], "-") || strings.HasPrefix(m[2], "+") {
		return 0, fmt.Errorf("invalid duration %q", s)
	}
	rest, err := time.ParseDuration(m[2])
	if err != nil {
		return 0, fmt.Errorf("invalid duration %q: %w", s, err)
	}
	return d + rest, nil
}

func validate(cfg *Config) error {
	if !slices.Contains([]string{"debug", "info", "warn", "error"}, cfg.Daemon.LogLevel) {
		return fmt.Errorf("[daemon] log_level = %q 无效，可选 debug、info、warn、error", cfg.Daemon.LogLevel)
	}
	if listen := cfg.Gateway.HTTP.Listen; listen != "" {
		m := listenPattern.FindStringSubmatch(listen)
		port := 0
		if m != nil {
			port, _ = strconv.Atoi(m[1])
		}
		if m == nil || port < 1 || port > 65535 {
			return fmt.Errorf("[gateway.http] listen = %q 无效：应当写成 host:port、:port 或 port，端口为 1～65535", listen)
		}
	}
	if p, m, ok := strings.Cut(cfg.Classifier.Model, "/"); !ok || p == "" || m == "" {
		return fmt.Errorf("[classifier] model = %q 无效，格式为 <provider>/<model id>", cfg.Classifier.Model)
	}
	for _, list := range []struct {
		key   string
		ports []int
	}{{"intercept_tcp_ports", cfg.Vault.InterceptTCPPorts}, {"block_udp_ports", cfg.Vault.BlockUDPPorts}} {
		seen := make(map[int]int, len(list.ports))
		for i, port := range list.ports {
			if port < 1 || port > 65535 {
				return fmt.Errorf("[vault] %s[%d] = %d 无效：端口必须在 1～65535 之间", list.key, i, port)
			}
			if prev, ok := seen[port]; ok {
				return fmt.Errorf("[vault] %s 中的端口 %d 重复（第 %d 项和第 %d 项）", list.key, port, prev, i)
			}
			seen[port] = i
		}
	}
	if slices.Contains(cfg.Vault.InterceptTCPPorts, VaultListenPort) {
		return fmt.Errorf("[vault] intercept_tcp_ports 不能包含凭据代理的监听端口 %d", VaultListenPort)
	}
	if cfg.Vault.UpstreamProxy != "" {
		u, err := url.Parse(cfg.Vault.UpstreamProxy)
		if err != nil || u.Opaque != "" || !strings.EqualFold(u.Scheme, "http") || u.Hostname() == "" ||
			(u.Path != "" && u.Path != "/") || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return errors.New("[vault] upstream_proxy 必须为空或 http://[用户:密码@]主机[:端口] 形式的 HTTP 代理地址")
		}
		if port := u.Port(); port != "" {
			if n, perr := strconv.Atoi(port); perr != nil || n < 1 || n > 65535 {
				return errors.New("[vault] upstream_proxy 的端口必须为 1～65535")
			}
		}
	}
	if err := validateUI(cfg); err != nil {
		return err
	}
	return nil
}

func validateUI(cfg *Config) error {
	ui := &cfg.UI
	var uiHost string
	var uiPort int
	if ui.Listen != "" {
		host, portStr, err := net.SplitHostPort(ui.Listen)
		if err != nil {
			return fmt.Errorf("[ui] listen = %q 无效：应当写成 host:port 形式", ui.Listen)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return fmt.Errorf("[ui] listen = %q 无效：端口必须在 1～65535 之间", ui.Listen)
		}
		if port == VaultListenPort {
			return fmt.Errorf("[ui] listen 不能使用凭据代理的监听端口 %d", VaultListenPort)
		}
		uiHost, uiPort = host, port
	}
	var baseScheme, baseHost string
	if ui.BaseURL != "" {
		u, err := url.Parse(ui.BaseURL)
		if err != nil || u.Opaque != "" || u.User != nil ||
			(!strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https")) ||
			u.Hostname() == "" || (u.Path != "" && u.Path != "/") ||
			u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return fmt.Errorf("[ui] base_url = %q 无效：必须是 http:// 或 https:// 基准地址，不含用户信息、路径、查询参数或片段", ui.BaseURL)
		}
		if portStr := u.Port(); portStr != "" {
			if n, perr := strconv.Atoi(portStr); perr != nil || n < 1 || n > 65535 {
				return fmt.Errorf("[ui] base_url = %q 的端口必须为 1～65535", ui.BaseURL)
			}
		}
		baseScheme = strings.ToLower(u.Scheme)
		baseHost = strings.ToLower(u.Hostname())
		normalizedHost := strings.ToLower(u.Host)
		if portStr := u.Port(); portStr != "" {
			port, _ := strconv.Atoi(portStr)
			switch {
			case (baseScheme == "http" && port == 80) || (baseScheme == "https" && port == 443):
				normalizedHost = baseHost
				if strings.Contains(normalizedHost, ":") {
					normalizedHost = "[" + normalizedHost + "]"
				}
			default:
				normalizedHost = net.JoinHostPort(baseHost, strconv.Itoa(port))
			}
		}
		normalized := baseScheme + "://" + normalizedHost
		ui.BaseURL = normalized
	}
	if ui.RPID != "" {
		rpID := strings.ToLower(ui.RPID)
		if !isValidDomain(rpID) {
			return fmt.Errorf("[ui] rp_id = %q 无效：必须是合法域名，不能为 IP 地址或包含协议、端口、路径", ui.RPID)
		}
		ui.RPID = rpID
		if baseHost != "" && baseHost != rpID && !strings.HasSuffix(baseHost, "."+rpID) {
			return fmt.Errorf("[ui] base_url 的主机名 %q 与 rp_id %q 不匹配", baseHost, rpID)
		}
	}
	if ui.SessionTTL < time.Minute || ui.SessionTTL > 30*24*time.Hour {
		return fmt.Errorf("[ui] session_ttl = %s 超出范围（必须在 1m～30d 之间）", ui.SessionTTL)
	}
	if ui.LoginTokenTTL < 30*time.Second || ui.LoginTokenTTL > 30*time.Minute {
		return fmt.Errorf("[ui] login_token_ttl = %s 超出范围（必须在 30s～30m 之间）", ui.LoginTokenTTL)
	}
	if !ui.Enabled {
		return nil
	}
	if ui.Listen == "" {
		return errors.New("[ui] enabled = true 时 listen 不能为空")
	}
	if gwListen := cfg.Gateway.HTTP.Listen; gwListen != "" {
		if listenAddressesConflict(uiHost, uiPort, gwListen) {
			return fmt.Errorf("[ui] listen = %q 与 [gateway.http] listen = %q 冲突", ui.Listen, gwListen)
		}
	}
	if ui.BaseURL == "" {
		return errors.New("[ui] enabled = true 时 base_url 不能为空")
	}
	if ui.Passkey {
		secureContext := baseScheme == "https" || baseHost == "localhost" || strings.HasSuffix(baseHost, ".localhost")
		if !secureContext {
			return fmt.Errorf("[ui] passkey = true 时 base_url = %q 必须使用 https:// 或 localhost 域名", ui.BaseURL)
		}
		effectiveRPID := ui.EffectiveRPID()
		if !isValidDomain(effectiveRPID) {
			return fmt.Errorf("[ui] passkey = true 时生效的 rp_id = %q 不能为 IP 地址或非法域名", effectiveRPID)
		}
	}
	return nil
}

func isValidDomain(host string) bool {
	if host == "" || len(host) > 253 || strings.ContainsAny(host, "/:@\\ \t\r\n") {
		return false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	if strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := range len(label) {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

func listenAddressesConflict(uiHost string, uiPort int, gwListen string) bool {
	gwHost, gwPortStr, err := net.SplitHostPort(gwListen)
	if err != nil {
		gwPort, perr := strconv.Atoi(gwListen)
		if perr != nil {
			return false
		}
		return gwPort == uiPort
	}
	gwPort, err := strconv.Atoi(gwPortStr)
	if err != nil || gwPort != uiPort {
		return false
	}
	norm := func(h string) string {
		h = strings.ToLower(strings.TrimSpace(h))
		if h == "" || h == "0.0.0.0" || h == "::" || h == "*" {
			return ""
		}
		if addr, err := netip.ParseAddr(h); err == nil {
			return addr.Unmap().String()
		}
		return h
	}
	nh1, nh2 := norm(uiHost), norm(gwHost)
	return nh1 == "" || nh2 == "" || nh1 == nh2
}
