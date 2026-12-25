package layout

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"bearbot/daemon/internal/config"
)

const (
	ToolsFlag   = "+grep,+find,+ls"
	NoJitiCache = "JITI_FS_CACHE=false"
	RootPATH    = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
)

func (p Paths) AgentArgs(sessionID string) []string {
	return []string{"--mode", "rpc", "--session-id", sessionID, "--session-dir", p.AgentSessionsDir, "--tools", ToolsFlag, "-e", p.BearbotIMExt, "-e", p.BearbotTelemetryExt, "-e", p.BearbotSubagentExt, "-e", p.BearbotWorkflowExt, "-e", p.BearbotTaskMonitorExt}
}
func (p Paths) TrialArgs() []string {
	return []string{"--mode", "rpc", "--no-session", "--tools", ToolsFlag, "-e", p.BearbotIMExt, "-e", p.BearbotSubagentExt, "-e", p.BearbotWorkflowExt}
}
func (p Paths) RecoveryArgs(incidentID string) []string {
	return []string{
		"--mode", "rpc", "-ne", "-e", p.RecoveryExt, "--tools", ToolsFlag,
		"-ns", "--skill", p.RecoverySkill, "-np", "-nc", "-na",
		"--session-dir", p.RecoverySessionsDir, "--session-id", incidentID,
	}
}
func (p Paths) RecoveryCwd() string   { return p.SnapshotWorkTree }
func (p Paths) GatewayArgs() []string { return []string{p.GatewayMain, "--config", p.GatewayConfig} }
func (p Paths) GatewayCwd() string    { return filepath.Join(p.InstallDir, "gateway") }
func (p Paths) LoginArgs() []string   { return []string{"-ne"} }

func ms(d time.Duration) string { return strconv.FormatInt(d.Milliseconds(), 10) }

func inherited() []string {
	var out []string
	for _, k := range []string{"TZ", "LANG"} {
		if v, ok := os.LookupEnv(k); ok {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func appendMap(env []string, m map[string]string) []string {
	for _, k := range slices.Sorted(maps.Keys(m)) {
		env = append(env, k+"="+m[k])
	}
	return env
}

func (p Paths) vaultEnv(cfg *config.Config) []string {
	if cfg == nil || !cfg.Vault.Enabled {
		return nil
	}
	return []string{
		"SSL_CERT_FILE=" + p.VaultCABundle, "CURL_CA_BUNDLE=" + p.VaultCABundle,
		"REQUESTS_CA_BUNDLE=" + p.VaultCABundle, "GIT_SSL_CAINFO=" + p.VaultCABundle,
		"PIP_CERT=" + p.VaultCABundle, "NPM_CONFIG_CAFILE=" + p.VaultCABundle,
		"NODE_EXTRA_CA_CERTS=" + p.VaultRootCert, "UV_SYSTEM_CERTS=true",
	}
}

func (p Paths) piEnv(cfg *config.Config, middle []string, extra map[string]string) []string {
	env := []string{"HOME=" + p.BearbotHome, "PATH=" + p.ChildPATH(), "VIRTUAL_ENV=" + p.PythonVenv, "UV_LINK_MODE=copy"}
	env = append(env, middle...)
	env = append(env, p.vaultEnv(cfg)...)
	env = append(env, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0="+p.SnapshotsGit)
	return appendMap(append(env, inherited()...), extra)
}

func (p Paths) AgentEnv(cfg *config.Config) []string {
	env := p.piEnv(cfg, []string{
		"PI_CODING_AGENT_DIR=" + p.AgentDir, "PI_SKIP_VERSION_CHECK=1", NoJitiCache,
		"BEARBOT_WORKSPACE_DIR=" + p.WorkspaceDir, "BEARBOT_GATEWAY_SOCKET=" + p.GatewaySock, "BEARBOT_AGENT_SOCKET=" + p.AgentSock,
		"BEARBOT_CLASSIFIER_MODEL=" + cfg.Classifier.Model,
		"BEARBOT_CLASSIFIER_TIMEOUT=" + ms(cfg.Classifier.Timeout),
		"BEARBOT_CLASSIFIER_RULES_MAX_BYTES=" + strconv.FormatInt(cfg.Classifier.RulesMaxBytes, 10),
		"BEARBOT_OBSERVE_LIMIT=" + strconv.Itoa(cfg.Bridge.ObserveLimit),
		"BEARBOT_QUEUED_SUMMARY_AFTER=" + strconv.Itoa(cfg.Bridge.QueuedSummaryAfter),
		"BEARBOT_HOLD_WARN_AFTER=" + ms(cfg.Bridge.HoldWarnAfter),
		"BEARBOT_ERROR_NOTICE=" + cfg.Bridge.ErrorNotice,
	}, cfg.Agent.Env)
	if !cfg.UI.Enabled {
		env = append(env, "BEARBOT_TELEMETRY_DISABLED=1")
	} else if cfg.UI.BaseURL != "" {
		env = append(env, "BEARBOT_UI_URL="+cfg.UI.BaseURL)
	}
	return env
}

func (p Paths) TrialEnv(cfg *config.Config) []string {
	return append(p.AgentEnv(cfg), "BEARBOT_TRIAL=1")
}

func (p Paths) RecoveryEnv(cfg *config.Config, incidentID string) []string {
	return p.piEnv(cfg, []string{
		"PI_SKIP_VERSION_CHECK=1", NoJitiCache, "PI_CODING_AGENT_DIR=" + p.RecoveryAgentDir,
		"BEARBOT_AGENT_SOCKET=" + p.AgentSock, "BEARBOT_INCIDENT_ID=" + incidentID,
	}, cfg.Recovery.Env)
}

func (p Paths) GatewayEnv(cfg *config.Config) []string {
	return appendMap(append([]string{"PATH=" + p.ChildPATH(), "HOME=" + p.GatewayDataDir, "NODE_ENV=production"}, inherited()...), cfg.Gateway.Env)
}

func (p Paths) ToolEnv(cfg *config.Config) []string {
	return append(append([]string{"HOME=" + p.BearbotHome, "PATH=" + p.ChildPATH()}, p.vaultEnv(cfg)...), inherited()...)
}

func (p Paths) RootEnv() []string { return append([]string{"PATH=" + RootPATH}, inherited()...) }
