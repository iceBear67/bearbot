package layout_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/testenv"
)

func TestProductionPaths(t *testing.T) {
	p, err := layout.NewPaths("/")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"Root":                    "/",
		"ProfileDir":              "/bearbot/profile",
		"AgentDir":                "/bearbot/profile/agent",
		"AgentSessionsDir":        "/bearbot/profile/agent/sessions/--bearbot-workspace--",
		"ProfileBin":              "/bearbot/profile/bin",
		"PythonVenv":              "/bearbot/profile/python",
		"SysDir":                  "/bearbot/profile/bearbot",
		"DaemonDir":               "/bearbot/profile/bearbot/daemon",
		"GatewayDataDir":          "/bearbot/profile/bearbot/gateway",
		"LogsDir":                 "/bearbot/profile/bearbot/logs",
		"IncidentsDir":            "/bearbot/profile/bearbot/incidents",
		"RecoverySessionsDir":     "/bearbot/profile/bearbot/recovery-sessions",
		"ChecksDir":               "/bearbot/profile/bearbot/checks",
		"SnapshotsGit":            "/bearbot/profile/bearbot/snapshots.git",
		"SnapshotWorkTree":        "/bearbot",
		"WorkspaceDir":            "/bearbot/workspace",
		"ConfigDir":               "/bearbot/config",
		"RecoveryOverrideDir":     "/bearbot/config/recovery",
		"RunDir":                  "/run/bearbot",
		"GatewaySock":             "/run/bearbot/gateway.sock",
		"GatewayCtlSock":          "/run/bearbot/gateway-ctl.sock",
		"AgentSock":               "/run/bearbot/agent.sock",
		"AdminSock":               "/run/bearbot/admin.sock",
		"VaultCtlSock":            "/run/bearbot/vault-ctl.sock",
		"UICtlSock":               "/run/bearbot/ui-ctl.sock",
		"GatewayConfig":           "/run/bearbot/gateway.json",
		"RecoveryAgentDir":        "/run/bearbot/recovery/agent",
		"VaultDir":                "/run/bearbot/vault",
		"VaultCADir":              "/run/bearbot/vault-ca",
		"InstallDir":              "/opt/bearbot",
		"GatewayMain":             "/opt/bearbot/gateway/dist/main.js",
		"BearbotIMExt":            "/opt/bearbot/extensions/bearbot-im",
		"BearbotTelemetryExt":     "/opt/bearbot/extensions/bearbot-telemetry",
		"BearbotSubagentExt":      "/opt/bearbot/extensions/bearbot-subagent",
		"BearbotWorkflowExt":      "/opt/bearbot/extensions/bearbot-workflow",
		"BearbotTaskMonitorExt":   "/opt/bearbot/extensions/bearbot-task-monitor",
		"RecoveryExt":             "/opt/bearbot/extensions/bearbot-recovery",
		"SDKFile":                 "/opt/bearbot/sdk/index.ts",
		"SkillsDir":               "/opt/bearbot/skills",
		"RecoverySkill":           "/opt/bearbot/skills/bearbot-recovery",
		"RecoveryProfileTemplate": "/opt/bearbot/recovery-profile",
		"Tsc":                     "/opt/bearbot/toolchain/node_modules/.bin/tsc",
		"ToolchainTypes":          "/opt/bearbot/toolchain/node_modules/@types",
		"PiBin":                   "/usr/local/bin/pi",
		"PiPackage":               "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
		"Python":                  "/usr/local/bin/python3.14",
		"Uv":                      "/usr/local/bin/uv",
		"VaultBin":                "/usr/local/bin/bearbot-vault",
		"UIBin":                   "/usr/local/bin/bearbot-ui",
		"BearbotHome":             "/home/bearbot",
		"SystemCABundle":          "/etc/ssl/certs/ca-certificates.crt",
		"VaultRootCert":           "/usr/local/share/ca-certificates/bearbot-vault.crt",
		"DefaultConfigFile":       "/bearbot/config/bearbot.toml",
		"StateFile":               "/bearbot/profile/bearbot/daemon/state.json",
		"TelemetryDB":             "/bearbot/profile/bearbot/daemon/telemetry.db",
		"ClassifierTurnDir":       "/bearbot/profile/bearbot/daemon/classifier-turn",
		"GatewayDB":               "/bearbot/profile/bearbot/gateway/gateway.db",
		"ConsoleFilesDir":         "/bearbot/profile/bearbot/gateway/console-files",
		"DaemonLog":               "/bearbot/profile/bearbot/logs/daemon.log",
		"GatewayLog":              "/bearbot/profile/bearbot/logs/gateway.log",
		"AgentStderrLog":          "/bearbot/profile/bearbot/logs/agent/stderr.log",
		"AgentRPCEventsLog":       "/bearbot/profile/bearbot/logs/agent/rpc-events.jsonl",
		"AgentClassifierLog":      "/bearbot/profile/bearbot/logs/agent/classifier.jsonl",
		"AgentExitsLog":           "/bearbot/profile/bearbot/logs/agent/exits.jsonl",
		"RecoveryLogDir":          "/bearbot/profile/bearbot/logs/recovery",
		"AgentSettingsFile":       "/bearbot/profile/agent/settings.json",
		"AgentModelsFile":         "/bearbot/profile/agent/models.json",
		"AgentsMD":                "/bearbot/workspace/AGENTS.md",
		"ClassifierMD":            "/bearbot/workspace/CLASSIFIER.md",
		"PythonBin":               "/bearbot/profile/python/bin/python",
		"VaultCABundle":           "/run/bearbot/vault-ca/ca-bundle.pem",
		"VaultDB":                 "/bearbot/config/vault.db",
		"VaultAuditDB":            "/bearbot/config/vault-audit.db",
		"UIAuthDB":                "/bearbot/config/ui-auth.db",
		"VaultLog":                "/bearbot/profile/bearbot/logs/vault.log",
		"UILog":                   "/bearbot/profile/bearbot/logs/ui.log",
	}
	got := map[string]string{
		"Root": p.Root, "ProfileDir": p.ProfileDir, "AgentDir": p.AgentDir, "AgentSessionsDir": p.AgentSessionsDir,
		"ProfileBin": p.ProfileBin, "PythonVenv": p.PythonVenv, "SysDir": p.SysDir, "DaemonDir": p.DaemonDir,
		"GatewayDataDir": p.GatewayDataDir, "LogsDir": p.LogsDir, "IncidentsDir": p.IncidentsDir,
		"RecoverySessionsDir": p.RecoverySessionsDir, "ChecksDir": p.ChecksDir, "SnapshotsGit": p.SnapshotsGit,
		"SnapshotWorkTree": p.SnapshotWorkTree, "WorkspaceDir": p.WorkspaceDir, "ConfigDir": p.ConfigDir,
		"RecoveryOverrideDir": p.RecoveryOverrideDir, "RunDir": p.RunDir, "GatewaySock": p.GatewaySock,
		"GatewayCtlSock": p.GatewayCtlSock, "AgentSock": p.AgentSock, "AdminSock": p.AdminSock,
		"VaultCtlSock": p.VaultCtlSock, "UICtlSock": p.UICtlSock, "GatewayConfig": p.GatewayConfig, "RecoveryAgentDir": p.RecoveryAgentDir,
		"VaultDir": p.VaultDir, "VaultCADir": p.VaultCADir, "InstallDir": p.InstallDir,
		"GatewayMain": p.GatewayMain, "BearbotIMExt": p.BearbotIMExt, "BearbotTelemetryExt": p.BearbotTelemetryExt, "BearbotSubagentExt": p.BearbotSubagentExt, "BearbotWorkflowExt": p.BearbotWorkflowExt, "BearbotTaskMonitorExt": p.BearbotTaskMonitorExt, "RecoveryExt": p.RecoveryExt,
		"SDKFile": p.SDKFile, "SkillsDir": p.SkillsDir, "RecoverySkill": p.RecoverySkill,
		"RecoveryProfileTemplate": p.RecoveryProfileTemplate, "Tsc": p.Tsc, "ToolchainTypes": p.ToolchainTypes,
		"PiBin": p.PiBin, "PiPackage": p.PiPackage, "Python": p.Python, "Uv": p.Uv, "VaultBin": p.VaultBin, "UIBin": p.UIBin,
		"BearbotHome": p.BearbotHome, "SystemCABundle": p.SystemCABundle, "VaultRootCert": p.VaultRootCert,
		"DefaultConfigFile": p.DefaultConfigFile, "StateFile": p.StateFile, "TelemetryDB": p.TelemetryDB, "ClassifierTurnDir": p.ClassifierTurnDir,
		"GatewayDB": p.GatewayDB, "ConsoleFilesDir": p.ConsoleFilesDir, "DaemonLog": p.DaemonLog,
		"GatewayLog": p.GatewayLog, "AgentStderrLog": p.AgentStderrLog, "AgentRPCEventsLog": p.AgentRPCEventsLog,
		"AgentClassifierLog": p.AgentClassifierLog, "AgentExitsLog": p.AgentExitsLog,
		"RecoveryLogDir": p.RecoveryLogDir, "AgentSettingsFile": p.AgentSettingsFile,
		"AgentModelsFile": p.AgentModelsFile, "AgentsMD": p.AgentsMD, "ClassifierMD": p.ClassifierMD,
		"PythonBin": p.PythonBin, "VaultCABundle": p.VaultCABundle, "VaultDB": p.VaultDB,
		"VaultAuditDB": p.VaultAuditDB, "UIAuthDB": p.UIAuthDB, "VaultLog": p.VaultLog, "UILog": p.UILog,
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("%s = %q, want %q", k, got[k], w)
		}
	}
	if path := p.ChildPATH(); path != "/bearbot/profile/bin:/bearbot/profile/python/bin:/usr/local/bin:/usr/bin:/bin" {
		t.Errorf("ChildPATH = %q", path)
	}
	if p.RecoveryLog("inc-20261027083000") != "/bearbot/profile/bearbot/logs/recovery/inc-20261027083000.log" {
		t.Errorf("RecoveryLog = %q", p.RecoveryLog("inc-20261027083000"))
	}
	if _, err := layout.NewPaths("relative"); err == nil {
		t.Error("relative root accepted")
	}
}

func TestRootPrefix(t *testing.T) {
	p, err := layout.NewPaths("/tmp/bb123")
	if err != nil {
		t.Fatal(err)
	}
	if p.AgentSessionsDir != "/tmp/bb123/bearbot/profile/agent/sessions/--tmp-bb123-bearbot-workspace--" {
		t.Errorf("AgentSessionsDir = %q", p.AgentSessionsDir)
	}
	want := "/tmp/bb123/bearbot/profile/bin:/tmp/bb123/bearbot/profile/python/bin:/tmp/bb123/usr/local/bin:/usr/local/bin:/usr/bin:/bin"
	if path := p.ChildPATH(); path != want {
		t.Errorf("ChildPATH = %q", path)
	}
	if rel, err := p.WorkTreeRel("/tmp/bb123/bearbot/workspace/.pi/x.ts"); err != nil || rel != "workspace/.pi/x.ts" {
		t.Errorf("WorkTreeRel = %q, %v", rel, err)
	}
	if _, err := p.WorkTreeRel("/tmp/bb123/other"); err == nil {
		t.Error("path outside the work tree accepted")
	}
}

func testConfig(t *testing.T) *config.Config {
	t.Helper()
	e := testenv.New(t)
	c := testenv.DefaultConfig()
	c.AgentEnv = map[string]string{"ZED": "z", "ANTHROPIC_API_KEY": "sk-1"}
	c.GatewayEnv = map[string]string{"GW_B": "b", "GW_A": "a"}
	c.RecoveryEnv = map[string]string{"ANTHROPIC_API_KEY": "sk-2"}
	c.ClassifierTimeout = "15s"
	c.HoldWarnAfter = "10m"
	c.ObserveLimit = 30
	c.RulesMaxBytes = 32768
	c.ClassifierModel = "anthropic/claude-haiku-4-5-20251001"
	e.WriteConfig(t, c)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestAgentEnvAndArgs(t *testing.T) {
	cfg := testConfig(t)
	t.Setenv("TZ", "Asia/Shanghai")
	t.Setenv("LANG", "zh_CN.UTF-8")
	p, _ := layout.NewPaths("/")
	want := []string{
		"HOME=/home/bearbot",
		"PATH=/bearbot/profile/bin:/bearbot/profile/python/bin:/usr/local/bin:/usr/bin:/bin",
		"VIRTUAL_ENV=/bearbot/profile/python",
		"UV_LINK_MODE=copy",
		"PI_CODING_AGENT_DIR=/bearbot/profile/agent",
		"PI_SKIP_VERSION_CHECK=1",
		"JITI_FS_CACHE=false",
		"BEARBOT_WORKSPACE_DIR=/bearbot/workspace",
		"BEARBOT_GATEWAY_SOCKET=/run/bearbot/gateway.sock",
		"BEARBOT_AGENT_SOCKET=/run/bearbot/agent.sock",
		"BEARBOT_CLASSIFIER_MODEL=anthropic/claude-haiku-4-5-20251001",
		"BEARBOT_CLASSIFIER_TIMEOUT=15000",
		"BEARBOT_CLASSIFIER_RULES_MAX_BYTES=32768",
		"BEARBOT_OBSERVE_LIMIT=30",
		"BEARBOT_QUEUED_SUMMARY_AFTER=10",
		"BEARBOT_HOLD_WARN_AFTER=600000",
		"BEARBOT_ERROR_NOTICE=处理时出现错误，已通知管理员。",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=safe.directory",
		"GIT_CONFIG_VALUE_0=/bearbot/profile/bearbot/snapshots.git",
		"TZ=Asia/Shanghai",
		"LANG=zh_CN.UTF-8",
		"ANTHROPIC_API_KEY=sk-1",
		"ZED=z",
		"BEARBOT_TELEMETRY_DISABLED=1",
	}
	if got := p.AgentEnv(cfg); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("AgentEnv =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if got := p.TrialEnv(cfg); got[len(got)-1] != "BEARBOT_TRIAL=1" || len(got) != len(want)+1 {
		t.Errorf("TrialEnv = %q", got)
	}
	wantRecovery := []string{
		"HOME=/home/bearbot",
		"PATH=/bearbot/profile/bin:/bearbot/profile/python/bin:/usr/local/bin:/usr/bin:/bin",
		"VIRTUAL_ENV=/bearbot/profile/python",
		"UV_LINK_MODE=copy",
		"PI_SKIP_VERSION_CHECK=1",
		"JITI_FS_CACHE=false",
		"PI_CODING_AGENT_DIR=/run/bearbot/recovery/agent",
		"BEARBOT_AGENT_SOCKET=/run/bearbot/agent.sock",
		"BEARBOT_INCIDENT_ID=inc-20261027083000",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=safe.directory",
		"GIT_CONFIG_VALUE_0=/bearbot/profile/bearbot/snapshots.git",
		"TZ=Asia/Shanghai",
		"LANG=zh_CN.UTF-8",
		"ANTHROPIC_API_KEY=sk-2",
	}
	if got := p.RecoveryEnv(cfg, "inc-20261027083000"); strings.Join(got, "\n") != strings.Join(wantRecovery, "\n") {
		t.Errorf("RecoveryEnv = %q", got)
	}
	if got := strings.Join(p.GatewayEnv(cfg), " "); got != "PATH=/bearbot/profile/bin:/bearbot/profile/python/bin:/usr/local/bin:/usr/bin:/bin HOME=/bearbot/profile/bearbot/gateway NODE_ENV=production TZ=Asia/Shanghai LANG=zh_CN.UTF-8 GW_A=a GW_B=b" {
		t.Errorf("GatewayEnv = %q", got)
	}
	if got := strings.Join(p.AgentArgs("bearbot-20261027083000-1a2b3c4d"), " "); got != "--mode rpc --session-id bearbot-20261027083000-1a2b3c4d --session-dir /bearbot/profile/agent/sessions/--bearbot-workspace-- --tools +grep,+find,+ls -e /opt/bearbot/extensions/bearbot-im -e /opt/bearbot/extensions/bearbot-telemetry -e /opt/bearbot/extensions/bearbot-subagent -e /opt/bearbot/extensions/bearbot-workflow -e /opt/bearbot/extensions/bearbot-task-monitor" {
		t.Errorf("AgentArgs = %q", got)
	}
	if got := strings.Join(p.TrialArgs(), " "); got != "--mode rpc --no-session --tools +grep,+find,+ls -e /opt/bearbot/extensions/bearbot-im -e /opt/bearbot/extensions/bearbot-subagent -e /opt/bearbot/extensions/bearbot-workflow" {
		t.Errorf("TrialArgs = %q", got)
	}
	if got := strings.Join(p.RecoveryArgs("inc-20261027083000"), " "); got != "--mode rpc -ne -e /opt/bearbot/extensions/bearbot-recovery --tools +grep,+find,+ls -ns --skill /opt/bearbot/skills/bearbot-recovery -np -nc -na --session-dir /bearbot/profile/bearbot/recovery-sessions --session-id inc-20261027083000" {
		t.Errorf("RecoveryArgs = %q", got)
	}
	if got := strings.Join(p.GatewayArgs(), " "); got != "/opt/bearbot/gateway/dist/main.js --config /run/bearbot/gateway.json" {
		t.Errorf("GatewayArgs = %q", got)
	}
	if p.GatewayCwd() != "/opt/bearbot/gateway" || p.RecoveryCwd() != "/bearbot" {
		t.Errorf("cwd = %q %q", p.GatewayCwd(), p.RecoveryCwd())
	}
}

func TestEnvWithoutTZ(t *testing.T) {
	cfg := testConfig(t)
	t.Setenv("TZ", "")
	os.Unsetenv("TZ")
	t.Setenv("LANG", "")
	os.Unsetenv("LANG")
	p, _ := layout.NewPaths("/")
	for _, kv := range p.AgentEnv(cfg) {
		if strings.HasPrefix(kv, "TZ=") || strings.HasPrefix(kv, "LANG=") {
			t.Errorf("unset variable passed: %s", kv)
		}
	}
}

func mode(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode()
}

func TestInit(t *testing.T) {
	e := testenv.New(t)
	u := e.Users(t)
	ctx := context.Background()
	res, err := layout.Init(ctx, e.Paths, u)
	if err != nil {
		t.Fatal(err)
	}
	if !res.WroteSettings || !res.WroteTemplates || !res.CreatedVenv || res.PythonVersion == "" {
		t.Fatalf("result = %+v", res)
	}
	for _, d := range e.Paths.Dirs() {
		m := mode(t, d.Path)
		if !m.IsDir() || m&(os.ModePerm|os.ModeSetgid|os.ModeSticky) != d.Mode {
			t.Errorf("%s mode %v, want %v", d.Path, m, d.Mode)
		}
	}
	if m := mode(t, e.Paths.WorkspaceDir); m&os.ModeSetgid == 0 || m.Perm() != 0o770 {
		t.Errorf("workspace mode %v", m)
	}
	if m := mode(t, e.Paths.RunDir); m&os.ModeSticky == 0 {
		t.Errorf("run dir mode %v", m)
	}
	if m := mode(t, e.Paths.PythonVenv); m.Perm() != 0o775 {
		t.Errorf("venv mode %v", m)
	}
	settings, err := os.ReadFile(e.Paths.AgentSettingsFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(settings) != "{\n  \"quietStartup\": true,\n  \"defaultProjectTrust\": \"never\"\n}\n" {
		t.Errorf("settings.json = %q", settings)
	}
	if m := mode(t, e.Paths.AgentSettingsFile); m.Perm() != 0o664 {
		t.Errorf("settings mode %v", m)
	}
	agents, _ := os.ReadFile(e.Paths.AgentsMD)
	if !strings.HasPrefix(string(agents), "# 记忆\n\n## 用途\n") || !strings.Contains(string(agents), "<!-- 犯过的错误与修复方式 -->\n") {
		t.Errorf("AGENTS.md = %q", agents)
	}
	classifier, _ := os.ReadFile(e.Paths.ClassifierMD)
	if !strings.HasPrefix(string(classifier), "# classifier 补充规则\n") || !strings.HasSuffix(string(classifier), "## 禁止成员进行的操作\n") {
		t.Errorf("CLASSIFIER.md = %q", classifier)
	}
	if _, err := os.Stat(filepath.Join(e.Paths.PythonVenv, "bin", "pip")); err != nil {
		t.Errorf("venv without pip: %v", err)
	}

	if err := os.WriteFile(e.Paths.AgentSettingsFile, []byte("{\"x\":1}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(e.Paths.ClassifierMD); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(e.Paths.LogsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	res, err = layout.Init(ctx, e.Paths, u)
	if err != nil {
		t.Fatal(err)
	}
	if res.WroteSettings || res.WroteTemplates || res.CreatedVenv || len(res.CreatedDirs) != 0 {
		t.Fatalf("second result = %+v", res)
	}
	if data, _ := os.ReadFile(e.Paths.AgentSettingsFile); string(data) != "{\"x\":1}\n" {
		t.Errorf("settings rewritten: %q", data)
	}
	if _, err := os.Stat(e.Paths.ClassifierMD); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("template written into a non-empty workspace")
	}
	if m := mode(t, e.Paths.LogsDir); m.Perm() != 0o755 {
		t.Errorf("logs mode not corrected: %v", m)
	}
}

func TestInitErrors(t *testing.T) {
	ctx := context.Background()
	t.Run("missing mount point", func(t *testing.T) {
		e := testenv.New(t)
		if err := os.Remove(e.ConfigPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(e.Paths.ConfigDir); err != nil {
			t.Fatal(err)
		}
		_, err := layout.Init(ctx, e.Paths, e.Users(t))
		if err == nil || !strings.Contains(err.Error(), "挂载点") || !strings.Contains(err.Error(), e.Paths.ConfigDir) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("file instead of directory", func(t *testing.T) {
		e := testenv.New(t)
		if err := os.MkdirAll(e.Paths.SysDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(e.Paths.LogsDir, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		_, err := layout.Init(ctx, e.Paths, e.Users(t))
		if err == nil || !strings.Contains(err.Error(), e.Paths.LogsDir) || !strings.Contains(err.Error(), "普通文件") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("symlink instead of directory", func(t *testing.T) {
		e := testenv.New(t)
		if err := os.Symlink("/tmp", e.Paths.AgentDir); err != nil {
			t.Fatal(err)
		}
		_, err := layout.Init(ctx, e.Paths, e.Users(t))
		if err == nil || !strings.Contains(err.Error(), "符号链接") {
			t.Fatalf("err = %v", err)
		}
	})
}

func otherPython(t *testing.T, e *testenv.Env) string {
	t.Helper()
	ctx := context.Background()
	env := append(os.Environ(), "UV_PYTHON_DOWNLOADS=never")
	for _, v := range []string{"3.13", "3.12", "3.11", "3.15"} {
		res, err := proc.Run(ctx, proc.RunSpec{Path: e.Paths.Uv, Args: []string{"python", "find", "--managed-python", v}, Env: env, Dir: "/", Timeout: 30 * time.Second})
		if err != nil {
			t.Fatal(err)
		}
		if res.OK() {
			return strings.TrimSpace(string(res.Stdout))
		}
	}
	dir := t.TempDir()
	if _, err := proc.RunChecked(ctx, proc.RunSpec{Path: e.Paths.Uv, Args: []string{"python", "install", "--install-dir", dir, "3.13"}, Env: os.Environ(), Dir: "/", Timeout: 10 * time.Minute}); err != nil {
		t.Fatal(err)
	}
	res, err := proc.RunChecked(ctx, proc.RunSpec{Path: e.Paths.Uv, Args: []string{"python", "find", "3.13"}, Env: append(os.Environ(), "UV_PYTHON_INSTALL_DIR="+dir), Dir: "/", Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(res.Stdout))
}

func TestPythonVersionChangeAndRebuild(t *testing.T) {
	e := testenv.New(t)
	u := e.Users(t)
	ctx := context.Background()
	if _, err := layout.Init(ctx, e.Paths, u); err != nil {
		t.Fatal(err)
	}
	if _, err := proc.RunChecked(ctx, proc.RunSpec{
		Path:    e.Paths.Uv,
		Args:    []string{"pip", "install", "six==1.17.0"},
		Env:     append(e.Paths.ToolEnv(nil), "VIRTUAL_ENV="+e.Paths.PythonVenv, "UV_LINK_MODE=copy"),
		Dir:     e.Paths.BearbotHome,
		Timeout: 10 * time.Minute,
	}); err != nil {
		t.Fatal(err)
	}
	oldVersion, err := layout.CheckPython(ctx, e.Paths, u)
	if err != nil {
		t.Fatal(err)
	}

	other := otherPython(t, e)
	if err := os.Remove(e.Paths.Python); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, e.Paths.Python); err != nil {
		t.Fatal(err)
	}
	_, err = layout.Init(ctx, e.Paths, u)
	var mismatch *layout.PythonMismatchError
	if !errors.As(err, &mismatch) {
		t.Fatalf("Init after the interpreter change: %v", err)
	}
	if !strings.Contains(err.Error(), layout.RebuildCommand) || !strings.Contains(err.Error(), "版本") {
		t.Fatalf("message = %q", err)
	}

	var out bytes.Buffer
	if err := layout.PythonRebuild(ctx, e.Paths, u, &out); err != nil {
		t.Fatalf("rebuild: %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "six==1.17.0") {
		t.Errorf("rebuild output = %s", out.String())
	}
	backups, _ := filepath.Glob(filepath.Join(e.Paths.ProfileDir, "python.*.old"))
	if len(backups) != 1 || !strings.Contains(backups[0], "python.3.14") {
		t.Fatalf("backups = %v", backups)
	}
	newVersion, err := layout.CheckPython(ctx, e.Paths, u)
	if err != nil {
		t.Fatalf("check after rebuild: %v", err)
	}
	if newVersion == oldVersion {
		t.Fatalf("version did not change: %s", newVersion)
	}
	res, err := proc.RunChecked(ctx, proc.RunSpec{Path: e.Paths.PythonBin, Args: []string{"-c", "import six; print(six.__version__)"}, Env: e.Paths.ToolEnv(nil), Dir: "/", Timeout: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(res.Stdout)) != "1.17.0" {
		t.Fatalf("six = %q", res.Stdout)
	}
	if _, err := layout.Init(ctx, e.Paths, u); err != nil {
		t.Fatalf("Init after rebuild: %v", err)
	}

	if err := os.MkdirAll(filepath.Join(e.Paths.ProfileDir, "python."+venvVersion(t, e.Paths.PythonVenv)+".old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := layout.PythonRebuild(ctx, e.Paths, u, &out); err == nil || !strings.Contains(err.Error(), "已经存在") {
		t.Fatalf("rebuild over an existing backup: %v", err)
	}
}

func venvVersion(t *testing.T, venv string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(venv, "pyvenv.cfg"))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok && strings.TrimSpace(k) == "version_info" {
			return strings.TrimSpace(v)
		}
	}
	t.Fatalf("no version_info in %s", data)
	return ""
}

func TestBrokenVenv(t *testing.T) {
	e := testenv.New(t)
	u := e.Users(t)
	ctx := context.Background()
	if _, err := layout.Init(ctx, e.Paths, u); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(e.Paths.PythonBin); err != nil {
		t.Fatal(err)
	}
	_, err := layout.Init(ctx, e.Paths, u)
	var mismatch *layout.PythonMismatchError
	if !errors.As(err, &mismatch) || !strings.Contains(err.Error(), "无法执行虚拟环境") {
		t.Fatalf("err = %v", err)
	}
}

func TestVaultEnv(t *testing.T) {
	t.Setenv("TZ", "Asia/Shanghai")
	t.Setenv("LANG", "zh_CN.UTF-8")
	p, err := layout.NewPaths("/")
	if err != nil {
		t.Fatal(err)
	}
	disabled, err := config.Parse([]byte("[platforms.telegram]\nenabled = false\n"))
	if err != nil {
		t.Fatal(err)
	}
	enabled, err := config.Parse([]byte("[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n"))
	if err != nil {
		t.Fatal(err)
	}
	vaultVars := map[string]string{
		"SSL_CERT_FILE":       "/run/bearbot/vault-ca/ca-bundle.pem",
		"CURL_CA_BUNDLE":      "/run/bearbot/vault-ca/ca-bundle.pem",
		"REQUESTS_CA_BUNDLE":  "/run/bearbot/vault-ca/ca-bundle.pem",
		"GIT_SSL_CAINFO":      "/run/bearbot/vault-ca/ca-bundle.pem",
		"PIP_CERT":            "/run/bearbot/vault-ca/ca-bundle.pem",
		"NPM_CONFIG_CAFILE":   "/run/bearbot/vault-ca/ca-bundle.pem",
		"NODE_EXTRA_CA_CERTS": "/usr/local/share/ca-certificates/bearbot-vault.crt",
		"UV_SYSTEM_CERTS":     "true",
	}
	envs := map[string]func(*config.Config) []string{
		"AgentEnv":    func(c *config.Config) []string { return p.AgentEnv(c) },
		"TrialEnv":    func(c *config.Config) []string { return p.TrialEnv(c) },
		"RecoveryEnv": func(c *config.Config) []string { return p.RecoveryEnv(c, "inc-20261027083000") },
		"ToolEnv":     func(c *config.Config) []string { return p.ToolEnv(c) },
	}
	for name, envFunc := range envs {
		check := func(c *config.Config, wantPresent bool) {
			t.Helper()
			values := map[string][]string{}
			for _, kv := range envFunc(c) {
				k, v, ok := strings.Cut(kv, "=")
				if !ok {
					t.Fatalf("%s: malformed environment entry %q", name, kv)
				}
				values[k] = append(values[k], v)
			}
			for k, want := range vaultVars {
				got := values[k]
				if !wantPresent {
					if len(got) != 0 {
						t.Errorf("%s with vault disabled has %s=%v", name, k, got)
					}
					continue
				}
				if len(got) != 1 || got[0] != want {
					t.Errorf("%s with vault enabled has %s=%v, want [%s]", name, k, got, want)
				}
			}
		}
		check(disabled, false)
		check(enabled, true)
	}
	for _, kv := range p.GatewayEnv(enabled) {
		k, _, _ := strings.Cut(kv, "=")
		if _, ok := vaultVars[k]; ok {
			t.Errorf("GatewayEnv has vault variable %s", kv)
		}
	}
}

func TestVaultUsers(t *testing.T) {
	rootless, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	if rootless.VaultExists || rootless.VaultGroup != 0 {
		t.Fatalf("rootless vault users = %+v", rootless)
	}
	if err := rootless.ValidateVault(); err == nil || !strings.Contains(err.Error(), "root") {
		t.Fatalf("rootless ValidateVault = %v", err)
	}
	if rootless.Credential(rootless.Bearbot) != nil {
		t.Fatal("rootless credential is not nil")
	}

	u := &layout.Users{
		Root:         layout.User{Name: "root"},
		Bearbot:      layout.User{Name: "bearbot", UID: 1000, GID: 1000},
		Gateway:      layout.User{Name: "bearbot-gw", UID: 1001, GID: 1001, Groups: []uint32{1000}},
		Vault:        layout.User{Name: "bearbot-vault", UID: 1002, GID: 1002},
		VaultExists:  true,
		BearbotGroup: 1000,
		VaultGroup:   1002,
	}
	if err := u.ValidateVault(); err != nil {
		t.Fatalf("ValidateVault: %v", err)
	}
	cred := u.Credential(u.Bearbot)
	if cred == nil || cred.Uid != 1000 || cred.Gid != 1000 || cred.Groups == nil || len(cred.Groups) != 0 {
		t.Fatalf("bearbot credential = %+v", cred)
	}
	vaultCred := u.Credential(u.Vault)
	if vaultCred == nil || vaultCred.Uid != 1002 || vaultCred.Gid != 1002 || vaultCred.Groups == nil || len(vaultCred.Groups) != 0 {
		t.Fatalf("vault credential = %+v", vaultCred)
	}
	gwCred := u.Credential(u.Gateway)
	if gwCred == nil || gwCred.Uid != 1001 || gwCred.Gid != 1001 || len(gwCred.Groups) != 1 || gwCred.Groups[0] != 1000 {
		t.Fatalf("gateway credential = %+v", gwCred)
	}

	bad := []struct {
		name string
		mod  func(*layout.Users)
	}{
		{"no vault user", func(u *layout.Users) { u.VaultExists = false }},
		{"vault primary bearbot group", func(u *layout.Users) { u.Vault.GID = 1000 }},
		{"vault supplementary bearbot group", func(u *layout.Users) { u.Vault.Groups = []uint32{1000} }},
		{"bearbot primary vault group", func(u *layout.Users) { u.Bearbot.GID = 1002 }},
		{"bearbot supplementary vault group", func(u *layout.Users) { u.Bearbot.Groups = []uint32{1002} }},
	}
	for _, c := range bad {
		clone := *u
		c.mod(&clone)
		if err := clone.ValidateVault(); err == nil {
			t.Errorf("%s: ValidateVault succeeded", c.name)
		}
	}
}

func TestUIUsers(t *testing.T) {
	rootless, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	if err := rootless.ValidateUI(); err != nil {
		t.Fatalf("rootless ValidateUI: %v", err)
	}
	u := &layout.Users{
		Root:         layout.User{Name: "root"},
		Bearbot:      layout.User{Name: "bearbot", UID: 1000, GID: 1000},
		Gateway:      layout.User{Name: "bearbot-gw", UID: 1001, GID: 1001, Groups: []uint32{1000}},
		Vault:        layout.User{Name: "bearbot-vault", UID: 1002, GID: 1002},
		VaultExists:  true,
		UI:           layout.User{Name: "bearbot-ui", UID: 1003, GID: 1003},
		UIExists:     true,
		BearbotGroup: 1000,
		VaultGroup:   1002,
		UIGroup:      1003,
	}
	if err := u.ValidateUI(); err != nil {
		t.Fatalf("ValidateUI: %v", err)
	}
	cred := u.Credential(u.UI)
	if cred == nil || cred.Uid != 1003 || cred.Gid != 1003 || cred.Groups == nil || len(cred.Groups) != 0 {
		t.Fatalf("ui credential = %+v", cred)
	}
	for _, tc := range []struct {
		name string
		mod  func(*layout.Users)
	}{
		{"missing ui user", func(x *layout.Users) { x.UIExists = false }},
		{"ui in bearbot group", func(x *layout.Users) { x.UI.Groups = []uint32{1000} }},
		{"ui in vault group", func(x *layout.Users) { x.UI.Groups = []uint32{1002} }},
	} {
		clone := *u
		tc.mod(&clone)
		if err := clone.ValidateUI(); err == nil {
			t.Errorf("%s: ValidateUI succeeded", tc.name)
		}
	}
}

func TestPythonRebuildRejectsUnsafePyvenvCfg(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (*testenv.Env, *layout.Users, string) {
		t.Helper()
		e := testenv.New(t)
		u := e.Users(t)
		if _, err := layout.Init(ctx, e.Paths, u); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(e.Paths.PythonVenv, 0o755); err != nil {
			t.Fatal(err)
		}
		cfgPath := filepath.Join(e.Paths.PythonVenv, "pyvenv.cfg")
		_ = os.Remove(cfgPath)
		return e, u, cfgPath
	}

	t.Run("symlink", func(t *testing.T) {
		e, u, cfgPath := setup(t)
		target := filepath.Join(e.Root, "secret.txt")
		if err := os.WriteFile(target, []byte("version_info = 3.14.10\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, cfgPath); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if err := layout.PythonRebuild(ctx, e.Paths, u, &out); err == nil {
			t.Fatal("符号链接 pyvenv.cfg 应报错")
		}
	})

	t.Run("fifo", func(t *testing.T) {
		e, u, cfgPath := setup(t)
		if err := syscall.Mkfifo(cfgPath, 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			var out bytes.Buffer
			done <- layout.PythonRebuild(ctx, e.Paths, u, &out)
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("FIFO pyvenv.cfg 应报错")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("FIFO pyvenv.cfg 阻塞了 PythonRebuild")
		}
	})

	t.Run("oversized", func(t *testing.T) {
		e, u, cfgPath := setup(t)
		big := "version_info = 3.14.10\n" + strings.Repeat("a", 1<<20+64)
		if err := os.WriteFile(cfgPath, []byte(big), 0o644); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if err := layout.PythonRebuild(ctx, e.Paths, u, &out); err == nil {
			t.Fatal("超长 pyvenv.cfg 应报错")
		}
	})

	t.Run("traversal-version", func(t *testing.T) {
		for _, ver := range []string{"../../../../etc/evil", "3.14/evil", "..", "3.14\\evil"} {
			e, u, cfgPath := setup(t)
			if err := os.WriteFile(cfgPath, []byte("version_info = "+ver+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			var out bytes.Buffer
			if err := layout.PythonRebuild(ctx, e.Paths, u, &out); err == nil {
				t.Fatalf("非法版本 %q 应报错", ver)
			}
		}
	})
}
