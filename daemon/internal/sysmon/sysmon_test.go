package sysmon

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMonitorCollectAndHistory(t *testing.T) {
	pid := os.Getpid()
	started := time.Now().Add(-5 * time.Second)
	sampleCh := make(chan Sample, 16)
	mon := New(Options{
		Interval: 20 * time.Millisecond,
		Processes: func() []ProcessRef {
			return []ProcessRef{
				{Name: "bearbotd", Status: "running", PID: &pid, StartedAt: &started},
				{Name: "bearbot-vault", Status: "disabled", PID: nil, StartedAt: nil},
			}
		},
		OnSample: func(s Sample) {
			select {
			case sampleCh <- s:
			default:
			}
		},
	})
	s := mon.Collect()
	if s.Memory.TotalBytes == 0 || s.Disk.TotalBytes == 0 || s.CPU.Cores <= 0 || s.UptimeSec <= 0 {
		t.Fatalf("sample missing system stats: %+v", s)
	}
	if len(s.Processes) != 2 || s.Processes[0].RSSBytes == 0 || s.Processes[0].UptimeSec < 4 {
		t.Fatalf("processes = %+v", s.Processes)
	}

	mon.Start()
	var received []Sample
	deadline := time.After(5 * time.Second)
	for len(received) < 2 {
		select {
		case got := <-sampleCh:
			received = append(received, got)
		case <-deadline:
			mon.Stop()
			t.Fatalf("received only %d samples before timeout", len(received))
		}
	}
	mon.Stop()

	if len(received) < 2 || received[0].TS <= 0 || received[1].TS < received[0].TS {
		t.Fatalf("received samples = %+v", received)
	}
	snap := mon.Snapshot()
	if snap.Latest == nil || len(snap.History) < 2 {
		t.Fatalf("snapshot = %+v", snap)
	}
}

func TestMonitorStopWithoutStartAndIdempotency(t *testing.T) {
	mon := New(Options{Interval: time.Second})
	done := make(chan struct{})
	go func() {
		mon.Stop()
		mon.Stop()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop without Start deadlocked")
	}

	// Start after Stop must be a no-op and not panic or leak.
	called := make(chan struct{}, 1)
	mon2 := New(Options{
		Interval: 10 * time.Millisecond,
		OnSample: func(Sample) {
			select {
			case called <- struct{}{}:
			default:
			}
		},
	})
	mon2.Stop()
	mon2.Start()
	select {
	case <-called:
		t.Fatal("Start after Stop collected a sample")
	default:
	}
	if snap := mon2.Snapshot(); snap.Latest != nil || len(snap.History) != 0 {
		t.Fatalf("snapshot after stopped start = %+v", snap)
	}
}

func TestMaxHistoryRingEviction(t *testing.T) {
	seq := 0
	mon := New(Options{
		Interval: time.Second,
		Processes: func() []ProcessRef {
			seq++
			return []ProcessRef{{Name: fmt.Sprintf("seq-%d", seq), Status: "running"}}
		},
	})
	const extra = 5
	for range MaxHistory + extra {
		mon.collectAndStore()
	}
	snap := mon.Snapshot()
	if len(snap.History) != MaxHistory {
		t.Fatalf("history len = %d, want %d", len(snap.History), MaxHistory)
	}
	wantFirst := fmt.Sprintf("seq-%d", extra+1)
	wantLast := fmt.Sprintf("seq-%d", MaxHistory+extra)
	if len(snap.History[0].Processes) != 1 || snap.History[0].Processes[0].Name != wantFirst {
		t.Fatalf("oldest retained sample = %+v, want %s", snap.History[0].Processes, wantFirst)
	}
	if len(snap.History[MaxHistory-1].Processes) != 1 || snap.History[MaxHistory-1].Processes[0].Name != wantLast {
		t.Fatalf("newest retained sample = %+v, want %s", snap.History[MaxHistory-1].Processes, wantLast)
	}
	if snap.Latest == nil || len(snap.Latest.Processes) != 1 || snap.Latest.Processes[0].Name != wantLast {
		t.Fatalf("latest = %+v, want %s", snap.Latest, wantLast)
	}
}

func TestReadCgroupV2Memory(t *testing.T) {
	dir := t.TempDir()
	maxPath := filepath.Join(dir, "memory.max")
	curPath := filepath.Join(dir, "memory.current")

	// Valid cgroup limit lower than hostTotal.
	if err := os.WriteFile(maxPath, []byte("1000000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(curPath, []byte("250000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, ok := readCgroupV2Memory(maxPath, curPath, 8000000)
	if !ok || st.Source != "cgroup" || st.TotalBytes != 1000000 || st.UsedBytes != 250000 || st.Percent != 25 {
		t.Fatalf("valid cgroup = %+v, ok=%v", st, ok)
	}

	// "max" means unlimited -> fallback.
	if err := os.WriteFile(maxPath, []byte("max\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readCgroupV2Memory(maxPath, curPath, 8000000); ok {
		t.Fatal("expected false for memory.max = max")
	}

	// Limit >= hostTotal -> fallback.
	if err := os.WriteFile(maxPath, []byte("8000000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readCgroupV2Memory(maxPath, curPath, 8000000); ok {
		t.Fatal("expected false for limit >= hostTotal")
	}

	// Limit == 0 -> fallback.
	if err := os.WriteFile(maxPath, []byte("0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readCgroupV2Memory(maxPath, curPath, 8000000); ok {
		t.Fatal("expected false for limit == 0")
	}

	// Invalid current value or missing file -> fallback.
	if err := os.WriteFile(maxPath, []byte("1000000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(curPath, []byte("not-a-number\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readCgroupV2Memory(maxPath, curPath, 8000000); ok {
		t.Fatal("expected false for invalid memory.current")
	}
	if _, ok := readCgroupV2Memory(filepath.Join(dir, "missing"), curPath, 8000000); ok {
		t.Fatal("expected false for missing memory.max")
	}
}

func TestReadProcMeminfoFallback(t *testing.T) {
	dir := t.TempDir()

	// With MemAvailable present.
	withAvail := filepath.Join(dir, "meminfo_avail")
	content := "MemTotal:       1000 kB\nMemFree:        100 kB\nMemAvailable:   400 kB\nBuffers:        50 kB\nCached:         50 kB\n"
	if err := os.WriteFile(withAvail, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	st := readProcMeminfo(withAvail)
	if st.Source != "host" || st.TotalBytes != 1000*1024 || st.UsedBytes != 600*1024 || st.Percent != 60 {
		t.Fatalf("with MemAvailable = %+v", st)
	}

	// Without MemAvailable -> falls back to MemFree + Buffers + Cached.
	withoutAvail := filepath.Join(dir, "meminfo_no_avail")
	contentNoAvail := "MemTotal:       1000 kB\nMemFree:        100 kB\nBuffers:        150 kB\nCached:         250 kB\n"
	if err := os.WriteFile(withoutAvail, []byte(contentNoAvail), 0o644); err != nil {
		t.Fatal(err)
	}
	st2 := readProcMeminfo(withoutAvail)
	if st2.Source != "host" || st2.TotalBytes != 1000*1024 || st2.UsedBytes != 500*1024 || st2.Percent != 50 {
		t.Fatalf("without MemAvailable = %+v", st2)
	}

	// Missing file returns zero host stats.
	stMissing := readProcMeminfo(filepath.Join(dir, "missing"))
	if stMissing.Source != "host" || stMissing.TotalBytes != 0 || stMissing.UsedBytes != 0 {
		t.Fatalf("missing meminfo = %+v", stMissing)
	}
}

func TestReadProcStatCPUAndDelta(t *testing.T) {
	dir := t.TempDir()
	statPath := filepath.Join(dir, "stat")
	// user=100 nice=20 system=30 idle=400 iowait=50 irq=0 softirq=0
	if err := os.WriteFile(statPath, []byte("cpu  100 20 30 400 50 0 0\ncpu0 50 10 15 200 25 0 0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	total1, idle1, ok := readProcStatCPU(statPath)
	if !ok || total1 != 600 || idle1 != 450 {
		t.Fatalf("stat1 = (%d, %d, %v), want (600, 450, true)", total1, idle1, ok)
	}

	// Malformed or missing /proc/stat file.
	badPath := filepath.Join(dir, "bad_stat")
	if err := os.WriteFile(badPath, []byte("notcpu 1 2 3 4\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := readProcStatCPU(badPath); ok {
		t.Fatal("expected false for malformed stat")
	}
	if _, _, ok := readProcStatCPU(filepath.Join(dir, "missing")); ok {
		t.Fatal("expected false for missing stat")
	}

	// Exercise real Monitor.readCPU() baseline initialization and subsequent delta calculation.
	mon := New(Options{Interval: time.Second})
	first := mon.readCPU()
	if first.Cores <= 0 || first.UsagePercent != 0 {
		t.Fatalf("first readCPU = %+v, want Cores > 0 and initial UsagePercent == 0", first)
	}
	prevTotal := mon.prevTotalCPU
	if !mon.hasPrevCPU || prevTotal == 0 {
		t.Fatalf("expected hasPrevCPU=true and prevTotalCPU>0 after first readCPU, got (%v, %d)", mon.hasPrevCPU, prevTotal)
	}

	deadline := time.Now().Add(500 * time.Millisecond)
	var second CPUStats
	for {
		second = mon.readCPU()
		if mon.prevTotalCPU > prevTotal || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if second.Cores != first.Cores || second.UsagePercent < 0 || second.UsagePercent > 100 {
		t.Fatalf("second readCPU = %+v", second)
	}
	if second.Load1 < 0 || second.Load5 < 0 || second.Load15 < 0 {
		t.Fatalf("negative load averages: %+v", second)
	}
}
