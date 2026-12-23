package layout

import (
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

type Paths struct {
	Root                    string
	ProfileDir              string `rel:"/bearbot/profile"`
	AgentDir                string `rel:"/bearbot/profile/agent"`
	AgentSessionsDir        string
	ProfileBin              string `rel:"/bearbot/profile/bin"`
	PythonVenv              string `rel:"/bearbot/profile/python"`
	SysDir                  string `rel:"/bearbot/profile/bearbot"`
	DaemonDir               string `rel:"/bearbot/profile/bearbot/daemon"`
	GatewayDataDir          string `rel:"/bearbot/profile/bearbot/gateway"`
	LogsDir                 string `rel:"/bearbot/profile/bearbot/logs"`
	IncidentsDir            string `rel:"/bearbot/profile/bearbot/incidents"`
	RecoverySessionsDir     string `rel:"/bearbot/profile/bearbot/recovery-sessions"`
	ChecksDir               string `rel:"/bearbot/profile/bearbot/checks"`
	SnapshotsGit            string `rel:"/bearbot/profile/bearbot/snapshots.git"`
	SnapshotWorkTree        string `rel:"/bearbot"`
	WorkspaceDir            string `rel:"/bearbot/workspace"`
	ConfigDir               string `rel:"/bearbot/config"`
	RecoveryOverrideDir     string `rel:"/bearbot/config/recovery"`
	RunDir                  string `rel:"/run/bearbot"`
	GatewaySock             string `rel:"/run/bearbot/gateway.sock"`
	GatewayCtlSock          string `rel:"/run/bearbot/gateway-ctl.sock"`
	AgentSock               string `rel:"/run/bearbot/agent.sock"`
	AdminSock               string `rel:"/run/bearbot/admin.sock"`
	VaultCtlSock            string `rel:"/run/bearbot/vault-ctl.sock"`
	UICtlSock               string `rel:"/run/bearbot/ui-ctl.sock"`
	GatewayConfig           string `rel:"/run/bearbot/gateway.json"`
	RecoveryAgentDir        string `rel:"/run/bearbot/recovery/agent"`
	VaultDir                string `rel:"/run/bearbot/vault"`
	VaultCADir              string `rel:"/run/bearbot/vault-ca"`
	InstallDir              string `rel:"/opt/bearbot"`
	GatewayMain             string `rel:"/opt/bearbot/gateway/dist/main.js"`
	BearbotIMExt            string `rel:"/opt/bearbot/extensions/bearbot-im"`
	BearbotTelemetryExt     string `rel:"/opt/bearbot/extensions/bearbot-telemetry"`
	BearbotSubagentExt      string `rel:"/opt/bearbot/extensions/bearbot-subagent"`
	BearbotWorkflowExt      string `rel:"/opt/bearbot/extensions/bearbot-workflow"`
	BearbotTaskMonitorExt   string `rel:"/opt/bearbot/extensions/bearbot-task-monitor"`
	RecoveryExt             string `rel:"/opt/bearbot/extensions/bearbot-recovery"`
	SDKFile                 string `rel:"/opt/bearbot/sdk/index.ts"`
	SkillsDir               string `rel:"/opt/bearbot/skills"`
	RecoverySkill           string `rel:"/opt/bearbot/skills/bearbot-recovery"`
	RecoveryProfileTemplate string `rel:"/opt/bearbot/recovery-profile"`
	Tsc                     string `rel:"/opt/bearbot/toolchain/node_modules/.bin/tsc"`
	ToolchainTypes          string `rel:"/opt/bearbot/toolchain/node_modules/@types"`
	PiBin                   string `rel:"/usr/local/bin/pi"`
	PiPackage               string `rel:"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent"`
	Python                  string `rel:"/usr/local/bin/python3.14"`
	Uv                      string `rel:"/usr/local/bin/uv"`
	VaultBin                string `rel:"/usr/local/bin/bearbot-vault"`
	UIBin                   string `rel:"/usr/local/bin/bearbot-ui"`
	BearbotHome             string `rel:"/home/bearbot"`
	SystemCABundle          string `rel:"/etc/ssl/certs/ca-certificates.crt"`
	VaultRootCert           string `rel:"/usr/local/share/ca-certificates/bearbot-vault.crt"`
	DefaultConfigFile       string `rel:"/bearbot/config/bearbot.toml"`
	HooksDir                string `rel:"/bearbot/config/hooks"`
	StateFile               string `rel:"/bearbot/profile/bearbot/daemon/state.json"`
	TelemetryDB             string `rel:"/bearbot/profile/bearbot/daemon/telemetry.db"`
	ClassifierTurnDir       string `rel:"/bearbot/profile/bearbot/daemon/classifier-turn"`
	GatewayDB               string `rel:"/bearbot/profile/bearbot/gateway/gateway.db"`
	ConsoleFilesDir         string `rel:"/bearbot/profile/bearbot/gateway/console-files"`
	DaemonLog               string `rel:"/bearbot/profile/bearbot/logs/daemon.log"`
	GatewayLog              string `rel:"/bearbot/profile/bearbot/logs/gateway.log"`
	VaultLog                string `rel:"/bearbot/profile/bearbot/logs/vault.log"`
	UILog                   string `rel:"/bearbot/profile/bearbot/logs/ui.log"`
	AgentLogDir             string `rel:"/bearbot/profile/bearbot/logs/agent"`
	AgentStderrLog          string `rel:"/bearbot/profile/bearbot/logs/agent/stderr.log"`
	AgentRPCEventsLog       string `rel:"/bearbot/profile/bearbot/logs/agent/rpc-events.jsonl"`
	AgentClassifierLog      string `rel:"/bearbot/profile/bearbot/logs/agent/classifier.jsonl"`
	AgentExitsLog           string `rel:"/bearbot/profile/bearbot/logs/agent/exits.jsonl"`
	RecoveryLogDir          string `rel:"/bearbot/profile/bearbot/logs/recovery"`
	AgentSettingsFile       string `rel:"/bearbot/profile/agent/settings.json"`
	AgentModelsFile         string `rel:"/bearbot/profile/agent/models.json"`
	AgentsMD                string `rel:"/bearbot/workspace/AGENTS.md"`
	ClassifierMD            string `rel:"/bearbot/workspace/CLASSIFIER.md"`
	PythonBin               string `rel:"/bearbot/profile/python/bin/python"`
	VaultCABundle           string `rel:"/run/bearbot/vault-ca/ca-bundle.pem"`
	VaultDB                 string `rel:"/bearbot/config/vault.db"`
	VaultAuditDB            string `rel:"/bearbot/config/vault-audit.db"`
	UIAuthDB                string `rel:"/bearbot/config/ui-auth.db"`
}

func NewPaths(root string) (Paths, error) {
	if !filepath.IsAbs(root) {
		return Paths{}, fmt.Errorf("根目录 %q 必须是绝对路径", root)
	}
	root = filepath.Clean(root)
	p := Paths{Root: root}
	v := reflect.ValueOf(&p).Elem()
	for i := range v.NumField() {
		if rel := v.Type().Field(i).Tag.Get("rel"); rel != "" {
			v.Field(i).SetString(filepath.Join(root, rel))
		}
	}
	p.AgentSessionsDir = filepath.Join(p.AgentDir, "sessions", EncodeSessionDir(p.WorkspaceDir))
	return p, nil
}

func EncodeSessionDir(cwd string) string {
	return "--" + strings.ReplaceAll(strings.TrimPrefix(cwd, "/"), "/", "-") + "--"
}

func (p Paths) ChildPATH() string {
	var dirs []string
	for _, d := range []string{p.ProfileBin, filepath.Join(p.PythonVenv, "bin"), filepath.Join(p.Root, "/usr/local/bin"), "/usr/local/bin", "/usr/bin", "/bin"} {
		if !slices.Contains(dirs, d) {
			dirs = append(dirs, d)
		}
	}
	return strings.Join(dirs, ":")
}

func (p Paths) IncidentDir(id string) string { return filepath.Join(p.IncidentsDir, id) }
func (p Paths) CheckDir(id string) string    { return filepath.Join(p.ChecksDir, id) }
func (p Paths) RecoveryLog(id string) string { return filepath.Join(p.RecoveryLogDir, id+".log") }

func (p Paths) WorkTreeRel(path string) (string, error) {
	rel, err := filepath.Rel(p.SnapshotWorkTree, filepath.Clean(path))
	if err != nil {
		return "", err
	}
	if rel == ".." || strings.HasPrefix(rel, "../") {
		return "", errors.New(path + " 不在 " + p.SnapshotWorkTree + " 中")
	}
	return rel, nil
}
