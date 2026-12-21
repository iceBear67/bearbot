package rollback

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"bearbot/daemon/internal/incident"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/wire"
)

type Request struct {
	Snapshot  string
	Requester *string
	Thread    *string
}

type Result struct {
	Text        string
	Started     bool
	Failure     *incident.Failure
	Maintenance bool
}

func Target(ctx context.Context, repo *snapshot.Repo, requested string) (string, error) {
	target := requested
	if target == "" {
		var err error
		if target, err = repo.DefaultRollbackTarget(ctx); err != nil {
			return "", err
		}
	}
	_, err := repo.Resolve(ctx, target)
	return target, err
}

func Merge(old *state.Rollback, n int, target, saved string, reverted []state.Reverted, requester, thread *string) *state.Rollback {
	rec := &state.Rollback{ID: n, Target: target, Saved: saved, Thread: thread, Reverted: []state.Reverted{}}
	if old != nil {
		rec.Reverted = append(rec.Reverted, old.Reverted...)
		rec.Requesters = append(rec.Requesters, old.Requesters...)
	}
	for _, r := range reverted {
		if !slices.ContainsFunc(rec.Reverted, func(o state.Reverted) bool { return o.Ref == r.Ref }) {
			rec.Reverted = append(rec.Reverted, r)
		}
	}
	if requester != nil && !slices.Contains(rec.Requesters, *requester) {
		rec.Requesters = append(rec.Requesters, *requester)
	}
	return rec
}

func Run(ctx context.Context, m *incident.Manager, req Request, target string, fromMaintenance bool) (Result, error) {
	h := m.Host()
	h.SetWire(wire.RollingBack, "回滚到 "+target)
	h.Logger.Info("rollback started", "target", target, "requester", req.Requester)

	actor, source := "管理员通过命令行", "命令行"
	msg := snapshot.Message{}
	if req.Requester != nil {
		actor, source, msg.Requester = "管理员 "+*req.Requester+" ", "管理员 "+*req.Requester, *req.Requester
	}
	if req.Thread != nil {
		msg.Thread = *req.Thread
	}
	fail := func(step string, err error) (Result, error) {
		reason := fmt.Sprintf("回滚到 %s 时%s失败：%v", target, step, err)
		h.Logger.Error("rollback failed", "step", step, "err", err)
		if err := m.EnterMaintenance(ctx, reason, nil); err != nil {
			return Result{}, err
		}
		return Result{Text: reason + "\nbot 已进入维护状态。", Maintenance: true}, nil
	}

	if err := h.StopAgent(ctx); err != nil {
		return fail("停止 agent 进程", err)
	}
	if err := h.Update(func(s *state.State) { s.PendingApply, s.Deliver.Applied, s.ProbationUntil = nil, nil, nil }); err != nil {
		return Result{}, err
	}
	fileCtx := context.WithoutCancel(ctx)
	reverted, err := h.Repo.AppliesAfter(fileCtx, target)
	if err != nil {
		return fail("查找被撤销的应用", err)
	}
	n, err := h.Repo.NextRollback(fileCtx)
	if err != nil {
		return fail("分配回滚序号", err)
	}
	before, after := snapshot.RollbackBeforeTag(n), snapshot.RollbackAfterTag(n)
	msg.Summary = fmt.Sprintf("回滚到 %s 之前的状态（%s）", target, source)
	if _, err := h.Repo.Commit(fileCtx, before, msg); err != nil {
		return fail("提交快照 "+before, err)
	}
	restored, err := h.Repo.Restore(fileCtx, target, nil)
	if err != nil {
		return fail("恢复文件", err)
	}
	msg.Summary = fmt.Sprintf("回滚到 %s（%s）", target, source)
	afterCommit, err := h.Repo.Commit(fileCtx, after, msg)
	if err != nil {
		return fail("提交快照 "+after, err)
	}
	docs, err := h.Repo.DiffStatPaths(fileCtx, target, after, snapshot.DocumentPaths)
	if err != nil {
		return fail("比较 AGENTS.md 与 CLASSIFIER.md", err)
	}
	var recordID int
	if err := h.Update(func(s *state.State) {
		s.RunningSnapshot, s.LastGoodPending, s.ProbationUntil = afterCommit, true, nil
		s.Rollback = Merge(s.Rollback, n, target, before, reverted, req.Requester, req.Thread)
		recordID = s.Rollback.ID
	}); err != nil {
		return Result{}, err
	}
	h.Logger.Info("rollback files restored", "target", target, "before", before, "after", after, "record", recordID)

	revText := "无"
	if len(reverted) > 0 {
		parts := make([]string, len(reverted))
		for i, r := range reverted {
			parts[i] = r.Ref + "：" + r.Summary
		}
		revText = strings.Join(parts, "；")
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s把 bot 回滚到了快照 %s（%s）。\n回滚之前的状态保存在 %s，回滚之后的状态为 %s。\n被撤销的应用：%s\n%s",
		actor, target, restored.Commit[:min(7, len(restored.Commit))], before, after, revText, restored.Text)
	if docs == "" {
		b.WriteString("AGENTS.md 与 CLASSIFIER.md 保持回滚之前的内容，与目标快照相同。\n")
	} else {
		fmt.Fprintf(&b, "AGENTS.md 与 CLASSIFIER.md 保持回滚之前的内容，它们与目标快照之间的差别：\n%s\n", docs)
	}

	var exitHow *string
	if fromMaintenance {
		how := fmt.Sprintf("回滚到 %s（%s）", target, source)
		exitHow = &how
	}
	if err := m.ResolveAndExitMaintenance(ctx, incident.ResolvedByRollback, fmt.Sprintf("回滚到 %s（%s）", target, after), exitHow); err != nil {
		return Result{}, err
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	var res Result
	startErr := h.StartAgent(ctx, true)
	switch {
	case startErr == nil:
		res.Started = true
		fmt.Fprintf(&b, "agent 已重新启动，进入观察期（%s）。", h.Config.Agent.Probation)
	case errors.As(startErr, &res.Failure):
		fmt.Fprintf(&b, "agent 启动失败：%s\n将建立故障，由 recovery 修复。", res.Failure.Brief())
	default:
		return Result{}, startErr
	}
	res.Text = b.String()
	h.Notify(res.Text)
	return res, nil
}
