package classifierturn

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	udiff "github.com/aymanbagabas/go-udiff"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/layout"
)

type FileType string

const (
	TypeMissing   FileType = "missing"
	TypeRegular   FileType = "regular"
	TypeSymlink   FileType = "symlink"
	TypeDirectory FileType = "directory"
	TypeOther     FileType = "other"
	DiffLimit              = 4000
)

var ErrNoTurn = errors.New("没有未结束的 CLASSIFIER.md 回合记录")

type FileState struct {
	Type       FileType `json:"type"`
	Size       int64    `json:"size"`
	Nlink      uint64   `json:"nlink"`
	LinkTarget string   `json:"linkTarget,omitempty"`
	Content    []byte   `json:"-"`
	Truncated  bool     `json:"-"`
}

func (s FileState) Summary() string {
	switch s.Type {
	case TypeMissing:
		return "不存在"
	case TypeRegular:
		h := sha256.Sum256(s.Content)
		digest := hex.EncodeToString(h[:])[:12]
		if s.Truncated {
			return fmt.Sprintf("普通文件，%d 字节，只读取了前 %d 字节，这部分的 sha256 %s", s.Size, len(s.Content), digest)
		}
		return fmt.Sprintf("普通文件，%d 字节，sha256 %s", s.Size, digest)
	case TypeSymlink:
		return "符号链接，指向 " + s.LinkTarget
	case TypeDirectory:
		return "目录"
	default:
		return "特殊文件（不是普通文件、目录或符号链接）"
	}
}

type Record struct {
	TurnID    string    `json:"turnId"`
	StartedAt time.Time `json:"startedAt"`
	Senders   []string  `json:"senders"`
	File      FileState `json:"file"`
}

type StartResult struct {
	Exists  bool    `json:"exists"`
	Regular bool    `json:"regular"`
	Size    int64   `json:"size"`
	Content *string `json:"content,omitempty"`
}

type RestoreRecord struct {
	Type          string    `json:"type"`
	Time          time.Time `json:"time"`
	TurnID        string    `json:"turnId"`
	BeforeType    FileType  `json:"beforeType"`
	AfterType     FileType  `json:"afterType"`
	BeforeSummary string    `json:"beforeSummary"`
	AfterSummary  string    `json:"afterSummary"`
	Senders       []string  `json:"senders"`
}

type EndResult struct {
	Changed, Restored bool
	Detail            string
	Record            *RestoreRecord
	Turn              *Record
}

type Recorder struct {
	paths layout.Paths
	users *layout.Users
}

func New(paths layout.Paths, users *layout.Users) *Recorder {
	return &Recorder{paths: paths, users: users}
}

func (r *Recorder) recordPath() string {
	return filepath.Join(r.paths.ClassifierTurnDir, "current.json")
}
func (r *Recorder) contentPath() string {
	return filepath.Join(r.paths.ClassifierTurnDir, "current.content")
}

func (r *Recorder) Capture(limit int64) (FileState, error) {
	path := r.paths.ClassifierMD
	for range 5 {
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return FileState{Type: TypeMissing}, nil
		}
		if err != nil {
			return FileState{}, fmt.Errorf("无法读取 %s 的状态：%w", path, err)
		}
		mode := info.Mode()
		switch {
		case mode&os.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.EINVAL) {
				continue
			}
			if err != nil {
				return FileState{}, fmt.Errorf("无法读取符号链接 %s：%w", path, err)
			}
			return FileState{Type: TypeSymlink, Size: int64(len(target)), LinkTarget: target}, nil
		case mode.IsDir():
			return FileState{Type: TypeDirectory, Size: info.Size()}, nil
		case mode.IsRegular():
			if st, retry, err := readRegular(path, limit); err != nil || !retry {
				return st, err
			}
		default:
			return FileState{Type: TypeOther, Size: info.Size()}, nil
		}
	}
	return FileState{}, fmt.Errorf("%s 在读取期间不断变化", path)
}

func readRegular(path string, limit int64) (FileState, bool, error) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOENT) {
			return FileState{}, true, nil
		}
		return FileState{}, false, fmt.Errorf("无法打开 %s：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return FileState{}, false, fmt.Errorf("无法读取 %s 的状态：%w", path, err)
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFREG:
	case unix.S_IFDIR:
		return FileState{Type: TypeDirectory, Size: st.Size}, false, nil
	default:
		return FileState{Type: TypeOther, Size: st.Size}, false, nil
	}
	var src io.Reader = f
	if limit >= 0 {
		src = io.LimitReader(f, limit+1)
	}
	content, err := io.ReadAll(src)
	if err != nil {
		return FileState{}, false, fmt.Errorf("读取 %s 失败：%w", path, err)
	}
	fs := FileState{Type: TypeRegular, Size: int64(len(content)), Nlink: uint64(st.Nlink), Content: content}
	if limit >= 0 && int64(len(content)) > limit {
		fs.Content, fs.Truncated, fs.Size = content[:limit], true, max(st.Size, limit+1)
	}
	return fs, false, nil
}

func (r *Recorder) Pending() (*Record, error) {
	data, err := os.ReadFile(r.recordPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var rec Record
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, fmt.Errorf("无法解析 %s：%w", r.recordPath(), err)
	}
	if rec.File.Type == TypeRegular {
		content, err := os.ReadFile(r.contentPath())
		if err != nil {
			return nil, fmt.Errorf("回合记录缺少 CLASSIFIER.md 的内容：%w", err)
		}
		if int64(len(content)) != rec.File.Size {
			return nil, fmt.Errorf("回合记录中 CLASSIFIER.md 的内容长度为 %d，记录的大小为 %d", len(content), rec.File.Size)
		}
		rec.File.Content = content
	}
	return &rec, nil
}

func (r *Recorder) Start(turnID string, senders []string, rulesMaxBytes int64) (*StartResult, *Record, error) {
	if turnID == "" {
		return nil, nil, errors.New("turnId 不能为空")
	}
	if pending, err := r.Pending(); err != nil {
		return nil, nil, err
	} else if pending != nil {
		return nil, nil, fmt.Errorf("回合 %s 的 CLASSIFIER.md 记录还没有结束", pending.TurnID)
	}
	st, err := r.Capture(-1)
	if err != nil {
		return nil, nil, err
	}
	rec := &Record{TurnID: turnID, StartedAt: time.Now(), Senders: append([]string{}, senders...), File: st}
	if st.Type == TypeRegular {
		if err := writeAtomic(r.contentPath(), ".tmp-*", st.Content, 0, nil); err != nil {
			return nil, nil, err
		}
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return nil, nil, err
	}
	if err := writeAtomic(r.recordPath(), ".tmp-*", data, 0, nil); err != nil {
		return nil, nil, err
	}
	res := &StartResult{Exists: st.Type != TypeMissing, Regular: st.Type == TypeRegular, Size: st.Size}
	if st.Type == TypeRegular && st.Size <= rulesMaxBytes {
		content := string(st.Content)
		res.Content = &content
	}
	return res, rec, nil
}

func writeAtomic(dst, pattern string, data []byte, mode os.FileMode, owner *layout.Users) (retErr error) {
	f, err := os.CreateTemp(filepath.Dir(dst), pattern)
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer func() {
		if f != nil {
			f.Close()
		}
		if retErr != nil {
			os.Remove(tmp)
		}
	}()
	if _, err := f.Write(data); err != nil {
		return err
	}
	if mode != 0 {
		if err := f.Chmod(mode); err != nil {
			return err
		}
	}
	if owner != nil && !owner.Rootless {
		if err := f.Chown(int(owner.Bearbot.UID), int(owner.Bearbot.GID)); err != nil {
			return err
		}
	}
	closed := f
	f = nil
	if err := cmp.Or(closed.Sync(), closed.Close()); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func changed(start, end FileState) bool {
	if start.Type != end.Type {
		return true
	}
	switch start.Type {
	case TypeRegular:
		return !bytes.Equal(start.Content, end.Content) || start.Nlink != end.Nlink
	case TypeSymlink:
		return start.LinkTarget != end.LinkTarget
	default:
		return false
	}
}

func (r *Recorder) End(turnID string) (*EndResult, error) {
	rec, err := r.Pending()
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, ErrNoTurn
	}
	if turnID != "" && turnID != rec.TurnID {
		return nil, fmt.Errorf("未结束的回合是 %s，不是 %s", rec.TurnID, turnID)
	}
	limit := 4 * int64(DiffLimit)
	if rec.File.Type == TypeRegular {
		limit += rec.File.Size
	}
	end, err := r.Capture(limit)
	if err != nil {
		return nil, err
	}
	res := &EndResult{Turn: rec}
	if changed(rec.File, end) {
		res.Changed = true
		after := end
		if rec.File.Type == TypeRegular || rec.File.Type == TypeMissing {
			if err := r.restore(rec.File, end); err != nil {
				return nil, err
			}
			res.Restored = true
			if after, err = r.Capture(limit); err != nil {
				return nil, err
			}
		}
		res.Detail = detail(rec, end, after, res.Restored)
		res.Record = &RestoreRecord{
			Type: "restore", Time: time.Now(), TurnID: rec.TurnID,
			BeforeType: end.Type, AfterType: after.Type,
			BeforeSummary: end.Summary(), AfterSummary: after.Summary(), Senders: rec.Senders,
		}
	}
	if err := os.Remove(r.recordPath()); err != nil {
		return nil, err
	}
	if err := os.Remove(r.contentPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return res, nil
}

func (r *Recorder) restore(start, end FileState) error {
	path := r.paths.ClassifierMD
	if end.Type == TypeDirectory || start.Type == TypeMissing {
		if err := os.RemoveAll(path); err != nil {
			return fmt.Errorf("删除 %s 失败：%w", path, err)
		}
	}
	if start.Type != TypeMissing {
		if err := writeAtomic(path, ".CLASSIFIER.md.restore-*", start.Content, 0o664, r.users); err != nil {
			return fmt.Errorf("恢复 %s 失败：%w", path, err)
		}
	}
	d, err := os.Open(r.paths.WorkspaceDir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func detail(rec *Record, end, after FileState, restored bool) string {
	var b strings.Builder
	msg := "CLASSIFIER.md 在 member 回合 %s 中有变化。回合开始时它不是普通文件，daemon 没有恢复，只报告这次变化。\n"
	diffTitle := "内容差异：\n"
	if restored {
		msg = "CLASSIFIER.md 在 member 回合 %s 中被改动，daemon 已把它恢复为回合开始时的状态。\n"
		diffTitle = "被撤销的改动：\n"
	}
	fmt.Fprintf(&b, msg, rec.TurnID)
	if len(rec.Senders) > 0 {
		fmt.Fprintf(&b, "本轮的触发消息发送者：%s\n", strings.Join(rec.Senders, "、"))
	}
	fmt.Fprintf(&b, "回合开始时：%s\n回合结束时：%s\n", rec.File.Summary(), end.Summary())
	if end.Truncated {
		fmt.Fprintf(&b, "回合结束时文件有 %d 字节，daemon 只读取了前 %d 字节用于比较和生成差异。\n", end.Size, len(end.Content))
	}
	if restored {
		fmt.Fprintf(&b, "恢复之后：%s\n", after.Summary())
	}
	var startText, endText string
	if rec.File.Type == TypeRegular {
		startText = string(rec.File.Content)
	}
	if end.Type == TypeRegular {
		endText = string(end.Content)
	}
	if diff := udiff.Unified("回合开始时", "回合结束时", startText, endText); diff != "" {
		b.WriteString(diffTitle)
		if utf8.RuneCountInString(diff) > DiffLimit {
			diff = string([]rune(diff)[:DiffLimit]) + fmt.Sprintf("\n…（差异超过 %d 字符，后面的部分已截断）\n", DiffLimit)
		}
		b.WriteString(diff)
	} else if end.Type == TypeRegular && rec.File.Type == TypeRegular {
		fmt.Fprintf(&b, "内容相同，硬链接数从 %d 变为 %d（文件被链接到了其他路径）。\n", rec.File.Nlink, end.Nlink)
	}
	return b.String()
}
