package check

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/pirpc"
	"bearbot/daemon/internal/proc"
)

type Location struct {
	Passed     bool     `json:"passed"`
	Violations []string `json:"violations"`
	Message    string   `json:"message"`
}

type TypeError struct {
	File    *string `json:"file"`
	Line    *int    `json:"line"`
	Column  *int    `json:"column"`
	Code    string  `json:"code"`
	Message string  `json:"message"`
}

type Typecheck struct {
	Ran    bool        `json:"ran"`
	Passed bool        `json:"passed"`
	Errors []TypeError `json:"errors"`
	Output string      `json:"output"`
}

type Trial struct {
	Ran             bool                   `json:"ran"`
	Passed          bool                   `json:"passed"`
	ExitCode        *int                   `json:"exitCode"`
	Signal          *string                `json:"signal"`
	TimedOut        bool                   `json:"timedOut"`
	Stderr          string                 `json:"stderr"`
	ExtensionErrors []pirpc.ExtensionError `json:"extensionErrors"`
	Warnings        []string               `json:"warnings"`
}

type Report struct {
	ID         string    `json:"id"`
	Passed     bool      `json:"passed"`
	Location   Location  `json:"location"`
	Typecheck  Typecheck `json:"typecheck"`
	Trial      Trial     `json:"trial"`
	ReportPath string    `json:"reportPath"`
}

const (
	DefaultTypecheckTimeout = 5 * time.Minute
	WarningWindow           = 3 * time.Second
	MCPWarningPrefix        = "MCP servers need attention:"
	StderrTailLines         = 200
	OutputLimit             = 20000
)

func NewID(now time.Time) string {
	var b [2]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return "chk-" + now.UTC().Format("20060102150405") + "-" + hex.EncodeToString(b[:])
}

var (
	locationDirs   = []string{"extensions", "skills", "prompts"}
	locationFiles  = []string{"mcp.json", "AGENTS.md", "AGENTS.override.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "SYSTEM.md", "APPEND_SYSTEM.md"}
	diagnosticLine = regexp.MustCompile(`^(?:(.+)\((\d+),(\d+)\): )?error (TS\d+): (.*)$`)
)

func CheckLocation(p layout.Paths) (Location, error) {
	loc := Location{Violations: []string{}}
	for _, name := range locationDirs {
		path := filepath.Join(p.AgentDir, name)
		info, err := os.Lstat(path)
		switch {
		case errors.Is(err, os.ErrNotExist):
		case err != nil:
			loc.Violations = append(loc.Violations, fmt.Sprintf("%s（无法访问：%v）", path, err))
		case info.Mode()&os.ModeSymlink != 0 || !info.IsDir():
			loc.Violations = append(loc.Violations, path)
		default:
			f, err := os.Open(path)
			if err != nil {
				loc.Violations = append(loc.Violations, fmt.Sprintf("%s（无法读取：%v）", path, err))
				continue
			}
			names, err := f.Readdirnames(1)
			f.Close()
			if err != nil && !errors.Is(err, io.EOF) {
				loc.Violations = append(loc.Violations, fmt.Sprintf("%s（无法读取：%v）", path, err))
			} else if len(names) > 0 {
				loc.Violations = append(loc.Violations, path+"/")
			}
		}
	}
	for _, name := range locationFiles {
		path := filepath.Join(p.AgentDir, name)
		if _, err := os.Lstat(path); err == nil {
			loc.Violations = append(loc.Violations, path)
		} else if !errors.Is(err, os.ErrNotExist) {
			loc.Violations = append(loc.Violations, fmt.Sprintf("%s（无法访问：%v）", path, err))
		}
	}
	if len(loc.Violations) == 0 {
		loc.Passed = true
		loc.Message = "位置检查通过：profile 中没有 pi 会加载的扩展、技能、提示模板、MCP 配置、记忆文件或系统提示文件。"
		return loc, nil
	}
	loc.Message = fmt.Sprintf("位置检查失败。以下内容位于 %s 中，pi 会加载它们，但它们不在快照与检查的范围内：%s。"+
		"请把扩展移到工作区的 .pi/extensions/，技能移到 .pi/skills/，提示模板移到 .pi/prompts/，mcp.json 移到工作区的 .pi/mcp.json，"+
		"SYSTEM.md、APPEND_SYSTEM.md 移到工作区的 .pi/，记忆写入工作区的 AGENTS.md，然后删除 profile 中的这些内容。",
		p.AgentDir, strings.Join(loc.Violations, "、"))
	return loc, nil
}

func findPackage(start, name string) (string, error) {
	for dir := start; ; dir = filepath.Dir(dir) {
		candidate := filepath.Join(dir, "node_modules", name)
		if info, err := os.Stat(filepath.Join(candidate, "package.json")); err == nil && info.Mode().IsRegular() {
			return candidate, nil
		} else if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return "", err
		}
		if dir == "/" {
			return "", fmt.Errorf("从 %s 向上找不到 node_modules/%s", start, name)
		}
	}
}

func Aliases(p layout.Paths) (map[string]string, error) {
	real, err := filepath.EvalSymlinks(p.PiPackage)
	if err != nil {
		return nil, fmt.Errorf("找不到 pi 包 %s：%w", p.PiPackage, err)
	}
	pkg := map[string]string{}
	for _, name := range []string{"typebox", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "@earendil-works/pi-agent-core"} {
		if pkg[name], err = findPackage(real, name); err != nil {
			return nil, err
		}
	}
	scoped := map[string]string{
		"/pi-coding-agent":     filepath.Join(p.PiPackage, "dist/index.d.ts"),
		"/pi-agent-core":       filepath.Join(pkg["@earendil-works/pi-agent-core"], "dist/index.d.ts"),
		"/pi-tui":              filepath.Join(pkg["@earendil-works/pi-tui"], "dist/index.d.ts"),
		"/pi-ai":               filepath.Join(p.PiPackage, "dist/core/extensions/pi-ai-extension-view.d.ts"),
		"/pi-ai/compat":        filepath.Join(p.PiPackage, "dist/core/extensions/pi-ai-extension-view.d.ts"),
		"/pi-ai/models":        filepath.Join(pkg["@earendil-works/pi-ai"], "dist/models.d.ts"),
		"/pi-ai/oauth":         filepath.Join(pkg["@earendil-works/pi-ai"], "dist/oauth.d.ts"),
		"/pi-ai/providers/all": filepath.Join(pkg["@earendil-works/pi-ai"], "dist/providers/all.d.ts"),
	}
	aliases := map[string]string{"#pi-ai-compat": filepath.Join(pkg["@earendil-works/pi-ai"], "dist/compat.d.ts")}
	for _, scope := range []string{"@earendil-works", "@mariozechner"} {
		for suffix, target := range scoped {
			aliases[scope+suffix] = target
		}
	}
	aliases["@earendil-works/pi-ai/compat"] = filepath.Join(filepath.Dir(p.SDKFile), "pi-ai-compat.d.ts")
	tb := map[string]string{"": "build/index.d.mts", "/compile": "build/compile/index.d.mts", "/value": "build/value/index.d.mts"}
	for _, name := range []string{"typebox", "@sinclair/typebox"} {
		for suffix, rel := range tb {
			aliases[name+suffix] = filepath.Join(pkg["typebox"], rel)
		}
	}
	for name, file := range aliases {
		if _, err := os.Stat(file); err != nil {
			return nil, fmt.Errorf("模块 %s 的类型声明 %s 不存在：%w", name, file, err)
		}
	}
	return aliases, nil
}

func TSConfig(p layout.Paths) ([]byte, error) {
	aliases, err := Aliases(p)
	if err != nil {
		return nil, err
	}
	paths := make(map[string][]string, len(aliases))
	for name, file := range aliases {
		paths[name] = []string{file}
	}
	ext := filepath.Join(p.WorkspaceDir, ".pi", "extensions")
	data, err := json.MarshalIndent(map[string]any{
		"compilerOptions": map[string]any{
			"noEmit": true, "strict": true, "skipLibCheck": true, "allowImportingTsExtensions": true,
			"module": "preserve", "moduleResolution": "bundler", "target": "es2024",
			"lib": []string{"es2024"}, "types": []string{"node"}, "typeRoots": []string{p.ToolchainTypes}, "paths": paths,
		},
		"files":   []string{p.SDKFile},
		"include": []string{ext + "/**/*"},
		"exclude": []string{ext + "/**/node_modules"},
	}, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

func ParseDiagnostics(output, cwd string) []TypeError {
	errs := []TypeError{}
	for line := range strings.Lines(output) {
		line = strings.TrimRight(line, "\r\n")
		if m := diagnosticLine.FindStringSubmatch(line); m != nil {
			te := TypeError{Code: m[4], Message: m[5]}
			if m[1] != "" {
				file := m[1]
				if !filepath.IsAbs(file) {
					file = filepath.Join(cwd, file)
				}
				l, _ := strconv.Atoi(m[2])
				c, _ := strconv.Atoi(m[3])
				te.File, te.Line, te.Column = &file, &l, &c
			}
			errs = append(errs, te)
		} else if strings.HasPrefix(line, " ") && len(errs) > 0 {
			errs[len(errs)-1].Message += "\n" + strings.TrimLeft(line, " ")
		}
	}
	return errs
}

type Checker struct {
	Paths            layout.Paths
	Users            *layout.Users
	Config           *config.Config
	Node             string
	TypecheckTimeout time.Duration
}

func (c *Checker) Run(ctx context.Context) (*Report, error) {
	var id, dir string
	for range 10 {
		cand := NewID(time.Now())
		d := c.Paths.CheckDir(cand)
		if err := os.Mkdir(d, 0o755); errors.Is(err, os.ErrExist) {
			continue
		} else if err != nil {
			return nil, fmt.Errorf("创建检查目录 %s 失败：%w", d, err)
		}
		if err := os.Chmod(d, 0o755); err != nil {
			return nil, err
		}
		id, dir = cand, d
		break
	}
	if dir == "" {
		return nil, errors.New("无法分配检查 id")
	}
	rep := &Report{
		ID: id, ReportPath: filepath.Join(dir, "report.json"),
		Typecheck: Typecheck{Errors: []TypeError{}},
		Trial:     Trial{ExtensionErrors: []pirpc.ExtensionError{}, Warnings: []string{}},
	}
	var err error
	if rep.Location, err = CheckLocation(c.Paths); err != nil {
		return nil, err
	}
	if rep.Location.Passed {
		if rep.Typecheck, err = c.Typecheck(ctx, dir); err != nil {
			return nil, err
		}
		if rep.Typecheck.Passed {
			if rep.Trial, err = c.Trial(ctx, dir); err != nil {
				return nil, err
			}
		}
	}
	rep.Passed = rep.Location.Passed && rep.Typecheck.Passed && rep.Trial.Passed
	data, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(rep.ReportPath, append(data, '\n'), 0o644); err != nil {
		return nil, fmt.Errorf("写入 %s 失败：%w", rep.ReportPath, err)
	}
	return rep, nil
}

func (c *Checker) Typecheck(ctx context.Context, dir string) (Typecheck, error) {
	tc := Typecheck{Ran: true, Errors: []TypeError{}}
	tsconfig, err := TSConfig(c.Paths)
	if err != nil {
		return Typecheck{}, err
	}
	tsconfigPath := filepath.Join(dir, "tsconfig.json")
	if err := os.WriteFile(tsconfigPath, tsconfig, 0o644); err != nil {
		return Typecheck{}, err
	}
	timeout := cmp.Or(c.TypecheckTimeout, DefaultTypecheckTimeout)
	res, err := proc.Run(ctx, c.Users.RunSpec(c.Users.Bearbot, c.Node,
		[]string{c.Paths.Tsc, "-p", tsconfigPath, "--pretty", "false"}, c.Paths.ToolEnv(c.Config), c.Paths.WorkspaceDir, timeout))
	if err != nil {
		return Typecheck{}, fmt.Errorf("运行类型检查失败：%w", err)
	}
	outPath := filepath.Join(dir, "tsc.out")
	if err := os.WriteFile(outPath, res.Output, 0o644); err != nil {
		return Typecheck{}, err
	}
	tc.Output = string(res.Output)
	if utf8.RuneCountInString(tc.Output) > OutputLimit {
		tc.Output = string([]rune(tc.Output)[:OutputLimit]) + "\n…（输出过长，完整内容见 " + outPath + "）\n"
	}
	switch {
	case res.TimedOut:
		tc.Output += fmt.Sprintf("\n类型检查超过 %s 没有结束，已终止。\n", timeout)
	case res.Exit.Success():
		tc.Passed = true
	default:
		tc.Errors = ParseDiagnostics(string(res.Stdout), c.Paths.WorkspaceDir)
		if strings.TrimSpace(string(res.Output)) == "" {
			tc.Output = fmt.Sprintf("tsc 以%s结束，没有输出。\n", res.Exit)
		}
	}
	return tc, nil
}

func (c *Checker) Trial(ctx context.Context, dir string) (Trial, error) {
	tr := Trial{Ran: true, ExtensionErrors: []pirpc.ExtensionError{}, Warnings: []string{}}
	stderrFile, err := os.OpenFile(filepath.Join(dir, "trial-stderr.log"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return Trial{}, err
	}
	defer stderrFile.Close()
	ring := proc.NewRing(StderrTailLines)
	p, err := proc.Start(proc.Spec{
		Path: c.Node, Args: append([]string{c.Paths.PiBin}, c.Paths.TrialArgs()...),
		Env: c.Paths.TrialEnv(c.Config), Dir: c.Paths.WorkspaceDir,
		Credential: c.Users.Credential(c.Users.Bearbot), StdinPipe: true, Stderr: io.MultiWriter(stderrFile, ring),
	})
	if err != nil {
		return Trial{}, fmt.Errorf("启动试运行进程失败：%w", err)
	}
	var evMu sync.Mutex
	evClosed := false
	client := pirpc.New(p.Stdin, p.Stdout, pirpc.Options{
		IDPrefix: "trial-",
		OnEvent: func(ev pirpc.Event) {
			evMu.Lock()
			defer evMu.Unlock()
			if evClosed {
				return
			}
			if x, ok := ev.ExtensionError(); ok {
				tr.ExtensionErrors = append(tr.ExtensionErrors, x)
			} else if r, ok := ev.UIRequest(); ok && r.Method == "notify" && r.NotifyType == "warning" && strings.HasPrefix(r.Message, MCPWarningPrefix) {
				tr.Warnings = append(tr.Warnings, r.Message)
			}
		},
	})
	answered := make(chan error, 1)
	callCtx, cancel := context.WithTimeout(ctx, c.Config.Agent.StartTimeout)
	defer cancel()
	go func() { _, err := client.GetState(callCtx, "boot"); answered <- err }()
	exitedEarly := false
	select {
	case err := <-answered:
		switch {
		case err == nil:
			window := time.NewTimer(WarningWindow)
			defer window.Stop()
			select {
			case <-window.C:
			case <-p.Done():
				exitedEarly = true
			case <-ctx.Done():
				return Trial{}, errors.Join(ctx.Err(), p.KillTree())
			}
		case errors.Is(err, context.DeadlineExceeded):
			tr.TimedOut = true
		case errors.Is(err, pirpc.ErrStreamEnded), errors.Is(err, pirpc.ErrClosed):
			exitedEarly = true
		default:
			return Trial{}, errors.Join(err, p.KillTree())
		}
	case <-p.Done():
		exitedEarly = true
		client.Close()
		<-answered
	}
	evMu.Lock()
	evClosed = true
	evMu.Unlock()
	if p.Exited() {
		exitedEarly = true
	} else if err := p.Stop(c.Config.Daemon.TermGrace); err != nil {
		return Trial{}, err
	}
	select {
	case <-p.OutputDone():
	case <-time.After(time.Second):
	}
	exit := p.Exit()
	tr.ExitCode, tr.Signal = exit.Code, exit.Signal
	tr.Stderr = strings.Join(ring.Lines(0), "\n")
	tr.Passed = !tr.TimedOut && !exitedEarly && len(tr.ExtensionErrors) == 0
	return tr, nil
}
