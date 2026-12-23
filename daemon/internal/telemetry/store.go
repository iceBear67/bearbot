package telemetry

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"slices"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

const (
	retentionDays     = 90
	cleanupInterval   = 6 * time.Hour
	dailyWindowDays   = 14
	maxQueryDays      = 366
	latencySampleSize = 200
	recentTurnsLimit  = 20
)

var ErrInvalidDateRange = errors.New("日期区间无效")

type UsageEvent struct {
	ID               int64   `json:"id,omitempty"`
	TS               int64   `json:"ts"`
	DateLocal        string  `json:"dateLocal"`
	Provider         string  `json:"provider"`
	Model            string  `json:"model"`
	ThinkingLevel    string  `json:"thinkingLevel"`
	InputTokens      int64   `json:"inputTokens"`
	OutputTokens     int64   `json:"outputTokens"`
	CacheReadTokens  int64   `json:"cacheReadTokens"`
	CacheWriteTokens int64   `json:"cacheWriteTokens"`
	TotalTokens      int64   `json:"totalTokens"`
	CostUSD          float64 `json:"costUsd"`
	ThreadID         string  `json:"threadId"`
}

type TurnMetric struct {
	ID           int64  `json:"id,omitempty"`
	TS           int64  `json:"ts"`
	ThreadID     string `json:"threadId"`
	ChannelID    string `json:"channelId"`
	TotalMs      int64  `json:"totalMs"`
	ModelMs      int64  `json:"modelMs"`
	ToolMs       int64  `json:"toolMs"`
	QueueWaitMs  int64  `json:"queueWaitMs"`
	ClassifierMs int64  `json:"classifierMs"`
	SettleMs     int64  `json:"settleMs"`
	SendMs       int64  `json:"sendMs"`
	ToolCalls    int64  `json:"toolCalls"`
	Status       string `json:"status"`
}

type UsageTotals struct {
	InputTokens      int64   `json:"inputTokens"`
	OutputTokens     int64   `json:"outputTokens"`
	CacheReadTokens  int64   `json:"cacheReadTokens"`
	CacheWriteTokens int64   `json:"cacheWriteTokens"`
	TotalTokens      int64   `json:"totalTokens"`
	CostUSD          float64 `json:"costUsd"`
	Messages         int64   `json:"messages"`
}

type DailyUsage struct {
	Date string `json:"date"`
	UsageTotals
}

type PhaseLatency struct {
	Phase string `json:"phase"`
	Label string `json:"label"`
	P50Ms int64  `json:"p50Ms"`
	P90Ms int64  `json:"p90Ms"`
}

type LatencySummary struct {
	SampleCount int            `json:"sampleCount"`
	Phases      []PhaseLatency `json:"phases"`
}

type DateRange struct {
	Start string `json:"start"`
	End   string `json:"end"`
	Days  int    `json:"days"`
}

type Summary struct {
	Range       DateRange      `json:"range"`
	Selected    UsageTotals    `json:"selected"`
	Today       UsageTotals    `json:"today"`
	Total       UsageTotals    `json:"total"`
	Daily       []DailyUsage   `json:"daily"`
	Latencies   LatencySummary `json:"latencies"`
	RecentTurns []TurnMetric   `json:"recentTurns"`
}

type Store struct {
	mu       sync.Mutex
	db       *sql.DB
	path     string
	rootless bool
	closed   bool
	stopCh   chan struct{}
	doneCh   chan struct{}
}

func OpenStore(path string, rootless bool) (*Store, error) {
	if path == "" {
		return nil, errors.New("遥测数据库路径为空")
	}
	if err := ensurePrivateFile(path, rootless); err != nil {
		return nil, err
	}
	params := url.Values{}
	params.Add("_pragma", "journal_mode(WAL)")
	params.Add("_pragma", "synchronous(NORMAL)")
	params.Add("_pragma", "busy_timeout(5000)")
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开遥测数据库 %s 失败：%w", path, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("连接遥测数据库 %s 失败：%w", path, err)
	}
	if err := initSchema(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("初始化遥测数据库表结构失败：%w", err)
	}
	_ = hardenCompanions(path, rootless)

	s := &Store{
		db:       db,
		path:     path,
		rootless: rootless,
		stopCh:   make(chan struct{}),
		doneCh:   make(chan struct{}),
	}
	_ = s.Cleanup(time.Now())
	go s.cleanupLoop()
	return s, nil
}

func ensurePrivateFile(path string, rootless bool) error {
	info, err := os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s 不是普通文件", path)
		}
		if err := os.Chmod(path, 0o600); err != nil {
			return fmt.Errorf("修改 %s 权限失败：%w", path, err)
		}
		if !rootless && os.Geteuid() == 0 {
			if err := os.Chown(path, 0, 0); err != nil {
				return fmt.Errorf("修改 %s 属主失败：%w", path, err)
			}
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("检查 %s 失败：%w", path, err)
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if !rootless && os.Geteuid() == 0 {
		if err := f.Chown(0, 0); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

func hardenCompanions(path string, rootless bool) error {
	for _, p := range []string{path, path + "-wal", path + "-shm"} {
		info, err := os.Lstat(p)
		if err != nil {
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		_ = os.Chmod(p, 0o600)
		if !rootless && os.Geteuid() == 0 {
			_ = os.Chown(p, 0, 0)
		}
	}
	return nil
}

func initSchema(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS usage_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			ts INTEGER NOT NULL,
			date_local TEXT NOT NULL,
			provider TEXT NOT NULL,
			model TEXT NOT NULL,
			thinking_level TEXT NOT NULL,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			total_tokens INTEGER NOT NULL,
			cost_usd REAL NOT NULL,
			thread_id TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts)`,
		`CREATE INDEX IF NOT EXISTS idx_usage_events_date ON usage_events(date_local)`,
		`CREATE INDEX IF NOT EXISTS idx_usage_events_thread ON usage_events(thread_id, ts)`,
		`CREATE TABLE IF NOT EXISTS turn_metrics (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			ts INTEGER NOT NULL,
			thread_id TEXT NOT NULL,
			channel_id TEXT NOT NULL,
			total_ms INTEGER NOT NULL,
			model_ms INTEGER NOT NULL,
			tool_ms INTEGER NOT NULL,
			queue_wait_ms INTEGER NOT NULL,
			classifier_ms INTEGER NOT NULL,
			settle_ms INTEGER NOT NULL,
			send_ms INTEGER NOT NULL,
			tool_calls INTEGER NOT NULL,
			status TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_turn_metrics_ts ON turn_metrics(ts)`,
		`CREATE INDEX IF NOT EXISTS idx_turn_metrics_thread ON turn_metrics(thread_id, ts)`,
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range stmts {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) cleanupLoop() {
	defer close(s.doneCh)
	ticker := time.NewTicker(cleanupInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case now := <-ticker.C:
			_ = s.Cleanup(now)
		}
	}
}

func (s *Store) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.stopCh)
	s.mu.Unlock()
	<-s.doneCh
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.db.Close()
	_ = hardenCompanions(s.path, s.rootless)
	return err
}

func (s *Store) RecordUsage(ev UsageEvent) error {
	if ev.TS <= 0 {
		ev.TS = time.Now().UnixMilli()
	}
	if ev.DateLocal == "" {
		ev.DateLocal = time.UnixMilli(ev.TS).Local().Format("2006-01-02")
	}
	if ev.TotalTokens == 0 {
		ev.TotalTokens = ev.InputTokens + ev.OutputTokens + ev.CacheReadTokens + ev.CacheWriteTokens
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("遥测数据库已关闭")
	}
	_, err := s.db.Exec(
		`INSERT INTO usage_events (ts, date_local, provider, model, thinking_level, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, thread_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		ev.TS, ev.DateLocal, ev.Provider, ev.Model, ev.ThinkingLevel,
		ev.InputTokens, ev.OutputTokens, ev.CacheReadTokens, ev.CacheWriteTokens,
		ev.TotalTokens, ev.CostUSD, ev.ThreadID,
	)
	return err
}

func (s *Store) RecordTurn(m TurnMetric) error {
	if m.TS <= 0 {
		m.TS = time.Now().UnixMilli()
	}
	if m.Status == "" {
		m.Status = "completed"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("遥测数据库已关闭")
	}
	_, err := s.db.Exec(
		`INSERT INTO turn_metrics (ts, thread_id, channel_id, total_ms, model_ms, tool_ms, queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.TS, m.ThreadID, m.ChannelID, m.TotalMs, m.ModelMs, m.ToolMs,
		m.QueueWaitMs, m.ClassifierMs, m.SettleMs, m.SendMs, m.ToolCalls, m.Status,
	)
	return err
}

func (s *Store) Cleanup(now time.Time) error {
	cutoff := now.AddDate(0, 0, -retentionDays).UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	if _, err := s.db.Exec(`DELETE FROM usage_events WHERE ts < ?`, cutoff); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM turn_metrics WHERE ts < ?`, cutoff); err != nil {
		return err
	}
	return nil
}

func parseLocalDate(raw string, loc *time.Location) (time.Time, error) {
	t, err := time.ParseInLocation("2006-01-02", raw, loc)
	if err != nil || t.Format("2006-01-02") != raw {
		return time.Time{}, fmt.Errorf("%w：日期 %q 格式必须为 YYYY-MM-DD", ErrInvalidDateRange, raw)
	}
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, loc), nil
}

func calendarDaysInclusive(start, end time.Time) int {
	s := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, time.UTC)
	e := time.Date(end.Year(), end.Month(), end.Day(), 0, 0, 0, 0, time.UTC)
	return int(e.Sub(s)/(24*time.Hour)) + 1
}

func resolveDateRange(now time.Time, startStr, endStr string) (startTime, endTime time.Time, dr DateRange, explicit bool, err error) {
	localNow := now.Local()
	loc := localNow.Location()
	today := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
	if startStr == "" && endStr == "" {
		todayStr := today.Format("2006-01-02")
		return today, today, DateRange{Start: todayStr, End: todayStr, Days: 1}, false, nil
	}
	explicit = true
	if startStr == "" {
		startStr = endStr
	}
	if endStr == "" {
		endStr = startStr
	}
	startTime, err = parseLocalDate(startStr, loc)
	if err != nil {
		return time.Time{}, time.Time{}, DateRange{}, true, err
	}
	endTime, err = parseLocalDate(endStr, loc)
	if err != nil {
		return time.Time{}, time.Time{}, DateRange{}, true, err
	}
	if startTime.After(endTime) {
		return time.Time{}, time.Time{}, DateRange{}, true, fmt.Errorf("%w：开始日期 %s 不能晚于结束日期 %s", ErrInvalidDateRange, startStr, endStr)
	}
	days := calendarDaysInclusive(startTime, endTime)
	if days > maxQueryDays {
		return time.Time{}, time.Time{}, DateRange{}, true, fmt.Errorf("%w：查询区间不能超过 %d 天", ErrInvalidDateRange, maxQueryDays)
	}
	return startTime, endTime, DateRange{Start: startStr, End: endStr, Days: days}, true, nil
}

func (s *Store) Summary(now time.Time) (*Summary, error) {
	return s.SummaryRange(now, "", "")
}

func (s *Store) SummaryRange(now time.Time, startStr, endStr string) (*Summary, error) {
	startTime, endTime, dr, explicit, err := resolveDateRange(now, startStr, endStr)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("遥测数据库已关闭")
	}
	todayStr := now.Local().Format("2006-01-02")

	var out Summary
	out.Range = dr
	if err := s.db.QueryRow(
		`SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
		        COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
		        COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0), COUNT(*)
		 FROM usage_events`,
	).Scan(
		&out.Total.InputTokens, &out.Total.OutputTokens,
		&out.Total.CacheReadTokens, &out.Total.CacheWriteTokens,
		&out.Total.TotalTokens, &out.Total.CostUSD, &out.Total.Messages,
	); err != nil {
		return nil, err
	}

	if err := s.db.QueryRow(
		`SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
		        COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
		        COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0), COUNT(*)
		 FROM usage_events WHERE date_local = ?`, todayStr,
	).Scan(
		&out.Today.InputTokens, &out.Today.OutputTokens,
		&out.Today.CacheReadTokens, &out.Today.CacheWriteTokens,
		&out.Today.TotalTokens, &out.Today.CostUSD, &out.Today.Messages,
	); err != nil {
		return nil, err
	}

	if dr.Start == todayStr && dr.End == todayStr {
		out.Selected = out.Today
	} else {
		if err := s.db.QueryRow(
			`SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
			        COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
			        COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0), COUNT(*)
			 FROM usage_events WHERE date_local >= ? AND date_local <= ?`, dr.Start, dr.End,
		).Scan(
			&out.Selected.InputTokens, &out.Selected.OutputTokens,
			&out.Selected.CacheReadTokens, &out.Selected.CacheWriteTokens,
			&out.Selected.TotalTokens, &out.Selected.CostUSD, &out.Selected.Messages,
		); err != nil {
			return nil, err
		}
	}

	windowStart := startTime
	windowDays := dr.Days
	if dr.Days == 1 {
		windowStart = endTime.AddDate(0, 0, -(dailyWindowDays - 1))
		windowDays = dailyWindowDays
	}
	windowStartStr := windowStart.Format("2006-01-02")
	windowEndStr := endTime.Format("2006-01-02")

	byDate := make(map[string]UsageTotals, windowDays)
	rows, err := s.db.Query(
		`SELECT date_local,
		        COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
		        COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
		        COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0), COUNT(*)
		 FROM usage_events
		 WHERE date_local >= ? AND date_local <= ?
		 GROUP BY date_local
		 ORDER BY date_local ASC`, windowStartStr, windowEndStr,
	)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var d string
		var t UsageTotals
		if err := rows.Scan(&d, &t.InputTokens, &t.OutputTokens, &t.CacheReadTokens, &t.CacheWriteTokens, &t.TotalTokens, &t.CostUSD, &t.Messages); err != nil {
			rows.Close()
			return nil, err
		}
		byDate[d] = t
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	out.Daily = make([]DailyUsage, 0, windowDays)
	for i := 0; i < windowDays; i++ {
		d := windowStart.AddDate(0, 0, i).Format("2006-01-02")
		out.Daily = append(out.Daily, DailyUsage{Date: d, UsageTotals: byDate[d]})
	}

	var startMs, endMs *int64
	if explicit {
		sMs := startTime.UnixMilli()
		eMs := endTime.AddDate(0, 0, 1).UnixMilli()
		startMs = &sMs
		endMs = &eMs
	}
	lat, recentTurns, err := s.queryLatenciesLocked(startMs, endMs)
	if err != nil {
		return nil, err
	}
	out.Latencies = lat
	out.RecentTurns = recentTurns
	return &out, nil
}

func (s *Store) queryLatenciesLocked(startMs, endMs *int64) (LatencySummary, []TurnMetric, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if startMs != nil && endMs != nil {
		rows, err = s.db.Query(
			`SELECT id, ts, thread_id, channel_id, total_ms, model_ms, tool_ms, queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status
			 FROM turn_metrics
			 WHERE ts >= ? AND ts < ?
			 ORDER BY ts DESC, id DESC
			 LIMIT ?`, *startMs, *endMs, latencySampleSize,
		)
	} else {
		rows, err = s.db.Query(
			`SELECT id, ts, thread_id, channel_id, total_ms, model_ms, tool_ms, queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status
			 FROM turn_metrics
			 ORDER BY ts DESC, id DESC
			 LIMIT ?`, latencySampleSize,
		)
	}
	if err != nil {
		return LatencySummary{}, nil, err
	}
	defer rows.Close()
	var total, model, tool, queueWait, classifier, settle, send []int64
	recent := make([]TurnMetric, 0, recentTurnsLimit)
	for rows.Next() {
		var m TurnMetric
		if err := rows.Scan(
			&m.ID, &m.TS, &m.ThreadID, &m.ChannelID,
			&m.TotalMs, &m.ModelMs, &m.ToolMs, &m.QueueWaitMs, &m.ClassifierMs, &m.SettleMs, &m.SendMs,
			&m.ToolCalls, &m.Status,
		); err != nil {
			return LatencySummary{}, nil, err
		}
		total = append(total, m.TotalMs)
		model = append(model, m.ModelMs)
		tool = append(tool, m.ToolMs)
		queueWait = append(queueWait, m.QueueWaitMs)
		classifier = append(classifier, m.ClassifierMs)
		settle = append(settle, m.SettleMs)
		send = append(send, m.SendMs)
		if len(recent) < recentTurnsLimit {
			recent = append(recent, m)
		}
	}
	if err := rows.Err(); err != nil {
		return LatencySummary{}, nil, err
	}
	slices.Reverse(recent)
	return LatencySummary{
		SampleCount: len(total),
		Phases: []PhaseLatency{
			{Phase: "total", Label: "总耗时", P50Ms: percentile(total, 50), P90Ms: percentile(total, 90)},
			{Phase: "model", Label: "模型生成", P50Ms: percentile(model, 50), P90Ms: percentile(model, 90)},
			{Phase: "tool", Label: "工具调用", P50Ms: percentile(tool, 50), P90Ms: percentile(tool, 90)},
			{Phase: "queueWait", Label: "排队等待", P50Ms: percentile(queueWait, 50), P90Ms: percentile(queueWait, 90)},
			{Phase: "classifier", Label: "准入判断", P50Ms: percentile(classifier, 50), P90Ms: percentile(classifier, 90)},
			{Phase: "settle", Label: "收尾处理", P50Ms: percentile(settle, 50), P90Ms: percentile(settle, 90)},
			{Phase: "send", Label: "发送消息", P50Ms: percentile(send, 50), P90Ms: percentile(send, 90)},
		},
	}, recent, nil
}

func percentile(vals []int64, p int) int64 {
	if len(vals) == 0 {
		return 0
	}
	cp := slices.Clone(vals)
	slices.Sort(cp)
	rank := int(math.Ceil(float64(p)/100.0*float64(len(cp)))) - 1
	if rank < 0 {
		rank = 0
	}
	if rank >= len(cp) {
		rank = len(cp) - 1
	}
	return cp[rank]
}

type ThreadMetric struct {
	TS          int64   `json:"ts"`
	TotalMs     int64   `json:"totalMs"`
	ModelMs     int64   `json:"modelMs"`
	ToolMs      int64   `json:"toolMs"`
	ToolCalls   int64   `json:"toolCalls"`
	Status      string  `json:"status"`
	TotalTokens int64   `json:"totalTokens"`
	CostUSD     float64 `json:"costUsd"`
}

func (s *Store) ThreadMetrics(threadID string, limit int) ([]TurnMetric, []UsageEvent, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, errors.New("遥测数据库已关闭")
	}
	tRows, err := s.db.Query(
		`SELECT id, ts, thread_id, channel_id, total_ms, model_ms, tool_ms, queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status
		 FROM turn_metrics WHERE thread_id = ? ORDER BY ts DESC LIMIT ?`, threadID, limit,
	)
	if err != nil {
		return nil, nil, err
	}
	turns := []TurnMetric{}
	for tRows.Next() {
		var m TurnMetric
		if err := tRows.Scan(&m.ID, &m.TS, &m.ThreadID, &m.ChannelID, &m.TotalMs, &m.ModelMs, &m.ToolMs, &m.QueueWaitMs, &m.ClassifierMs, &m.SettleMs, &m.SendMs, &m.ToolCalls, &m.Status); err != nil {
			tRows.Close()
			return nil, nil, err
		}
		turns = append(turns, m)
	}
	tRows.Close()
	if err := tRows.Err(); err != nil {
		return nil, nil, err
	}

	uRows, err := s.db.Query(
		`SELECT id, ts, date_local, provider, model, thinking_level, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, thread_id
		 FROM usage_events WHERE thread_id = ? ORDER BY ts DESC LIMIT ?`, threadID, limit,
	)
	if err != nil {
		return nil, nil, err
	}
	usages := []UsageEvent{}
	for uRows.Next() {
		var u UsageEvent
		if err := uRows.Scan(&u.ID, &u.TS, &u.DateLocal, &u.Provider, &u.Model, &u.ThinkingLevel, &u.InputTokens, &u.OutputTokens, &u.CacheReadTokens, &u.CacheWriteTokens, &u.TotalTokens, &u.CostUSD, &u.ThreadID); err != nil {
			uRows.Close()
			return nil, nil, err
		}
		usages = append(usages, u)
	}
	uRows.Close()
	if err := uRows.Err(); err != nil {
		return nil, nil, err
	}
	return turns, usages, nil
}
