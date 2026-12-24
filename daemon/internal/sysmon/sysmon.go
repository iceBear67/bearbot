package sysmon

import (
	"bufio"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	DefaultInterval = 2 * time.Second
	MaxHistory      = 60
)

type MemoryStats struct {
	UsedBytes  uint64  `json:"usedBytes"`
	TotalBytes uint64  `json:"totalBytes"`
	Percent    float64 `json:"percent"`
	Source     string  `json:"source"`
}

type DiskStats struct {
	UsedBytes  uint64  `json:"usedBytes"`
	TotalBytes uint64  `json:"totalBytes"`
	Percent    float64 `json:"percent"`
}

type CPUStats struct {
	UsagePercent float64 `json:"usagePercent"`
	Load1        float64 `json:"load1"`
	Load5        float64 `json:"load5"`
	Load15       float64 `json:"load15"`
	Cores        int     `json:"cores"`
}

type ProcessRef struct {
	Name      string
	Status    string
	PID       *int
	StartedAt *time.Time
}

type ProcessStats struct {
	Name      string `json:"name"`
	Status    string `json:"status"`
	PID       *int   `json:"pid"`
	StartedAt string `json:"startedAt,omitempty"`
	UptimeSec int64  `json:"uptimeSec"`
	RSSBytes  uint64 `json:"rssBytes"`
}

type Sample struct {
	TS        int64          `json:"ts"`
	Memory    MemoryStats    `json:"memory"`
	Disk      DiskStats      `json:"disk"`
	CPU       CPUStats       `json:"cpu"`
	UptimeSec int64          `json:"uptimeSec"`
	Processes []ProcessStats `json:"processes"`
}

type Snapshot struct {
	Latest  *Sample  `json:"latest"`
	History []Sample `json:"history"`
}

type Options struct {
	Interval  time.Duration
	Processes func() []ProcessRef
	OnSample  func(Sample)
}

type Monitor struct {
	opts     Options
	pageSize uint64

	mu           sync.Mutex
	history      []Sample
	prevTotalCPU uint64
	prevIdleCPU  uint64
	hasPrevCPU   bool
	started      bool
	stopped      bool
	stopCh       chan struct{}
	doneCh       chan struct{}
}

func New(opts Options) *Monitor {
	if opts.Interval <= 0 {
		opts.Interval = DefaultInterval
	}
	return &Monitor{
		opts:     opts,
		pageSize: uint64(os.Getpagesize()),
		history:  make([]Sample, 0, MaxHistory),
		stopCh:   make(chan struct{}),
		doneCh:   make(chan struct{}),
	}
}

func (m *Monitor) Start() {
	m.mu.Lock()
	if m.started || m.stopped {
		m.mu.Unlock()
		return
	}
	m.started = true
	m.mu.Unlock()
	m.collectAndStore()
	go m.loop()
}

func (m *Monitor) Stop() {
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return
	}
	m.stopped = true
	started := m.started
	close(m.stopCh)
	m.mu.Unlock()
	if started {
		<-m.doneCh
	}
}

func (m *Monitor) loop() {
	defer close(m.doneCh)
	ticker := time.NewTicker(m.opts.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-ticker.C:
			m.collectAndStore()
		}
	}
}

func (m *Monitor) collectAndStore() {
	sample := m.Collect()
	m.mu.Lock()
	if len(m.history) >= MaxHistory {
		copy(m.history, m.history[1:])
		m.history[len(m.history)-1] = sample
	} else {
		m.history = append(m.history, sample)
	}
	m.mu.Unlock()
	if m.opts.OnSample != nil {
		m.opts.OnSample(sample)
	}
}

func (m *Monitor) Snapshot() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	hist := slices.Clone(m.history)
	if hist == nil {
		hist = []Sample{}
	}
	var latest *Sample
	if len(hist) > 0 {
		cp := hist[len(hist)-1]
		latest = &cp
	}
	return Snapshot{Latest: latest, History: hist}
}

func (m *Monitor) Collect() Sample {
	now := time.Now()
	sample := Sample{
		TS:        now.UnixMilli(),
		Memory:    readMemory(),
		Disk:      readDisk("/"),
		CPU:       m.readCPU(),
		UptimeSec: readUptime(),
		Processes: []ProcessStats{},
	}
	if m.opts.Processes != nil {
		refs := m.opts.Processes()
		procs := make([]ProcessStats, 0, len(refs))
		for _, ref := range refs {
			ps := ProcessStats{
				Name:   ref.Name,
				Status: ref.Status,
				PID:    ref.PID,
			}
			if ref.StartedAt != nil {
				ps.StartedAt = ref.StartedAt.UTC().Format(time.RFC3339)
				if d := now.Sub(*ref.StartedAt); d > 0 {
					ps.UptimeSec = int64(d.Seconds())
				}
			}
			if ref.PID != nil && *ref.PID > 0 {
				ps.RSSBytes = readProcessRSS(*ref.PID, m.pageSize)
			}
			procs = append(procs, ps)
		}
		sample.Processes = procs
	}
	return sample
}

func readMemory() MemoryStats {
	host := readProcMeminfo("/proc/meminfo")
	if cg, ok := readCgroupV2Memory("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.current", host.TotalBytes); ok {
		return cg
	}
	return host
}

func readCgroupV2Memory(maxPath, currentPath string, hostTotal uint64) (MemoryStats, bool) {
	maxData, err := os.ReadFile(maxPath)
	if err != nil {
		return MemoryStats{}, false
	}
	maxStr := strings.TrimSpace(string(maxData))
	if maxStr == "" || maxStr == "max" {
		return MemoryStats{}, false
	}
	limit, err := strconv.ParseUint(maxStr, 10, 64)
	if err != nil || limit == 0 || (hostTotal > 0 && limit >= hostTotal) {
		return MemoryStats{}, false
	}
	curData, err := os.ReadFile(currentPath)
	if err != nil {
		return MemoryStats{}, false
	}
	used, err := strconv.ParseUint(strings.TrimSpace(string(curData)), 10, 64)
	if err != nil {
		return MemoryStats{}, false
	}
	return MemoryStats{
		UsedBytes:  used,
		TotalBytes: limit,
		Percent:    calcPercent(used, limit),
		Source:     "cgroup",
	}, true
}

func readProcMeminfo(path string) MemoryStats {
	f, err := os.Open(path)
	if err != nil {
		return MemoryStats{Source: "host"}
	}
	defer f.Close()
	var totalKB, availKB, freeKB, buffersKB, cachedKB uint64
	var hasAvail bool
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		val, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			totalKB = val
		case "MemAvailable:":
			availKB = val
			hasAvail = true
		case "MemFree:":
			freeKB = val
		case "Buffers:":
			buffersKB = val
		case "Cached:":
			cachedKB = val
		}
	}
	if !hasAvail {
		availKB = freeKB + buffersKB + cachedKB
	}
	total := totalKB * 1024
	used := subFloor(total, availKB*1024)
	return MemoryStats{
		UsedBytes:  used,
		TotalBytes: total,
		Percent:    calcPercent(used, total),
		Source:     "host",
	}
}

func readDisk(path string) DiskStats {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return DiskStats{}
	}
	total := st.Blocks * uint64(st.Bsize)
	used := subFloor(total, st.Bavail*uint64(st.Bsize))
	return DiskStats{
		UsedBytes:  used,
		TotalBytes: total,
		Percent:    calcPercent(used, total),
	}
}

func (m *Monitor) readCPU() CPUStats {
	stats := CPUStats{Cores: runtime.NumCPU()}
	if fields := readFields("/proc/loadavg"); len(fields) >= 3 {
		stats.Load1, _ = strconv.ParseFloat(fields[0], 64)
		stats.Load5, _ = strconv.ParseFloat(fields[1], 64)
		stats.Load15, _ = strconv.ParseFloat(fields[2], 64)
	}
	if total, idle, ok := readProcStatCPU("/proc/stat"); ok {
		m.mu.Lock()
		if m.hasPrevCPU && total > m.prevTotalCPU {
			dt := total - m.prevTotalCPU
			di := subFloor(idle, m.prevIdleCPU)
			stats.UsagePercent = calcPercent(subFloor(dt, di), dt)
		}
		m.prevTotalCPU = total
		m.prevIdleCPU = idle
		m.hasPrevCPU = true
		m.mu.Unlock()
	}
	return stats
}

func readProcStatCPU(path string) (total, idle uint64, ok bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0, false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	if !sc.Scan() {
		return 0, 0, false
	}
	fields := strings.Fields(sc.Text())
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	for i, s := range fields[1:] {
		v, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			continue
		}
		total += v
		if i == 3 || i == 4 { // idle + iowait
			idle += v
		}
	}
	return total, idle, total > 0
}

func readUptime() int64 {
	fields := readFields("/proc/uptime")
	if len(fields) == 0 {
		return 0
	}
	sec, _ := strconv.ParseFloat(fields[0], 64)
	return int64(sec)
}

func readProcessRSS(pid int, pageSize uint64) uint64 {
	fields := readFields("/proc/" + strconv.Itoa(pid) + "/statm")
	if len(fields) < 2 {
		return 0
	}
	pages, _ := strconv.ParseUint(fields[1], 10, 64)
	return pages * pageSize
}

func readFields(path string) []string {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return strings.Fields(string(data))
}

func subFloor(a, b uint64) uint64 {
	if a > b {
		return a - b
	}
	return 0
}

func calcPercent(used, total uint64) float64 {
	if total == 0 {
		return 0
	}
	return round1(min(float64(used)/float64(total)*100, 100))
}

func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}
