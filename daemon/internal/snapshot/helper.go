package snapshot

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"bearbot/daemon/internal/proc"
)

const HelperCommand = "__snapshot"

func RunHelper(args []string) (err error) {
	if len(args) == 0 {
		return errors.New(HelperCommand + "：缺少 scan 或 restore")
	}
	fl := flag.NewFlagSet(HelperCommand+" "+args[0], flag.ContinueOnError)
	fl.SetOutput(io.Discard)
	git, repo, workTree, commit := fl.String("git", "", ""), fl.String("repo", "", ""), fl.String("work-tree", "", ""), fl.String("commit", "", "")
	if err := fl.Parse(args[1:]); err != nil {
		return fmt.Errorf("%s：%w", HelperCommand, err)
	}
	for _, kv := range [][2]string{{"git", *git}, {"repo", *repo}, {"work-tree", *workTree}} {
		if !filepath.IsAbs(kv[1]) {
			return fmt.Errorf("%s：--%s 必须是绝对路径，收到 %q", HelperCommand, kv[0], kv[1])
		}
	}
	var targets []string
	switch args[0] {
	case "scan":
		if *commit != "" || fl.NArg() != 0 {
			return errors.New(HelperCommand + " scan 不接受 --commit 和路径")
		}
	case "restore":
		if !objectName.MatchString(*commit) {
			return fmt.Errorf("%s restore：--commit 必须是 40 位十六进制的提交，收到 %q", HelperCommand, *commit)
		}
		if fl.NArg() == 0 {
			return errors.New(HelperCommand + " restore 需要路径")
		}
		targets = make([]string, fl.NArg())
		for i, p := range fl.Args() {
			if targets[i], err = restorePath(p); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("%s：未知的操作 %q", HelperCommand, args[0])
	}
	tmp, err := os.MkdirTemp("", "bearbot-snapshot-")
	if err != nil {
		return err
	}
	defer func() {
		if rerr := os.RemoveAll(tmp); err == nil {
			err = rerr
		}
	}()
	ctx := context.Background()
	h := &helper{*git, *workTree, tmp, filepath.Join(tmp, "repo")}
	if _, err := h.run(ctx, gitCall{}, "init", "-q", "--bare", "--template="); err != nil {
		return fmt.Errorf("创建临时仓库失败：%w", err)
	}
	if err := os.Mkdir(filepath.Join(tmp, "links"), 0o700); err != nil {
		return err
	}
	for _, f := range [2][2]string{
		{filepath.Join(h.repo, "info", "attributes"), Attributes},
		{filepath.Join(h.repo, "objects", "info", "alternates"), filepath.Join(*repo, "objects") + "\n"},
	} {
		if err = os.MkdirAll(filepath.Dir(f[0]), 0o700); err == nil {
			err = os.WriteFile(f[0], []byte(f[1]), 0o600)
		}
		if err != nil {
			return err
		}
	}
	if args[0] == "scan" {
		return h.scan(ctx, os.Stdout)
	}
	return h.restore(ctx, *commit, targets, os.Stdout)
}

type helper struct{ git, workTree, tmp, repo string }

type gitCall struct {
	stdin    io.Reader
	stdout   io.Writer
	workTree bool
	env      []string
}

func (h *helper) run(ctx context.Context, c gitCall, args ...string) ([]byte, error) {
	extra := []string{"-c", "core.autocrlf=false", "-c", "core.symlinks=true", "-c", "core.fileMode=true", "-c", "core.fsmonitor=false"}
	if c.workTree {
		extra = append(extra, "--work-tree="+h.workTree)
	}
	res, err := proc.RunChecked(ctx, proc.RunSpec{
		Path: h.git, Args: append(gitBaseArgs(h.repo, extra...), args...),
		Env: append(os.Environ(), c.env...), Dir: h.workTree,
		Stdin: c.stdin, Stdout: c.stdout, Timeout: GitTimeout,
	})
	if err != nil {
		return nil, err
	}
	return res.Stdout, nil
}

type file struct{ path, mode, source string }

func existingRoot(workTree, root string) (string, bool, error) {
	parts, cur := strings.Split(root, "/"), workTree
	for i, part := range parts {
		if i < len(parts)-1 && leftOut(part, true) {
			return "", false, nil
		}
		cur = filepath.Join(cur, part)
		if info, err := os.Lstat(cur); errors.Is(err, os.ErrNotExist) || (err == nil && i < len(parts)-1 && !info.IsDir()) {
			return "", false, nil
		} else if err != nil {
			return "", false, err
		}
	}
	return cur, true, nil
}

func (h *helper) walk(ctx context.Context, roots []string) ([]entry, []file, []string, error) {
	var out []file
	var left []string
	seen := map[string]bool{}
	for _, root := range roots {
		abs, ok, err := existingRoot(h.workTree, root)
		if err != nil {
			return nil, nil, nil, err
		}
		if !ok {
			continue
		}
		err = filepath.WalkDir(abs, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return fmt.Errorf("读取 %s 失败：%w", p, err)
			}
			rel := root + strings.TrimPrefix(p, abs)
			if leftOut(d.Name(), d.IsDir()) {
				left = append(left, rel)
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			typ := d.Type()
			if typ.IsDir() || seen[rel] {
				return nil
			}
			seen[rel] = true
			switch {
			case typ&fs.ModeSymlink != 0:
				target, err := os.Readlink(p)
				if err != nil {
					return fmt.Errorf("读取符号链接 %s 失败：%w", p, err)
				}
				source := filepath.Join(h.tmp, "links", strconv.Itoa(len(out)))
				if err := os.WriteFile(source, []byte(target), 0o600); err != nil {
					return err
				}
				out = append(out, file{rel, modeSymlink, source})
			case typ.IsRegular():
				info, err := d.Info()
				if err != nil {
					return fmt.Errorf("读取 %s 失败：%w", p, err)
				}
				mode := modeFile
				if info.Mode().Perm()&0o100 != 0 {
					mode = modeExec
				}
				out = append(out, file{rel, mode, rel})
			default:
				return fmt.Errorf("%s 不是普通文件、目录或符号链接（%s），快照无法保存它", p, typ)
			}
			return nil
		})
		if err != nil {
			return nil, nil, nil, err
		}
	}
	slices.SortFunc(out, func(a, b file) int { return strings.Compare(a.path, b.path) })
	shas, err := h.hash(ctx, out, false)
	if err != nil {
		return nil, nil, nil, err
	}
	entries := make([]entry, len(out))
	for i, f := range out {
		entries[i] = entry{f.mode, shas[i], f.path}
	}
	return entries, out, left, nil
}

func (h *helper) hash(ctx context.Context, files []file, write bool) ([]string, error) {
	if len(files) == 0 {
		return nil, nil
	}
	var list strings.Builder
	for _, f := range files {
		list.WriteString(quoteC(f.source) + "\n")
	}
	args := []string{"hash-object", "--no-filters", "--stdin-paths"}
	if write {
		args = append(args, "-w")
	}
	out, err := h.run(ctx, gitCall{stdin: strings.NewReader(list.String())}, args...)
	if err != nil {
		return nil, fmt.Errorf("计算快照内容的对象名失败：%w", err)
	}
	shas := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(shas) != len(files) {
		return nil, fmt.Errorf("git hash-object 返回了 %d 个对象名，应为 %d 个", len(shas), len(files))
	}
	for _, s := range shas {
		if !objectName.MatchString(s) {
			return nil, fmt.Errorf("git hash-object 返回了无效的对象名 %q", s)
		}
	}
	return shas, nil
}

func (h *helper) scan(ctx context.Context, out io.Writer) error {
	entries, files, _, err := h.walk(ctx, TrackedPaths)
	if err != nil {
		return err
	}
	missing, err := checkBlobs(entries, true, func(in io.Reader, a ...string) ([]byte, error) { return h.run(ctx, gitCall{stdin: in}, a...) })
	if err != nil {
		return err
	}
	// Re-hash missing blobs with -w so stored hashes match the exact packed content.
	var idx []int
	var toWrite []file
	for i, e := range entries {
		if missing[e.sha] {
			idx, toWrite = append(idx, i), append(toWrite, files[i])
		}
	}
	written, err := h.hash(ctx, toWrite, true)
	if err != nil {
		return err
	}
	for j, i := range idx {
		entries[i].sha = written[j]
	}
	list := entryRecords(entries)
	if _, err := fmt.Fprintf(out, "%d\n%s", len(list), list); err != nil {
		return err
	}
	if len(written) == 0 {
		return nil
	}
	pack := slices.Compact(slices.Sorted(slices.Values(written)))
	if _, err := h.run(ctx, gitCall{stdin: strings.NewReader(strings.Join(pack, "\n") + "\n"), stdout: out}, "pack-objects", "--stdout", "-q"); err != nil {
		return fmt.Errorf("打包新的快照对象失败：%w", err)
	}
	return nil
}

func (h *helper) restore(ctx context.Context, commit string, targets []string, out io.Writer) error {
	currentList, _, left, err := h.walk(ctx, targets)
	if err != nil {
		return err
	}
	listing, err := h.run(ctx, gitCall{}, "ls-tree", "-r", "-z", "--full-tree", "--end-of-options", commit)
	if err != nil {
		return err
	}
	rows, err := parseListing(listing, 3)
	if err != nil {
		return err
	}
	target := map[string]entry{}
	for _, row := range rows {
		if !belowAny(row.path, targets) {
			continue
		}
		if row.fields[0] == modeGitlink {
			return fmt.Errorf("快照提交 %s 中的 %s 是子模块链接（gitlink），其中没有文件内容，无法恢复", commit, row.path)
		}
		target[row.path] = entry{row.fields[0], row.fields[2], row.path}
	}
	// Refuse to replace a directory that holds left-out content (.git, node_modules, *.db, *.log) with a file.
	for _, l := range left {
		for p := l; p != "."; p = filepath.Dir(p) {
			if _, ok := target[p]; ok {
				return fmt.Errorf("快照提交 %s 中的 %s 是文件或符号链接，而现在这里是目录，其中有快照不保存的 %s；恢复会把整个目录删除，所以没有恢复。请先移走 %s", commit, p, l, l)
			}
		}
	}
	var existing []string
	for _, e := range currentList {
		if t, ok := target[e.path]; !ok || t != e {
			existing = append(existing, e.path)
		}
		delete(target, e.path)
	}
	added := slices.Sorted(maps.Keys(target))
	changed := slices.Concat(existing, added)
	slices.Sort(changed)
	if len(changed) > 0 {
		if _, err := h.run(ctx, gitCall{stdin: strings.NewReader(entryRecords(currentList))}, "update-index", "-z", "--index-info"); err != nil {
			return fmt.Errorf("写入当前内容的索引失败：%w", err)
		}
		staged, err := h.run(ctx, gitCall{}, "ls-files", "-s", "-z")
		if err != nil {
			return err
		}
		if err := verifyEntries(staged, 1, currentList, "当前内容的索引"); err != nil {
			return err
		}
		// Restore existing paths before added paths so directories turning into files are emptied first.
		for _, pass := range [2][]string{existing, added} {
			if len(pass) == 0 {
				continue
			}
			call := gitCall{stdin: strings.NewReader(strings.Join(pass, "\x00") + "\x00"), workTree: true, env: []string{"GIT_LITERAL_PATHSPECS=1"}}
			if _, err := h.run(ctx, call, "restore", "--source="+commit, "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"); err != nil {
				return fmt.Errorf("git restore 失败：%w", err)
			}
		}
	}
	npm, err := h.npmDirs(changed)
	if err != nil {
		return err
	}
	var res strings.Builder
	for _, p := range changed {
		res.WriteString("C\t" + p + "\x00")
	}
	for _, d := range npm {
		res.WriteString("N\t" + d.sub + "\t" + d.dir + "\x00")
	}
	_, err = io.WriteString(out, res.String())
	return err
}

type npmDir struct{ dir, sub string }

var depFiles = []string{"package.json", "package-lock.json", "npm-shrinkwrap.json"}

func (h *helper) npmDirs(changed []string) ([]npmDir, error) {
	var out []npmDir
	for _, dir := range dependencyDirs(changed) {
		abs := filepath.Join(h.workTree, dir)
		if _, err := os.Lstat(filepath.Join(abs, "package.json")); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return nil, err
		}
		sub := "install"
		for _, lock := range depFiles[1:] {
			if _, err := os.Lstat(filepath.Join(abs, lock)); err == nil {
				sub = "ci"
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
		out = append(out, npmDir{dir, sub})
	}
	return out, nil
}

func dependencyDirs(changed []string) []string {
	var dirs []string
	for _, f := range changed {
		if slices.Contains(depFiles, filepath.Base(f)) && !slices.Contains(dirs, filepath.Dir(f)) {
			dirs = append(dirs, filepath.Dir(f))
		}
	}
	slices.Sort(dirs)
	return dirs
}
