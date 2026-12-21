// Package snapshot manages the bare root-owned snapshot git repository (DESIGN 5.9). All work-tree
// reads and writes run as bearbot via HelperCommand so root never opens files below SnapshotWorkTree.
package snapshot

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/state"
)

const (
	InitTag          = "init"
	LastGoodTag      = "last-good"
	RequesterTrailer = "Bearbot-Requester"
	ThreadTrailer    = "Bearbot-Thread"
	ListLimit        = 20
	GitTimeout       = 5 * time.Minute
	NpmTimeout       = 15 * time.Minute

	modeFile    = "100644"
	modeExec    = "100755"
	modeSymlink = "120000"
	modeGitlink = "160000"
	emptyTree   = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

	// Attributes disables git content filters/conversions while keeping diff stats for text files.
	Attributes = "* -text -eol -filter -ident -working-tree-encoding -merge !diff\n"

	Exclude = `# Written by bearbotd. Only these paths are snapshotted:
# workspace/AGENTS.md workspace/CLASSIFIER.md workspace/.pi/** profile/agent/settings.json profile/agent/models.json
/*
!/workspace/
/workspace/*
!/workspace/AGENTS.md
!/workspace/CLASSIFIER.md
!/workspace/.pi/
!/profile/
/profile/*
!/profile/agent/
/profile/agent/*
!/profile/agent/settings.json
!/profile/agent/models.json
node_modules/
*.db
*.log
`
)

var (
	refPattern  = regexp.MustCompile(`^(init|apply/[0-9]+|incident/inc-[0-9]{14}/(before|attempt-[0-9]+)|rollback/[0-9]+/(before|after)|resume/[0-9]+|last-good)\^?$`)
	hexPattern  = regexp.MustCompile(`^[0-9a-fA-F]{40}$`)
	objectName  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	applyTag    = regexp.MustCompile(`^apply/([0-9]+)$`)
	rollbackTag = regexp.MustCompile(`^rollback/([0-9]+)/(before|after)$`)
	resumeTag   = regexp.MustCompile(`^resume/([0-9]+)$`)
	incidentID  = regexp.MustCompile(`^inc-[0-9]{14}$`)

	RestartEffectivePaths = []string{"workspace/.pi", "profile/agent/settings.json", "profile/agent/models.json"}
	DocumentPaths         = []string{"workspace/AGENTS.md", "workspace/CLASSIFIER.md"}
	TrackedPaths          = slices.Concat(DocumentPaths, RestartEffectivePaths)
	gitEnv                = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C"}
)

func ValidateRef(ref string) error {
	if refPattern.MatchString(ref) || hexPattern.MatchString(ref) {
		return nil
	}
	return fmt.Errorf("无效的快照引用 %q：可用的引用为 init、apply/<n>、incident/<故障id>/before、incident/<故障id>/attempt-<n>、rollback/<n>/before、rollback/<n>/after、resume/<n>、last-good（都可以在末尾加 ^ 表示前一个状态），或者 40 位十六进制的提交哈希", ref)
}

func ApplyTag(n int) string                      { return fmt.Sprintf("apply/%d", n) }
func IncidentBeforeTag(id string) string         { return "incident/" + id + "/before" }
func IncidentAttemptTag(id string, n int) string { return fmt.Sprintf("incident/%s/attempt-%d", id, n) }
func RollbackBeforeTag(n int) string             { return fmt.Sprintf("rollback/%d/before", n) }
func RollbackAfterTag(n int) string              { return fmt.Sprintf("rollback/%d/after", n) }
func ResumeTag(n int) string                     { return fmt.Sprintf("resume/%d", n) }
func shortHash(commit string) string             { return commit[:min(7, len(commit))] }

func CheckSummary(summary string) error {
	if strings.ContainsRune(summary, 0) {
		return errors.New("摘要不能包含 NUL 字符")
	}
	return nil
}

type Repo struct {
	paths     layout.Paths
	users     *layout.Users
	cfg       *config.Config
	git, self string
	node, npm string // Run npm as `<node> <npm>` so PATH in bearbot cannot hijack node.
	mu        sync.Mutex
}

func Open(paths layout.Paths, users *layout.Users, cfg ...*config.Config) (*Repo, error) {
	if len(cfg) > 1 {
		return nil, errors.New("snapshot.Open 最多接受一个配置")
	}
	r := &Repo{paths: paths, users: users}
	if len(cfg) == 1 {
		r.cfg = cfg[0]
	}
	var err error
	for _, t := range [3]struct {
		name string
		dst  *string
	}{{"git", &r.git}, {"node", &r.node}, {"npm", &r.npm}} {
		if *t.dst, err = exec.LookPath(t.name); err != nil {
			return nil, fmt.Errorf("找不到 %s 命令：%w", t.name, err)
		}
	}
	if r.self, err = os.Executable(); err != nil {
		return nil, fmt.Errorf("找不到 bearbotd 自身的可执行文件：%w", err)
	}
	return r, nil
}

func (r *Repo) spec(args []string) proc.RunSpec {
	return proc.RunSpec{
		Path: r.git,
		Args: append(gitBaseArgs(r.paths.SnapshotsGit, "-c", "user.name=bearbotd", "-c", "user.email=bearbotd@localhost", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"), args...),
		Env:  append(r.paths.RootEnv(), gitEnv...), Dir: r.paths.SnapshotsGit, Timeout: GitTimeout,
	}
}

func (r *Repo) run(ctx context.Context, args ...string) ([]byte, error) {
	return r.runInput(ctx, nil, args...)
}

func (r *Repo) runTrim(ctx context.Context, args ...string) (string, error) {
	out, err := r.runInput(ctx, nil, args...)
	return strings.TrimSpace(string(out)), err
}

func (r *Repo) runInput(ctx context.Context, stdin io.Reader, args ...string) ([]byte, error) {
	spec := r.spec(args)
	spec.Stdin = stdin
	res, err := proc.RunChecked(ctx, spec)
	if err != nil {
		return nil, err
	}
	return res.Stdout, nil
}

func (r *Repo) helperSpec(stdout io.Writer, op string, args ...string) proc.RunSpec {
	full := []string{HelperCommand, op, "--git=" + r.git, "--repo=" + r.paths.SnapshotsGit, "--work-tree=" + r.paths.SnapshotWorkTree}
	env := append(r.paths.RootEnv(), "HOME="+r.paths.BearbotHome)
	return proc.RunSpec{
		Path: r.self, Args: append(full, args...), Env: append(env, gitEnv...),
		Dir: r.paths.SnapshotWorkTree, Credential: r.users.Credential(r.users.Bearbot),
		Stdout: stdout, Timeout: GitTimeout,
	}
}

func (r *Repo) Init(ctx context.Context) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if info, err := os.Lstat(r.paths.SnapshotsGit); errors.Is(err, os.ErrNotExist) {
		if err = os.Mkdir(r.paths.SnapshotsGit, 0o755); err == nil {
			_, err = r.run(ctx, "init", "-q", "--bare", "--shared=0644", "-b", "main")
		}
		if err != nil {
			return false, fmt.Errorf("创建快照仓库失败：%w", err)
		}
	} else if err != nil {
		return false, fmt.Errorf("无法访问快照仓库 %s：%w", r.paths.SnapshotsGit, err)
	} else if !info.IsDir() {
		return false, fmt.Errorf("快照仓库 %s 不是目录", r.paths.SnapshotsGit)
	} else if _, err := r.run(ctx, "rev-parse", "--git-dir"); err != nil {
		return false, fmt.Errorf("%s 不是可用的快照仓库：%w", r.paths.SnapshotsGit, err)
	}
	// Ensure repository is bare with no core.worktree (exit 5 means core.worktree was unset).
	if res, err := proc.Run(ctx, r.spec([]string{"config", "--unset-all", "core.worktree"})); err != nil {
		return false, err
	} else if !res.OK() && (res.TimedOut || res.Exit.Code == nil || *res.Exit.Code != 5) {
		return false, fmt.Errorf("修改快照仓库的配置失败：%w", res.Err())
	}
	if _, err := r.run(ctx, "config", "core.bare", "true"); err != nil {
		return false, fmt.Errorf("修改快照仓库的配置失败：%w", err)
	}
	infoDir := filepath.Join(r.paths.SnapshotsGit, "info")
	err := os.Chmod(r.paths.SnapshotsGit, 0o755)
	if err == nil {
		err = os.MkdirAll(infoDir, 0o755)
	}
	if err != nil {
		return false, err
	}
	for _, f := range [][2]string{{"exclude", Exclude}, {"attributes", Attributes}} {
		p := filepath.Join(infoDir, f[0])
		if err := os.WriteFile(p, []byte(f[1]), 0o644); err != nil {
			return false, fmt.Errorf("写入快照仓库的 info/%s 失败：%w", f[0], err)
		}
		if err := os.Chmod(p, 0o644); err != nil {
			return false, err
		}
	}
	if _, ok, err := r.revParse(ctx, "refs/tags/"+InitTag); err != nil || ok {
		return false, err
	}
	if _, ok, err := r.revParse(ctx, "HEAD"); err != nil {
		return false, err
	} else if ok {
		return false, errors.New("快照仓库中已有提交，但没有 init 标签")
	}
	_, err = r.commitLocked(ctx, InitTag, Message{Summary: "init"})
	return err == nil, err
}

func (r *Repo) revParse(ctx context.Context, expr string) (string, bool, error) {
	res, err := proc.Run(ctx, r.spec([]string{"rev-parse", "--verify", "--quiet", "--end-of-options", expr + "^{commit}"}))
	if err != nil {
		return "", false, err
	}
	if !res.TimedOut && res.Exit.Code != nil && *res.Exit.Code == 1 && len(bytes.TrimSpace(res.Stdout)) == 0 {
		return "", false, nil
	}
	if !res.OK() {
		return "", false, res.Err()
	}
	return strings.TrimSpace(string(res.Stdout)), true, nil
}

func (r *Repo) Resolve(ctx context.Context, ref string) (string, error) {
	if err := ValidateRef(ref); err != nil {
		return "", err
	}
	expr := ref
	if !hexPattern.MatchString(ref) {
		expr = "refs/tags/" + ref
	}
	commit, ok, err := r.revParse(ctx, expr)
	if err != nil || ok {
		return commit, err
	}
	if base, cut := strings.CutSuffix(ref, "^"); cut {
		return "", fmt.Errorf("快照 %s 不存在（%s 不存在或没有前一个状态）", ref, base)
	}
	return "", fmt.Errorf("快照 %s 不存在", ref)
}

func (r *Repo) resolvePair(ctx context.Context, a, b string) (string, string, error) {
	ca, err := r.Resolve(ctx, a)
	if err != nil {
		return "", "", err
	}
	cb, err := r.Resolve(ctx, b)
	return ca, cb, err
}

type Message struct{ Summary, Requester, Thread string }

func (m Message) text() (string, error) {
	summary := strings.TrimSpace(m.Summary)
	switch {
	case summary == "":
		return "", errors.New("快照的摘要不能为空")
	case CheckSummary(summary) != nil:
		return "", CheckSummary(summary)
	case strings.ContainsAny(m.Requester, "\r\n\x00") || strings.ContainsAny(m.Thread, "\r\n\x00"):
		return "", errors.New("发起者与会话串不能包含换行或 NUL 字符")
	}
	return fmt.Sprintf("%s\n\n%s: %s\n%s: %s\n", summary, RequesterTrailer, m.Requester, ThreadTrailer, m.Thread), nil
}

func (r *Repo) Commit(ctx context.Context, tag string, msg Message) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.commitLocked(ctx, tag, msg)
}

func (r *Repo) commitLocked(ctx context.Context, tag string, msg Message) (string, error) {
	if !refPattern.MatchString(tag) || strings.HasSuffix(tag, "^") || tag == LastGoodTag {
		return "", fmt.Errorf("无效的快照名 %q", tag)
	}
	text, err := msg.text()
	if err != nil {
		return "", err
	}
	if _, exists, err := r.revParse(ctx, "refs/tags/"+tag); err != nil {
		return "", err
	} else if exists {
		return "", fmt.Errorf("快照 %s 已经存在", tag)
	}
	tree, err := r.snapshotTree(ctx)
	if err != nil {
		return "", fmt.Errorf("保存快照 %s 的内容失败：%w", tag, err)
	}
	parent, _, err := r.revParse(ctx, "HEAD")
	if err != nil {
		return "", err
	}
	cleaned, err := r.runInput(ctx, strings.NewReader(text), "stripspace")
	if err != nil {
		return "", err
	}
	args, old := []string{"commit-tree", tree}, strings.Repeat("0", 40)
	if parent != "" {
		args, old = append(args, "-p", parent), parent
	}
	out, err := r.runInput(ctx, bytes.NewReader(cleaned), append(args, "-F", "-")...)
	if err != nil {
		return "", fmt.Errorf("提交快照 %s 失败：%w", tag, err)
	}
	commit := strings.TrimSpace(string(out))
	if !objectName.MatchString(commit) {
		return "", fmt.Errorf("git commit-tree 返回了无效的提交 %q", commit)
	}
	if _, err := r.run(ctx, "update-ref", "HEAD", commit, old); err != nil {
		return "", fmt.Errorf("提交快照 %s 失败：%w", tag, err)
	}
	if _, err := r.run(ctx, "tag", "--end-of-options", tag, commit); err != nil {
		return "", fmt.Errorf("创建快照标签 %s 失败：%w", tag, err)
	}
	return commit, nil
}

func (r *Repo) snapshotTree(ctx context.Context) (string, error) {
	f, err := os.CreateTemp(r.paths.SnapshotsGit, "scan-")
	if err != nil {
		return "", err
	}
	defer f.Close()
	if err := os.Remove(f.Name()); err != nil {
		return "", err
	}
	if _, err := proc.RunChecked(ctx, r.helperSpec(f, "scan")); err != nil {
		return "", fmt.Errorf("以 %s 身份读取快照内容失败：%w", r.users.Bearbot.Name, err)
	}
	entries, pack, err := readScan(f)
	if err != nil {
		return "", err
	}
	if pack != nil {
		if _, err := r.runInput(ctx, pack, "unpack-objects", "-q", "--strict"); err != nil {
			return "", fmt.Errorf("导入快照对象失败：%w", err)
		}
	}
	if _, err := checkBlobs(entries, false, func(in io.Reader, a ...string) ([]byte, error) { return r.runInput(ctx, in, a...) }); err != nil {
		return "", err
	}
	if _, err := r.run(ctx, "read-tree", "--empty"); err != nil {
		return "", err
	}
	if _, err := r.runInput(ctx, strings.NewReader(entryRecords(entries)), "update-index", "-z", "--index-info"); err != nil {
		return "", err
	}
	tree, err := r.runTrim(ctx, "write-tree")
	if err != nil {
		return "", err
	}
	listing, err := r.run(ctx, "ls-tree", "-r", "-z", "--full-tree", "--end-of-options", tree)
	if err != nil {
		return "", err
	}
	return tree, verifyEntries(listing, 2, entries, "快照的树")
}

func readScan(f *os.File) ([]entry, io.Reader, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	size := info.Size()
	head := make([]byte, min(size, 32))
	if _, err := f.ReadAt(head, 0); err != nil {
		return nil, nil, err
	}
	nl := bytes.IndexByte(head, '\n')
	if nl <= 0 {
		return nil, nil, fmt.Errorf("快照扫描的输出没有长度行：%q", head)
	}
	n, err := strconv.ParseInt(string(head[:nl]), 10, 64)
	start := int64(nl + 1)
	if err != nil || n < 0 || n > size-start {
		return nil, nil, fmt.Errorf("快照扫描的输出长度行 %q 无效（输出共 %d 字节）", head[:nl], size)
	}
	list := make([]byte, n)
	if _, err := f.ReadAt(list, start); err != nil {
		return nil, nil, err
	}
	entries, err := parseEntries(list, TrackedPaths)
	if err != nil || size-start-n == 0 {
		return entries, nil, err
	}
	return entries, io.NewSectionReader(f, start+n, size-start-n), nil
}

func (r *Repo) Head(ctx context.Context) (string, error) {
	commit, ok, err := r.revParse(ctx, "HEAD")
	if err != nil || ok {
		return commit, err
	}
	return "", errors.New("快照仓库还没有提交")
}

func (r *Repo) MoveLastGood(ctx context.Context, ref string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	commit, err := r.Resolve(ctx, ref)
	if err != nil {
		return err
	}
	if _, err := r.run(ctx, "tag", "-f", "--end-of-options", LastGoodTag, commit); err != nil {
		return fmt.Errorf("移动 last-good 失败：%w", err)
	}
	return nil
}

func (r *Repo) LastGood(ctx context.Context) (string, bool, error) {
	return r.revParse(ctx, "refs/tags/"+LastGoodTag)
}

func (r *Repo) tags(ctx context.Context) (map[string]string, error) {
	out, err := r.run(ctx, "for-each-ref", "--format=%(objectname)%09%(refname:strip=2)", "refs/tags")
	if err != nil {
		return nil, err
	}
	tags := map[string]string{}
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" {
			continue
		}
		commit, name, ok := strings.Cut(line, "\t")
		if !ok {
			return nil, fmt.Errorf("unexpected for-each-ref line %q", line)
		}
		tags[name] = commit
	}
	return tags, nil
}

func tagsByCommit(tags map[string]string, keep func(string) bool) map[string][]string {
	m := map[string][]string{}
	for name, c := range tags {
		if keep(name) {
			m[c] = append(m[c], name)
		}
	}
	for c := range m {
		slices.Sort(m[c])
	}
	return m
}

func maxSeq(tags map[string]string, pattern *regexp.Regexp) int {
	n := 0
	for name := range tags {
		if m := pattern.FindStringSubmatch(name); m != nil {
			if v, err := strconv.Atoi(m[1]); err == nil && v > n {
				n = v
			}
		}
	}
	return n
}

func (r *Repo) nextSeq(ctx context.Context, pattern *regexp.Regexp) (int, error) {
	tags, err := r.tags(ctx)
	if err != nil {
		return 0, err
	}
	return maxSeq(tags, pattern) + 1, nil
}

func (r *Repo) NextApply(ctx context.Context) (int, error)    { return r.nextSeq(ctx, applyTag) }
func (r *Repo) NextRollback(ctx context.Context) (int, error) { return r.nextSeq(ctx, rollbackTag) }
func (r *Repo) NextResume(ctx context.Context) (int, error)   { return r.nextSeq(ctx, resumeTag) }

func (r *Repo) NextAttempt(ctx context.Context, id string) (int, error) {
	if !incidentID.MatchString(id) {
		return 0, fmt.Errorf("无效的故障 id %q", id)
	}
	return r.nextSeq(ctx, regexp.MustCompile(`^incident/`+regexp.QuoteMeta(id)+`/attempt-([0-9]+)$`))
}

func nameOf(tags map[string]string, commit string) string {
	best := ""
	for name, c := range tags {
		if c == commit && name != LastGoodTag && (best == "" || name < best) {
			best = name
		}
	}
	return cmp.Or(best, commit)
}

func (r *Repo) NameOf(ctx context.Context, commit string) (string, error) {
	tags, err := r.tags(ctx)
	if err != nil {
		return "", err
	}
	return nameOf(tags, commit), nil
}

type Entry struct {
	Ref, Commit, Summary, Requester, Thread string
	Time                                    time.Time
}

func (r *Repo) history(ctx context.Context, rangeExpr string, extra ...string) ([]Entry, error) {
	const fields = 5
	format := "--format=%H%x00%ct%x00%s%x00%(trailers:key=" + RequesterTrailer + ",valueonly,separator=%x2c)%x00%(trailers:key=" + ThreadTrailer + ",valueonly,separator=%x2c)"
	out, err := r.run(ctx, append(append([]string{"log", "-z", format}, extra...), "--end-of-options", rangeExpr)...)
	if err != nil {
		return nil, err
	}
	all, err := splitNUL(out, fmt.Sprintf("unexpected end of git log output %q", out))
	if err != nil {
		return nil, err
	}
	if len(all)%fields != 0 {
		return nil, fmt.Errorf("unexpected git log output: %d fields", len(all))
	}
	entries := make([]Entry, 0, len(all)/fields)
	for i := 0; i < len(all); i += fields {
		sec, err := strconv.ParseInt(all[i+1], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("unexpected commit time %q", all[i+1])
		}
		entries = append(entries, Entry{
			Commit: all[i], Time: time.Unix(sec, 0), Summary: all[i+2],
			Requester: strings.TrimSpace(all[i+3]), Thread: strings.TrimSpace(all[i+4]),
		})
	}
	return entries, nil
}

func (r *Repo) Describe(ctx context.Context, ref string) (*Entry, error) {
	commit, err := r.Resolve(ctx, ref)
	if err != nil {
		return nil, err
	}
	hist, err := r.history(ctx, commit, "-n1")
	if err != nil {
		return nil, err
	}
	if len(hist) == 0 || hist[0].Commit != commit {
		return nil, fmt.Errorf("git log 没有返回快照 %s 的提交", ref)
	}
	hist[0].Ref = ref
	return &hist[0], nil
}

type Listing struct {
	Entries                  []Entry
	LastGood, LastGoodCommit string
	Running, RunningCommit   string
	DefaultTarget            string
}

func (r *Repo) List(ctx context.Context, runningSnapshot string) (*Listing, error) {
	tags, err := r.tags(ctx)
	if err != nil {
		return nil, err
	}
	hist, err := r.history(ctx, "HEAD")
	if err != nil {
		return nil, err
	}
	byCommit := tagsByCommit(tags, func(name string) bool { return name != LastGoodTag })
	l := &Listing{}
outer:
	for _, h := range hist {
		for _, name := range byCommit[h.Commit] {
			h.Ref = name
			l.Entries = append(l.Entries, h)
			if len(l.Entries) == ListLimit {
				break outer
			}
		}
	}
	if c, ok := tags[LastGoodTag]; ok {
		l.LastGoodCommit, l.LastGood = c, nameOf(tags, c)
	}
	if runningSnapshot != "" {
		l.RunningCommit, l.Running = runningSnapshot, nameOf(tags, runningSnapshot)
	}
	if n := maxSeq(tags, applyTag); n > 0 {
		l.DefaultTarget = ApplyTag(n) + "^"
	}
	return l, nil
}

func (l *Listing) Text() string {
	var b strings.Builder
	if len(l.Entries) == 0 {
		b.WriteString("还没有快照\n")
	} else {
		fmt.Fprintf(&b, "最近的 %d 个快照（最新的在前）：\n", len(l.Entries))
		for _, e := range l.Entries {
			fmt.Fprintf(&b, "  %s  %s  %s  发起者：%s\n", e.Ref, e.Time.Format("2006-01-02 15:04:05"), e.Summary, cmp.Or(e.Requester, "无"))
		}
	}
	for _, row := range [2][4]string{
		{"last-good", l.LastGood, l.LastGoodCommit, "还没有"},
		{"runningSnapshot", l.Running, l.RunningCommit, "没有记录"},
	} {
		if row[1] == "" {
			fmt.Fprintf(&b, "%s：%s\n", row[0], row[3])
		} else {
			fmt.Fprintf(&b, "%s：%s（%s）\n", row[0], row[1], shortHash(row[2]))
		}
	}
	fmt.Fprintf(&b, "rollback 不指定快照时的默认目标：%s\n", cmp.Or(l.DefaultTarget, "没有（还没有应用记录，回滚时需要指定快照）"))
	return b.String()
}

func (r *Repo) DefaultRollbackTarget(ctx context.Context) (string, error) {
	n, err := r.NextApply(ctx)
	if err != nil {
		return "", err
	}
	if n == 1 {
		return "", errors.New("还没有任何应用记录，请指定要回滚到的快照")
	}
	return ApplyTag(n-1) + "^", nil
}

func (r *Repo) AppliesAfter(ctx context.Context, target string) ([]state.Reverted, error) {
	commit, err := r.Resolve(ctx, target)
	if err != nil {
		return nil, err
	}
	tags, err := r.tags(ctx)
	if err != nil {
		return nil, err
	}
	hist, err := r.history(ctx, commit+"..HEAD")
	if err != nil {
		return nil, err
	}
	byCommit := tagsByCommit(tags, applyTag.MatchString)
	var out []state.Reverted
	for i := len(hist) - 1; i >= 0; i-- {
		for _, name := range byCommit[hist[i].Commit] {
			out = append(out, state.Reverted{Ref: name, Summary: hist[i].Summary})
		}
	}
	return out, nil
}

func (r *Repo) SameTree(ctx context.Context, refA, refB string) (bool, error) {
	ca, cb, err := r.resolvePair(ctx, refA, refB)
	if err != nil {
		return false, err
	}
	ta, err := r.runTrim(ctx, "rev-parse", "--verify", "--end-of-options", ca+"^{tree}")
	if err != nil {
		return false, err
	}
	tb, err := r.runTrim(ctx, "rev-parse", "--verify", "--end-of-options", cb+"^{tree}")
	return ta == tb, err
}

func (r *Repo) diffStat(ctx context.Context, from, to string, paths ...string) (string, error) {
	args := []string{"diff", "--stat=200", "--end-of-options", from, to}
	if len(paths) > 0 {
		args = append(append(args, "--"), paths...)
	}
	out, err := r.run(ctx, args...)
	return strings.TrimRight(string(out), "\n"), err
}

func (r *Repo) DiffStat(ctx context.Context, ref, ref2 string) (string, error) {
	c1, err := r.Resolve(ctx, ref)
	if err != nil {
		return "", err
	}
	from, to, fromName, toName := c1, "", ref, ref2
	if ref2 == "" {
		p, _, err := r.revParse(ctx, c1+"^")
		if err != nil {
			return "", err
		}
		from, to, fromName, toName = cmp.Or(p, emptyTree), c1, ref+"^", ref
	} else if to, err = r.Resolve(ctx, ref2); err != nil {
		return "", err
	}
	stat, err := r.diffStat(ctx, from, to)
	if err != nil {
		return "", err
	}
	if stat == "" {
		return fmt.Sprintf("%s 与 %s 之间没有差别\n", fromName, toName), nil
	}
	return fmt.Sprintf("%s → %s 的改动：\n%s\n", fromName, toName, stat), nil
}

func (r *Repo) DiffUnified(ctx context.Context, ref, ref2 string) (string, error) {
	c1, err := r.Resolve(ctx, ref)
	if err != nil {
		return "", err
	}
	from, to := c1, ""
	if ref2 == "" {
		p, _, err := r.revParse(ctx, c1+"^")
		if err != nil {
			return "", err
		}
		from, to = cmp.Or(p, emptyTree), c1
	} else if to, err = r.Resolve(ctx, ref2); err != nil {
		return "", err
	}
	out, err := r.run(ctx, "diff", "--no-color", "--unified=3", "--end-of-options", from, to)
	if err != nil {
		return "", err
	}
	return string(out), nil
}

func (r *Repo) DiffStatPaths(ctx context.Context, from, to string, paths []string) (string, error) {
	a, b, err := r.resolvePair(ctx, from, to)
	if err != nil {
		return "", err
	}
	clean := make([]string, len(paths))
	for i, p := range paths {
		c := filepath.Clean(p)
		if filepath.IsAbs(c) || strings.HasPrefix(c, "..") {
			return "", fmt.Errorf("路径 %q 必须是工作目录中的相对路径", p)
		}
		clean[i] = c
	}
	return r.diffStat(ctx, a, b, clean...)
}

func (r *Repo) RestorePath(p string) (string, error) { return restorePath(p) }

func restorePath(p string) (string, error) {
	if filepath.IsAbs(p) {
		return "", fmt.Errorf("restore 的路径必须是相对 /bearbot 的路径（例如 workspace/.pi/extensions/x.ts），收到绝对路径 %s", p)
	}
	rel := filepath.Clean(p)
	if rel == "workspace/.pi" || strings.HasPrefix(rel, "workspace/.pi/") || rel == "profile/agent/settings.json" || rel == "profile/agent/models.json" {
		return rel, nil
	}
	return "", fmt.Errorf("只能恢复重启生效路径（workspace/.pi/**、profile/agent/settings.json、profile/agent/models.json）：%s", p)
}

type RestoreResult struct {
	Commit, Text      string
	Restored, NpmDirs []string
}

func (r *Repo) Restore(ctx context.Context, ref string, paths []string) (*RestoreResult, error) {
	commit, err := r.Resolve(ctx, ref)
	if err != nil {
		return nil, err
	}
	targets := RestartEffectivePaths
	if len(paths) > 0 {
		targets = nil
		for _, p := range paths {
			rel, err := restorePath(p)
			if err != nil {
				return nil, err
			}
			if !slices.Contains(targets, rel) {
				targets = append(targets, rel)
			}
		}
	}
	changed, npmDirs, err := r.restoreFiles(ctx, commit, targets)
	if err != nil {
		return nil, err
	}
	res := &RestoreResult{Commit: commit, Restored: changed}
	if len(changed) == 0 {
		res.Text = fmt.Sprintf("重启生效路径的内容与 %s 相同，没有需要恢复的文件\n", ref)
		return res, nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "已把 %d 个文件恢复到 %s（%s）：\n  %s\n", len(changed), ref, shortHash(commit), strings.Join(changed, "\n  "))
	for _, d := range npmDirs {
		cmd, err := r.installDeps(ctx, d)
		if err != nil {
			return nil, err
		}
		res.NpmDirs = append(res.NpmDirs, d.dir)
		fmt.Fprintf(&b, "已在 %s 执行 %s\n", d.dir, cmd)
	}
	res.Text = b.String()
	return res, nil
}

func (r *Repo) restoreFiles(ctx context.Context, commit string, targets []string) ([]string, []npmDir, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	res, err := proc.RunChecked(ctx, r.helperSpec(nil, "restore", append([]string{"--commit=" + commit, "--"}, targets...)...))
	if err != nil {
		return nil, nil, fmt.Errorf("以 %s 身份恢复文件失败：%w", r.users.Bearbot.Name, err)
	}
	return parseRestore(res.Stdout, targets)
}

func parseRestore(out []byte, targets []string) ([]string, []npmDir, error) {
	recs, err := splitNUL(out, "恢复的输出没有以 NUL 结束")
	if err != nil {
		return nil, nil, err
	}
	var changed []string
	var npm []npmDir
	for _, rec := range recs {
		switch kind, rest, _ := strings.Cut(rec, "\t"); kind {
		case "C":
			if err := checkEntryPath(rest, targets); err != nil {
				return nil, nil, err
			}
			if len(changed) > 0 && changed[len(changed)-1] >= rest {
				return nil, nil, fmt.Errorf("恢复的输出中的路径没有按顺序排列：%q 在 %q 之后", rest, changed[len(changed)-1])
			}
			changed = append(changed, rest)
		case "N":
			if sub, dir, ok := strings.Cut(rest, "\t"); !ok || (sub != "ci" && sub != "install") {
				return nil, nil, fmt.Errorf("恢复的输出中有无效的 npm 记录 %q", rec)
			} else {
				npm = append(npm, npmDir{dir, sub})
			}
		default:
			return nil, nil, fmt.Errorf("恢复的输出中有无效的记录 %q", rec)
		}
	}
	deps := dependencyDirs(changed)
	for i, d := range npm {
		if !slices.Contains(deps, d.dir) || (i > 0 && npm[i-1].dir >= d.dir) {
			return nil, nil, fmt.Errorf("恢复的输出中的 npm 目录 %q 不是改动的 package.json 或 lock 文件所在的目录，或者重复", d.dir)
		}
	}
	return changed, npm, nil
}

func (r *Repo) installDeps(ctx context.Context, d npmDir) (string, error) {
	_, err := proc.RunChecked(ctx, proc.RunSpec{
		Path: r.node, Args: []string{r.npm, d.sub}, Env: r.paths.ToolEnv(r.cfg),
		Dir: filepath.Join(r.paths.SnapshotWorkTree, d.dir), Credential: r.users.Credential(r.users.Bearbot),
		Timeout: NpmTimeout,
	})
	if err != nil {
		return "", fmt.Errorf("在 %s 执行 npm %s 失败：%w", d.dir, d.sub, err)
	}
	return "npm " + d.sub, nil
}

type entry struct{ mode, sha, path string }

func (e entry) record() string { return e.mode + " " + e.sha + "\t" + e.path + "\x00" }

func entryRecords(entries []entry) string {
	var b strings.Builder
	for _, e := range entries {
		b.WriteString(e.record())
	}
	return b.String()
}

func gitBaseArgs(gitDir string, extra ...string) []string {
	return append([]string{
		"--git-dir=" + gitDir, "-c", "core.excludesFile=/dev/null", "-c", "core.hooksPath=/dev/null",
		"-c", "core.attributesFile=" + filepath.Join(gitDir, "info", "attributes"),
		"-c", "core.quotePath=false", "-c", "gc.auto=0",
	}, extra...)
}

func leftOut(name string, isDir bool) bool {
	return strings.EqualFold(name, ".git") || (isDir && name == "node_modules") ||
		strings.HasSuffix(name, ".db") || strings.HasSuffix(name, ".log")
}

func belowAny(rel string, roots []string) bool {
	return slices.ContainsFunc(roots, func(r string) bool { return rel == r || strings.HasPrefix(rel, r+"/") })
}

func checkEntryPath(rel string, roots []string) error {
	if !belowAny(rel, roots) {
		return fmt.Errorf("路径 %q 不在快照保存的路径中", rel)
	}
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		switch {
		case part == "" || part == "." || part == "..":
			return fmt.Errorf("无效的路径 %q", rel)
		case leftOut(part, i < len(parts)-1):
			return fmt.Errorf("路径 %q 属于快照不保存的内容（.git、node_modules、*.db、*.log）", rel)
		}
	}
	return nil
}

func splitNUL(data []byte, errMsg string) ([]string, error) {
	if len(data) == 0 {
		return nil, nil
	}
	if data[len(data)-1] != 0 {
		return nil, errors.New(errMsg)
	}
	return strings.Split(string(data[:len(data)-1]), "\x00"), nil
}

type listedRow struct {
	fields []string
	path   string
}

func parseListing(data []byte, fields int) ([]listedRow, error) {
	recs, err := splitNUL(data, fmt.Sprintf("unexpected end of git output %q", data))
	if err != nil {
		return nil, err
	}
	rows := make([]listedRow, 0, len(recs))
	for _, rec := range recs {
		meta, path, ok := strings.Cut(rec, "\t")
		f := strings.Split(meta, " ")
		if !ok || len(f) != fields {
			return nil, fmt.Errorf("unexpected git output record %q", rec)
		}
		rows = append(rows, listedRow{fields: f, path: path})
	}
	return rows, nil
}

func parseEntries(data []byte, roots []string) ([]entry, error) {
	rows, err := parseListing(data, 2)
	if err != nil {
		return nil, err
	}
	seen, out := make(map[string]bool, len(rows)), make([]entry, 0, len(rows))
	for _, row := range rows {
		mode, sha, path := row.fields[0], row.fields[1], row.path
		switch {
		case (mode != modeFile && mode != modeExec && mode != modeSymlink) || !objectName.MatchString(sha):
			return nil, fmt.Errorf("快照内容列表中 %q 的条目 %q %q 无效", path, mode, sha)
		case seen[path]:
			return nil, fmt.Errorf("快照内容列表中 %q 出现了两次", path)
		}
		if err := checkEntryPath(path, roots); err != nil {
			return nil, err
		}
		seen[path] = true
		out = append(out, entry{mode, sha, path})
	}
	return out, nil
}

func verifyEntries(listing []byte, shaCol int, want []entry, what string) error {
	rows, err := parseListing(listing, 3)
	if err != nil {
		return err
	}
	got := make(map[string]entry, len(rows))
	for _, row := range rows {
		got[row.path] = entry{row.fields[0], row.fields[shaCol], row.path}
	}
	for _, e := range want {
		if g, ok := got[e.path]; !ok {
			return fmt.Errorf("git 没有把 %s 写入%s（git 不接受这个路径）", e.path, what)
		} else if g != e {
			return fmt.Errorf("%s中的 %s 是 %s %s，应为 %s %s", what, e.path, g.mode, g.sha, e.mode, e.sha)
		}
		delete(got, e.path)
	}
	for path := range got {
		return fmt.Errorf("%s中多出了 %s", what, path)
	}
	return nil
}

func checkBlobs(entries []entry, allowMissing bool, run func(io.Reader, ...string) ([]byte, error)) (map[string]bool, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	shas := make([]string, len(entries))
	for i, e := range entries {
		shas[i] = e.sha
	}
	slices.Sort(shas)
	unique := slices.Compact(shas)
	out, err := run(strings.NewReader(strings.Join(unique, "\n")+"\n"), "cat-file", "--batch-check=%(objectname) %(objecttype)", "--buffer")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(lines) != len(unique) {
		return nil, fmt.Errorf("git cat-file 返回了 %d 行，应为 %d 行", len(lines), len(unique))
	}
	missing := map[string]bool{}
	for i, line := range lines {
		sha, typ, ok := strings.Cut(line, " ")
		if !ok || sha != unique[i] {
			return nil, fmt.Errorf("git cat-file 对 %s 返回了 %q", unique[i], line)
		}
		if typ == "missing" && allowMissing {
			missing[sha] = true
		} else if typ != "blob" {
			return nil, fmt.Errorf("快照内容的对象 %s 不在仓库中或者不是 blob（%s）", sha, typ)
		}
	}
	return missing, nil
}

func quoteC(path string) string {
	var b strings.Builder
	b.WriteByte('"')
	for i := range len(path) {
		switch c := path[i]; {
		case c == '"' || c == '\\':
			b.WriteString(`\` + string(c))
		case c < 0x20 || c == 0x7f:
			fmt.Fprintf(&b, "\\%03o", c)
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
	return b.String()
}
