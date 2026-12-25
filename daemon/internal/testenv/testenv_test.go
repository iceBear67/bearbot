package testenv

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
)

func TestNewLayout(t *testing.T) {
	e := New(t)
	if !strings.HasPrefix(e.Root, "/tmp/bb") {
		t.Fatalf("root = %s", e.Root)
	}
	if len(e.Paths.GatewayCtlSock) >= 108 {
		t.Fatalf("socket path too long: %s", e.Paths.GatewayCtlSock)
	}
	for _, l := range symlinks {
		target, err := os.Readlink(filepath.Join(e.Root, l[0]))
		if err != nil {
			t.Fatal(err)
		}
		want := l[1]
		if want[0] == '@' {
			want = filepath.Join(e.Repo, want[1:])
		}
		if target != want {
			t.Errorf("%s -> %s, want %s", l[0], target, want)
		}
	}
	for _, p := range []string{e.Paths.PiBin, e.Paths.Tsc, e.Paths.Python, e.Paths.Uv, filepath.Join(e.Paths.PiPackage, "package.json"), filepath.Join(e.Paths.ToolchainTypes, "node")} {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("%s does not resolve: %v", p, err)
		}
	}
	for _, d := range []string{e.Paths.ProfileDir, e.Paths.WorkspaceDir, e.Paths.ConfigDir, e.Paths.BearbotHome} {
		if info, err := os.Stat(d); err != nil || !info.IsDir() {
			t.Errorf("%s: %v", d, err)
		}
	}
	var root string
	t.Run("removed after test", func(t *testing.T) {
		root = New(t).Root
		if _, err := os.Stat(root); err != nil {
			t.Fatal(err)
		}
	})
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s still exists after the test: %v", root, err)
	}
}

func TestConfigTemplateRoundTrip(t *testing.T) {
	e := New(t)
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatalf("default test config does not load: %v", err)
	}
	if cfg.Agent.Probation != 5*time.Second || cfg.Platforms.Telegram.Enabled || !cfg.Platforms.Console.Enabled || cfg.Daemon.TermGrace != 2*time.Second {
		t.Fatalf("config = %+v", cfg)
	}

	c := DefaultConfig()
	c.Probation = "1s"
	c.AgentEnv = map[string]string{"ANTHROPIC_API_KEY": "sk-\"quoted\"\\x", "B": "${HOME}"}
	c.GatewayEnv = map[string]string{"G": "gw-\"quoted\""}
	c.RecoveryEnv = map[string]string{"K": "v"}
	c.OnEnter = []string{"/hooks/a.sh", "/hooks/b \"c\".sh"}
	c.ErrorNotice = "多行\n文字\t制表"
	c.ClassifierModel = "testprovider/some/model"
	e.WriteConfig(t, c)
	cfg, err = config.Load(e.ConfigPath)
	if err != nil {
		data, _ := os.ReadFile(e.ConfigPath)
		t.Fatalf("Load: %v\n%s", err, data)
	}
	if cfg.Agent.Probation != time.Second {
		t.Errorf("probation = %v", cfg.Agent.Probation)
	}
	if cfg.Agent.Env["ANTHROPIC_API_KEY"] != "sk-\"quoted\"\\x" || cfg.Agent.Env["B"] != os.Getenv("HOME") {
		t.Errorf("agent env = %q", cfg.Agent.Env)
	}
	if cfg.Recovery.Env["K"] != "v" || cfg.Gateway.Env["G"] != "gw-\"quoted\"" {
		t.Errorf("recovery env = %q, gateway env = %q", cfg.Recovery.Env, cfg.Gateway.Env)
	}
	if len(cfg.Maintenance.OnEnter) != 2 || cfg.Maintenance.OnEnter[1] != "/hooks/b \"c\".sh" {
		t.Errorf("on_enter = %q", cfg.Maintenance.OnEnter)
	}
	if cfg.Bridge.ErrorNotice != "多行\n文字\t制表" {
		t.Errorf("error notice = %q", cfg.Bridge.ErrorNotice)
	}
	if cfg.Classifier.Model != "testprovider/some/model" {
		t.Errorf("model = %q", cfg.Classifier.Model)
	}
}

func TestModelFiles(t *testing.T) {
	e := New(t)
	m := Model{BaseURL: "http://127.0.0.1:9/v1", APIKey: "key", ID: "m1"}
	e.InstallModel(t, m)
	for _, dir := range []string{e.Paths.AgentDir, e.Paths.RecoveryOverrideDir} {
		data, err := os.ReadFile(filepath.Join(dir, "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), `"testprovider"`) || !strings.Contains(string(data), `"openai-completions"`) {
			t.Errorf("models.json = %s", data)
		}
		data, err = os.ReadFile(filepath.Join(dir, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), `"defaultModel": "m1"`) || !strings.Contains(string(data), `"defaultProjectTrust": "never"`) {
			t.Errorf("settings.json = %s", data)
		}
	}
	if m.Ref() != "testprovider/m1" {
		t.Errorf("Ref = %s", m.Ref())
	}
}

func TestRepoRoot(t *testing.T) {
	repo, err := RepoRoot()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repo, "daemon", "go.mod")); err != nil {
		t.Fatalf("repo root %s: %v", repo, err)
	}
}

func TestDaemonEnvTSParity(t *testing.T) {
	repo, err := RepoRoot()
	if err != nil {
		t.Fatal(err)
	}
	tsRaw, err := os.ReadFile(filepath.Join(repo, "extensions", "bearbot-im", "test", "daemon-env.ts"))
	if err != nil {
		t.Fatal(err)
	}
	tsText := string(tsRaw)

	// 1. Symlink table parity
	symBlockRe := regexp.MustCompile(`(?s)const\s+SYMLINKS\s*:\s*\[string,\s*string\]\[\]\s*=\s*\[(.*?)\];`)
	symMatch := symBlockRe.FindStringSubmatch(tsText)
	if symMatch == nil {
		t.Fatal("missing SYMLINKS table in extensions/bearbot-im/test/daemon-env.ts")
	}
	pairRe := regexp.MustCompile(`\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]`)
	rawPairs := pairRe.FindAllStringSubmatch(symMatch[1], -1)
	tsSymlinks := make([][2]string, 0, len(rawPairs))
	for _, m := range rawPairs {
		tsSymlinks = append(tsSymlinks, [2]string{m[1], m[2]})
	}
	if !slices.Equal(symlinks, tsSymlinks) {
		t.Fatalf("daemon-env.ts SYMLINKS diverged from daemon/internal/testenv/testenv.go:\nGo: %v\nTS: %v", symlinks, tsSymlinks)
	}

	// 2. Base directories parity
	goRaw, err := os.ReadFile(filepath.Join(repo, "daemon", "internal", "testenv", "testenv.go"))
	if err != nil {
		t.Fatal(err)
	}
	goDirBlockRe := regexp.MustCompile(`(?s)for\s+_,\s*d\s*:=\s*range\s*\[\]string\{([^}]+)\}`)
	goDirMatch := goDirBlockRe.FindStringSubmatch(string(goRaw))
	if goDirMatch == nil {
		t.Fatal("missing base directory loop in daemon/internal/testenv/testenv.go")
	}
	dirBlockRe := regexp.MustCompile(`(?s)for\s*\(\s*const\s+dir\s+of\s+\[([^\]]+)\]\s*\)`)
	dirMatch := dirBlockRe.FindStringSubmatch(tsText)
	if dirMatch == nil {
		t.Fatal("missing base directory loop in extensions/bearbot-im/test/daemon-env.ts")
	}
	quotedRe := regexp.MustCompile(`"([^"]+)"`)
	var goDirs []string
	for _, m := range quotedRe.FindAllStringSubmatch(goDirMatch[1], -1) {
		goDirs = append(goDirs, m[1])
	}
	slices.Sort(goDirs)
	var tsDirs []string
	for _, m := range quotedRe.FindAllStringSubmatch(dirMatch[1], -1) {
		tsDirs = append(tsDirs, m[1])
	}
	slices.Sort(tsDirs)
	if !slices.Equal(goDirs, tsDirs) {
		t.Fatalf("daemon-env.ts base dirs = %v, want %v", tsDirs, goDirs)
	}

	// 3. TOML sections & keys parity against RenderConfig(DefaultConfig())
	goRendered, err := RenderConfig(DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	tsTmplRe := regexp.MustCompile("(?s)return `(\\[daemon\\].*?)`;")
	tsTmplMatch := tsTmplRe.FindStringSubmatch(tsText)
	if tsTmplMatch == nil {
		t.Fatal("missing TOML template in extensions/bearbot-im/test/daemon-env.ts")
	}
	parseTOMLKeys := func(src string) map[string]map[string]bool {
		out := map[string]map[string]bool{}
		secRe := regexp.MustCompile(`^\[([a-zA-Z0-9_.-]+)\]$`)
		keyRe := regexp.MustCompile(`^([a-zA-Z0-9_]+)\s*=`)
		var sec string
		for _, raw := range strings.Split(src, "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			if m := secRe.FindStringSubmatch(line); m != nil {
				sec = m[1]
				if out[sec] == nil {
					out[sec] = map[string]bool{}
				}
				continue
			}
			if m := keyRe.FindStringSubmatch(line); m != nil && sec != "" {
				out[sec][m[1]] = true
			}
		}
		return out
	}
	goSchema := parseTOMLKeys(string(goRendered))
	tsSchema := parseTOMLKeys(tsTmplMatch[1])
	for sec, keys := range goSchema {
		tsKeys, ok := tsSchema[sec]
		if !ok {
			t.Errorf("daemon-env.ts missing TOML section [%s]", sec)
			continue
		}
		for k := range keys {
			if !tsKeys[k] {
				t.Errorf("daemon-env.ts section [%s] missing key %q", sec, k)
			}
		}
	}
	for sec, keys := range tsSchema {
		goKeys, ok := goSchema[sec]
		if !ok {
			t.Errorf("daemon-env.ts has extra TOML section [%s]", sec)
			continue
		}
		for k := range keys {
			if !goKeys[k] {
				t.Errorf("daemon-env.ts section [%s] has extra key %q", sec, k)
			}
		}
	}
}
