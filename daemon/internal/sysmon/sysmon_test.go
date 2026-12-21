package sysmon

import (
	"os"
	"testing"
	"time"
)

func TestMonitorCollectAndHistory(t *testing.T) {
	pid := os.Getpid()
	started := time.Now().Add(-5 * time.Second)
	var samples []Sample
	mon := New(Options{
		Interval: 50 * time.Millisecond,
		Processes: func() []ProcessRef {
			return []ProcessRef{
				{Name: "bearbotd", Status: "running", PID: &pid, StartedAt: &started},
				{Name: "bearbot-vault", Status: "disabled", PID: nil, StartedAt: nil},
			}
		},
		OnSample: func(s Sample) { samples = append(samples, s) },
	})
	s := mon.Collect()
	if s.Memory.TotalBytes == 0 || s.Disk.TotalBytes == 0 || s.CPU.Cores <= 0 || s.UptimeSec <= 0 {
		t.Fatalf("sample missing system stats: %+v", s)
	}
	if len(s.Processes) != 2 || s.Processes[0].RSSBytes == 0 || s.Processes[0].UptimeSec < 4 {
		t.Fatalf("processes = %+v", s.Processes)
	}
	mon.Start()
	time.Sleep(120 * time.Millisecond)
	mon.Stop()
	snap := mon.Snapshot()
	if snap.Latest == nil || len(snap.History) < 2 {
		t.Fatalf("snapshot = %+v", snap)
	}
}
