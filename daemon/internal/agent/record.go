package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"bearbot/daemon/internal/check"
	"bearbot/daemon/internal/fsutil"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

const (
	StatusRepairing   = "repairing"
	StatusResuming    = "resuming"
	StatusProbation   = "probation"
	StatusMaintenance = "maintenance"
	StatusClosed      = "closed"

	ResolvedByRecovery   = "recovery"
	ResolvedByResume     = "resume"
	ResolvedByRollback   = "rollback"
	ResolvedBySuperseded = "superseded"
)

type Repair struct {
	StartedAt         time.Time `json:"startedAt"`
	Note              string    `json:"note"`
	MaintenanceReason string    `json:"maintenanceReason,omitempty"`
	Result            string    `json:"result"`
}

type CheckSummary struct {
	ID         string `json:"id"`
	Passed     bool   `json:"passed"`
	ReportPath string `json:"reportPath"`
	Problems   string `json:"problems"`
}

type StartSummary struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
}

type Attempt struct {
	N          int                 `json:"n"`
	Snapshot   string              `json:"snapshot"`
	Commit     string              `json:"commit"`
	ReportedAt time.Time           `json:"reportedAt"`
	Report     wire.RecoveryReport `json:"report"`
	Check      *CheckSummary       `json:"check"`
	Start      *StartSummary       `json:"start"`
}

type Resolution struct {
	Kind    string `json:"kind"`
	Attempt int    `json:"attempt"`
	Detail  string `json:"detail"`
}

type IncidentRecord struct {
	ID                string           `json:"id"`
	CreatedAt         time.Time        `json:"createdAt"`
	Trigger           string           `json:"trigger"`
	Detail            string           `json:"detail"`
	Exit              *proc.ExitStatus `json:"exit"`
	StderrTail        []string         `json:"stderrTail"`
	RPCEvents         []string         `json:"rpcEvents"`
	LastApply         *state.Applied   `json:"lastApply"`
	Origin            state.Origin     `json:"origin"`
	LastGood          *string          `json:"lastGood"`
	DiffStat          string           `json:"diffStat"`
	Before            string           `json:"before"`
	Repairs           []Repair         `json:"repairs"`
	Attempts          []Attempt        `json:"attempts"`
	Status            string           `json:"status"`
	MaintenanceReason string           `json:"maintenanceReason"`
	Resolution        *Resolution      `json:"resolution"`
	ClosedAt          *time.Time       `json:"closedAt"`
}

var incidentIDPattern = regexp.MustCompile(`^inc-[0-9]{14}$`)

func ValidIncidentID(id string) bool { return incidentIDPattern.MatchString(id) }

func incidentRecordPath(p layout.Paths, id string) string {
	return filepath.Join(p.IncidentDir(id), "incident.json")
}

func LoadIncident(p layout.Paths, id string) (*IncidentRecord, error) {
	if !ValidIncidentID(id) {
		return nil, fmt.Errorf("无效的故障 id %q（格式为 inc-<14 位数字>）", id)
	}
	data, err := os.ReadFile(incidentRecordPath(p, id))
	if errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("故障 %s 不存在", id)
	}
	if err != nil {
		return nil, fmt.Errorf("读取故障记录 %s 失败：%w", id, err)
	}
	var rec IncidentRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, fmt.Errorf("无法解析 %s：%w", incidentRecordPath(p, id), err)
	}
	return &rec, nil
}

func writeIncidentFile(path string, data []byte) error {
	if err := fsutil.WriteFileAtomic(path, data, fsutil.AtomicOptions{Mode: 0o644}); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	return nil
}

func (r *IncidentRecord) Save(p layout.Paths) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	if err := writeIncidentFile(incidentRecordPath(p, r.ID), append(data, '\n')); err != nil {
		return err
	}
	return writeIncidentFile(filepath.Join(p.IncidentDir(r.ID), "report.md"), []byte(r.ReportMarkdown()))
}

func (r *IncidentRecord) SaveAttempt(p layout.Paths, a Attempt) error {
	dir := filepath.Join(p.IncidentDir(r.ID), "attempts")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return writeIncidentFile(filepath.Join(dir, fmt.Sprintf("%d.md", a.N)), []byte(a.Markdown(r.ID)))
}

func (r *IncidentRecord) setAttempt(a Attempt) {
	if existing := r.attempt(a.N); existing != nil {
		*existing = a
		return
	}
	r.Attempts = append(r.Attempts, a)
}

func (r *IncidentRecord) attempt(n int) *Attempt {
	for i := range r.Attempts {
		if r.Attempts[i].N == n {
			return &r.Attempts[i]
		}
	}
	return nil
}

var incidentStatusTexts = map[string]string{
	StatusRepairing: "修复中", StatusResuming: "恢复中", StatusProbation: "观察期", StatusMaintenance: "维护状态", StatusClosed: "已关闭",
}

func IncidentStatusText(s string) string {
	if t, ok := incidentStatusTexts[s]; ok {
		return t
	}
	return s
}

func exitText(e *proc.ExitStatus) string {
	if e == nil {
		return "无（进程没有退出或没有进程）"
	}
	return e.String()
}

func orNone(s string) string {
	if strings.TrimSpace(s) == "" {
		return "无"
	}
	return s
}

func derefOrNone(p *string) string {
	if p == nil {
		return "无"
	}
	return *p
}

func originText(o state.Origin) string {
	return fmt.Sprintf("发起者 %s，会话串 %s", derefOrNone(o.Requester), derefOrNone(o.Thread))
}

func lastApplyText(a *state.Applied) string {
	if a == nil {
		return "无"
	}
	return fmt.Sprintf("快照 %s，摘要 %s，%s", a.Snapshot, a.Summary, originText(a.Origin))
}

func resolutionText(r *Resolution) string {
	if r == nil {
		return "尚未解决"
	}
	switch r.Kind {
	case ResolvedByRecovery:
		return fmt.Sprintf("recovery 第 %d 次修复", r.Attempt)
	case ResolvedByResume:
		return "管理员执行 resume，不做改动恢复运行"
	case ResolvedByRollback:
		return "管理员回滚：" + r.Detail
	case ResolvedBySuperseded:
		return "修复后的版本没有度过观察期：" + r.Detail
	default:
		return r.Kind + "：" + r.Detail
	}
}

func (a Attempt) Markdown(id string) string {
	return fmt.Sprintf("# 故障 %s 第 %d 次修复\n\n- 报告时间：%s\n- 快照：%s（%s）\n\n## recovery 的报告\n\n- 状态：%s\n- 改动的文件：%s\n\n### 摘要\n\n%s\n\n### 经验\n\n%s\n\n## 验证\n\n%s",
		id, a.N, a.ReportedAt.Local().Format(time.DateTime), a.Snapshot, a.Commit,
		a.Report.Status, orNone(strings.Join(a.Report.ChangedFiles, "、")),
		strings.TrimSpace(a.Report.Summary), orNone(strings.TrimSpace(a.Report.Lesson)), a.verificationText())
}

func (a Attempt) verificationText() string {
	var b strings.Builder
	switch {
	case a.Check == nil:
		b.WriteString("- 检查：还没有执行\n")
	case a.Check.Passed:
		fmt.Fprintf(&b, "- 检查：通过（%s，报告 %s）\n", a.Check.ID, a.Check.ReportPath)
	default:
		fmt.Fprintf(&b, "- 检查：未通过（%s，报告 %s）\n\n%s\n", a.Check.ID, a.Check.ReportPath, a.Check.Problems)
	}
	if a.Start != nil {
		if a.Start.OK {
			b.WriteString("- 启动：agent 进程启动成功，进入观察期\n")
		} else {
			fmt.Fprintf(&b, "- 启动：agent 进程启动失败\n\n%s\n", a.Start.Error)
		}
	}
	return b.String()
}

func (r *IncidentRecord) ReportMarkdown() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# 故障 %s\n\n- 状态：%s\n- 建立时间：%s\n", r.ID, IncidentStatusText(r.Status), r.CreatedAt.Local().Format(time.DateTime))
	if r.ClosedAt != nil {
		fmt.Fprintf(&b, "- 关闭时间：%s\n", r.ClosedAt.Local().Format(time.DateTime))
	}
	fmt.Fprintf(&b, "- 触发：%s\n- 退出码 / 信号：%s\n- 最近一次应用：%s\n- 引起故障的应用：%s\n- 故障时的快照：%s\n- 结果：%s\n",
		r.Trigger, exitText(r.Exit), lastApplyText(r.LastApply), originText(r.Origin), r.Before, resolutionText(r.Resolution))
	if r.Status == StatusMaintenance && r.MaintenanceReason != "" {
		fmt.Fprintf(&b, "- 进入维护状态的原因：%s\n", r.MaintenanceReason)
	}
	fmt.Fprintf(&b, "\n## 详情\n\n%s\n", orNone(r.Detail))
	if r.DiffStat != "" {
		lastGood := "init"
		if r.LastGood != nil {
			lastGood = *r.LastGood
		}
		fmt.Fprintf(&b, "\n## 相对 last-good（%s）的改动\n\n```\n%s\n```\n", lastGood, r.DiffStat)
	}
	if len(r.Repairs) > 0 {
		b.WriteString("\n## 修复过程\n\n")
		for i, rep := range r.Repairs {
			note := ""
			if rep.Note != "" {
				note = "，管理员说明：" + rep.Note
			}
			fmt.Fprintf(&b, "%d. %s 开始%s；%s\n", i+1, rep.StartedAt.Local().Format(time.DateTime), note, orNone(rep.Result))
		}
	}
	for _, a := range r.Attempts {
		fmt.Fprintf(&b, "\n## 第 %d 次修复（%s）\n\n摘要：%s\n\n改动的文件：%s\n\n经验：%s\n\n%s",
			a.N, a.Snapshot, strings.TrimSpace(a.Report.Summary),
			orNone(strings.Join(a.Report.ChangedFiles, "、")), orNone(a.Report.Lesson), a.verificationText())
	}
	if len(r.StderrTail) > 0 {
		fmt.Fprintf(&b, "\n## stderr 最后 %d 行\n\n```\n%s\n```\n", len(r.StderrTail), strings.Join(r.StderrTail, "\n"))
	}
	return b.String()
}

func checkProblems(rep *check.Report) string {
	var b strings.Builder
	if !rep.Location.Passed {
		fmt.Fprintf(&b, "位置检查未通过：%s\n", rep.Location.Message)
	}
	if rep.Typecheck.Ran && !rep.Typecheck.Passed {
		b.WriteString("类型检查未通过：\n")
		errs := rep.Typecheck.Errors
		for _, e := range errs[:min(len(errs), 30)] {
			pos := ""
			if e.File != nil {
				pos = fmt.Sprintf("%s(%d,%d): ", *e.File, *e.Line, *e.Column)
			}
			fmt.Fprintf(&b, "  %s%s %s\n", pos, e.Code, e.Message)
		}
		if len(errs) > 30 {
			fmt.Fprintf(&b, "  ……共 %d 个错误\n", len(errs))
		} else if len(errs) == 0 {
			fmt.Fprintf(&b, "%s\n", rep.Typecheck.Output)
		}
	}
	if rep.Trial.Ran && !rep.Trial.Passed {
		exit := proc.ExitStatus{Code: rep.Trial.ExitCode, Signal: rep.Trial.Signal}
		timeout := ""
		if rep.Trial.TimedOut {
			timeout = "，没有在 start_timeout 内响应 get_state"
		}
		fmt.Fprintf(&b, "试运行未通过（%s%s）\n", exit, timeout)
		for _, x := range rep.Trial.ExtensionErrors {
			fmt.Fprintf(&b, "  extension_error：%s（%s）：%s\n", x.ExtensionPath, x.Event, x.Error)
		}
		if tail := strings.TrimRight(strings.Join(tailSlice(strings.Split(strings.TrimRight(rep.Trial.Stderr, "\n"), "\n"), 40), "\n"), "\n"); tail != "" {
			fmt.Fprintf(&b, "  stderr 最后的内容：\n%s\n", tail)
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func ListIncidents(p layout.Paths) ([]*IncidentRecord, error) {
	entries, err := os.ReadDir(p.IncidentsDir)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", p.IncidentsDir, err)
	}
	var ids []string
	for _, e := range entries {
		if e.IsDir() && ValidIncidentID(e.Name()) {
			ids = append(ids, e.Name())
		}
	}
	if len(ids) == 0 {
		return []*IncidentRecord{}, nil
	}
	sort.Sort(sort.Reverse(sort.StringSlice(ids)))
	out := make([]*IncidentRecord, 0, len(ids))
	for _, id := range ids {
		rec, err := LoadIncident(p, id)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}

func ListIncidentsText(p layout.Paths) (string, error) {
	recs, err := ListIncidents(p)
	if err != nil {
		return "", err
	}
	if len(recs) == 0 {
		return "还没有故障记录\n", nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "故障记录（共 %d 条，最新的在前）：\n", len(recs))
	for _, rec := range recs {
		fmt.Fprintf(&b, "  %s  %s  %s  %s  修复 %d 次  %s\n", rec.ID, rec.CreatedAt.Local().Format(time.DateTime), rec.Trigger, IncidentStatusText(rec.Status), len(rec.Attempts), resolutionText(rec.Resolution))
	}
	return b.String(), nil
}

func ShowIncidentText(p layout.Paths, id string) (string, error) {
	rec, err := LoadIncident(p, id)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(rec.ReportMarkdown())
	if len(rec.RPCEvents) > 0 {
		fmt.Fprintf(&b, "\n## rpc 事件最后 %d 条\n\n```\n%s\n```\n", len(rec.RPCEvents), strings.Join(rec.RPCEvents, "\n"))
	}
	fmt.Fprintf(&b, "\n文件：%s、%s、%s\nrecovery 日志：%s\n",
		incidentRecordPath(p, id), filepath.Join(p.IncidentDir(id), "report.md"), filepath.Join(p.IncidentDir(id), "attempts"), p.RecoveryLog(id))
	return b.String(), nil
}
