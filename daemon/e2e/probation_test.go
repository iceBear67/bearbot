package e2e

import (
	"strings"
	"syscall"
	"testing"
	"time"

	"bearbot/daemon/internal/testenv"
)

func (b *bed) probationUntil() time.Time {
	b.t.Helper()
	st := b.state()
	if st.ProbationUntil == nil || !st.LastGoodPending {
		b.t.Fatalf("state.json has no probation: probationUntil %v, lastGoodPending %v", st.ProbationUntil, st.LastGoodPending)
	}
	return *st.ProbationUntil
}

func (b *bed) requireProbation(end time.Time) {
	b.t.Helper()
	if got := b.probationUntil(); !got.Equal(end) {
		b.t.Fatalf("state.json probationUntil %s, want %s", got, end)
	}
	info, code := b.agentStatus()
	if code != 200 || info.ProbationUntil == nil {
		b.t.Fatalf("status: %d %+v", code, info)
	}
	got, err := time.Parse(time.RFC3339Nano, *info.ProbationUntil)
	if err != nil || !got.Equal(end.Truncate(time.Millisecond)) {
		b.t.Fatalf("status probationUntil %s (%v), want %s", *info.ProbationUntil, err, end)
	}
}

func (b *bed) requireNoProbation() {
	b.t.Helper()
	if st := b.state(); st.ProbationUntil != nil || st.LastGoodPending {
		b.t.Fatalf("state.json: probationUntil %v, lastGoodPending %v", st.ProbationUntil, st.LastGoodPending)
	}
	if info, code := b.agentStatus(); code != 200 || info.ProbationUntil != nil {
		b.t.Fatalf("status: %d %+v", code, info)
	}
}

func (b *bed) lastGoodIs(ref string) bool {
	b.t.Helper()
	info, code := b.agentStatus()
	return code == 200 && info.LastGood != nil && *info.LastGood == ref
}

func (b *bed) lastGoodMovesAt(ref string, end time.Time) {
	b.t.Helper()
	if time.Until(end) < time.Second {
		b.t.Fatalf("less than 1 s is left before %s; the steps before took too long", end)
	}
	if b.lastGoodIs(ref) {
		b.t.Fatalf("last-good is %s before %s", ref, end)
	}
	b.waitFor("last-good at "+ref, time.Until(end.Add(10*time.Second)), func() bool { return b.lastGoodIs(ref) })
	if time.Now().Before(end.Add(-50 * time.Millisecond)) {
		b.t.Fatalf("last-good moved to %s before %s", ref, end)
	}
	if b.gitRev("last-good") != b.gitRev(ref) {
		b.t.Fatalf("the last-good tag does not point at %s", ref)
	}
}

func TestProbationWindowAcrossAgentRestarts(t *testing.T) {
	t.Parallel()
	const probation = 60 * time.Second
	b := newBed(t, func(_ *testenv.Env, c *testenv.Config) { c.Probation = probation.String() })
	d := b.start()
	d.WaitOutputContains(t, 90*time.Second, "控制台已连接")
	b.waitState("running", 90*time.Second)

	b.ext("good.ts", goodExtension)
	applying := time.Now()
	b.apply("第一次应用", "apply/1")
	applied := b.waitRunningWith(0, "apply/1", 60*time.Second)
	end := b.probationUntil()
	if end.Before(applying.Add(probation)) || end.After(time.Now().Add(probation)) {
		t.Fatalf("probationUntil %s is not the ready time of the apply restart plus %s", end, probation)
	}
	b.requireProbation(end)

	if out, stderr, code := b.cli("restart"); code != 0 || !strings.Contains(out, "agent 已重启") {
		t.Fatalf("restart: %d %s %s", code, out, stderr)
	}
	restarted, _ := b.agentStatus()
	if *restarted.PID == *applied.PID {
		t.Fatal("restart kept the process")
	}
	b.requireProbation(end)

	b.console("/bb restart", "agent 已重启（PID", 60*time.Second)
	restarted, _ = b.agentStatus()
	b.requireProbation(end)
	if time.Until(end) < time.Second {
		t.Fatalf("less than 1 s is left before %s; the restarts took too long", end)
	}
	if err := syscall.Kill(*restarted.PID, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	id := b.waitMaintenance(90 * time.Second)
	if rec := b.incident(id); rec.Trigger != "观察期内退出" {
		t.Fatalf("incident = %+v", rec)
	}
	if st := b.state(); st.ProbationUntil != nil {
		t.Fatalf("probationUntil %s left after the incident", st.ProbationUntil)
	}
	if out, _, _ := b.cli("status"); strings.Contains(out, "观察期：到") {
		t.Fatalf("status in maintenance shows a probation:\n%s", out)
	}
	if b.lastGoodIs("apply/1") || (contains(b.gitTags(), "last-good") && b.gitRev("last-good") == b.gitRev("apply/1")) {
		t.Fatal("last-good moved to apply/1 although its probation ended with an incident")
	}
}

func TestProbationWindowAcrossDaemonRestart(t *testing.T) {
	t.Parallel()
	const probation = 30 * time.Second
	b := newBed(t, func(_ *testenv.Env, c *testenv.Config) { c.Probation = probation.String() })
	d := b.start()
	b.waitState("running", 90*time.Second)

	b.ext("good.ts", goodExtension)
	b.apply("第一次应用", "apply/1")
	applied := b.waitRunningWith(0, "apply/1", 60*time.Second)
	end := b.probationUntil()
	if time.Until(end) < time.Second {
		t.Fatalf("less than 1 s is left before %s; apply took too long", end)
	}
	if err := syscall.Kill(*applied.PID, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	id := b.waitMaintenance(90 * time.Second)

	if out, stderr, code := b.cli("resume"); code != 0 || !strings.Contains(out, "agent 已启动，进入观察期") {
		t.Fatalf("resume: %d %s %s", code, out, stderr)
	}
	b.waitState("running", 30*time.Second)
	end = b.probationUntil()
	d.Stop(t)
	if got := b.probationUntil(); !got.Equal(end) {
		t.Fatalf("probationUntil %s after the shutdown, want %s", got, end)
	}
	b.start()
	b.waitState("running", 90*time.Second)
	b.requireProbation(end)
	b.lastGoodMovesAt("resume/1", end)
	b.requireNoProbation()
	b.waitFor("incident closed", 10*time.Second, func() bool { return b.state().OpenIncident == nil })
	if rec := b.incident(id); rec.Status != "closed" {
		t.Fatalf("incident after the probation of resume/1: %+v", rec)
	}
}

func TestProbationExpiredWhileStopped(t *testing.T) {
	t.Parallel()
	const probation = 2 * time.Second
	b := newBed(t, func(_ *testenv.Env, c *testenv.Config) { c.Probation = probation.String() })
	d := b.start()
	b.waitState("running", 90*time.Second)
	b.waitFor("last-good at init", 10*time.Second, func() bool { return b.lastGoodIs("init") })

	b.ext("good.ts", goodExtension)
	b.apply("停机期间过期", "apply/1")
	b.waitRunningWith(0, "apply/1", 60*time.Second)
	end := b.probationUntil()
	d.Stop(t)
	if rem := time.Until(end.Add(100 * time.Millisecond)); rem > 0 {
		time.Sleep(rem)
	}
	b.start()
	b.waitState("running", 90*time.Second)
	b.requireNoProbation()
	if !b.lastGoodIs("init") {
		t.Fatal("last-good moved at the start after the probation ended")
	}
	info, _ := b.agentStatus()
	if err := syscall.Kill(*info.PID, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	info = b.waitRunningWith(*info.PID, "apply/1", 60*time.Second)
	ready := time.Now()
	if info.CrashesInWindow != 1 || info.Incident != nil {
		t.Fatalf("status after the SIGKILL: %+v", info)
	}
	if b.lastGoodIs("apply/1") {
		t.Fatal("last-good moved immediately after restart")
	}
	b.waitFor("last-good at apply/1", 10*time.Second, func() bool { return b.lastGoodIs("apply/1") })
	if time.Now().Before(ready.Add(probation - 300*time.Millisecond)) {
		t.Fatal("last-good moved before a continuous run of probation")
	}
}
