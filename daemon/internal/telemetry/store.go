package telemetry

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
	"slices"
	"sync"
	"time"

	"bearbot/daemon/internal/sqliteutil"
)

const (
	retentionDays     = 90
	cleanupInterval   = 6 * time.Hour
	dailyWindowDays   = 14
	maxQueryDays      = 366
	latencySampleSize = 200
	recentTurnsLimit  = 20

	usageSumCols = `COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
		COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
		COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0), COUNT(*)`
	turnMetricCols = `id, ts, thread_id, channel_id, total_ms, model_ms, tool_ms,
		queue_wait_ms, classifier_ms, settle_ms, send_ms, tool_calls, status`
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
	db, err := sqliteutil.Open(path, sqliteutil.Options{
		Rootless:    rootless,
		Synchronous: "NORMAL",
		Label:       "遥测数据库",
	}, initSchema)
	if err != nil {
		return nil, err
	}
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
	return sqliteutil.WithTx(db, func(tx *sql.Tx) error {
		for _, stmt := range stmts {
			if _, err := tx.Exec(stmt); err != nil {
				return err
			}
		}
		return nil
	})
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
	_ = sqliteutil.HardenCompanions(s.path, s.rootless)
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
	for _, table := range []string{"usage_events", "turn_metrics"} {
		if _, err := s.db.Exec(`DELETE FROM `+table+` WHERE ts < ?`, cutoff); err != nil {
			return err
		}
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

func (s *Store) queryUsageTotalsLocked(where string, args ...any) (UsageTotals, error) {
	q := `SELECT ` + usageSumCols + ` FROM usage_events`
	if where != "" {
		q += ` WHERE ` + where
	}
	var t UsageTotals
	err := s.db.QueryRow(q, args...).Scan(
		&t.InputTokens, &t.OutputTokens,
		&t.CacheReadTokens, &t.CacheWriteTokens,
		&t.TotalTokens, &t.CostUSD, &t.Messages,
	)
	return t, err
}

func (s *Store) queryTurnMetricsLocked(where, orderBy string, args ...any) ([]TurnMetric, error) {
	q := `SELECT ` + turnMetricCols + ` FROM turn_metrics`
	if where != "" {
		q += ` WHERE ` + where
	}
	q += ` ORDER BY ` + orderBy + ` LIMIT ?`
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TurnMetric{}
	for rows.Next() {
		var m TurnMetric
		if err := rows.Scan(
			&m.ID, &m.TS, &m.ThreadID, &m.ChannelID,
			&m.TotalMs, &m.ModelMs, &m.ToolMs, &m.QueueWaitMs, &m.ClassifierMs, &m.SettleMs, &m.SendMs,
			&m.ToolCalls, &m.Status,
		); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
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

	out := Summary{Range: dr}
	if out.Total, err = s.queryUsageTotalsLocked(""); err != nil {
		return nil, err
	}
	if out.Today, err = s.queryUsageTotalsLocked("date_local = ?", todayStr); err != nil {
		return nil, err
	}
	if dr.Start == todayStr && dr.End == todayStr {
		out.Selected = out.Today
	} else if out.Selected, err = s.queryUsageTotalsLocked("date_local >= ? AND date_local <= ?", dr.Start, dr.End); err != nil {
		return nil, err
	}

	windowStart, windowDays := startTime, dr.Days
	if dr.Days == 1 {
		windowStart = endTime.AddDate(0, 0, -(dailyWindowDays - 1))
		windowDays = dailyWindowDays
	}
	byDate := make(map[string]UsageTotals, windowDays)
	rows, err := s.db.Query(
		`SELECT date_local, `+usageSumCols+` FROM usage_events
		 WHERE date_local >= ? AND date_local <= ?
		 GROUP BY date_local ORDER BY date_local ASC`,
		windowStart.Format("2006-01-02"), endTime.Format("2006-01-02"),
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
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}

	out.Daily = make([]DailyUsage, 0, windowDays)
	for i := 0; i < windowDays; i++ {
		d := windowStart.AddDate(0, 0, i).Format("2006-01-02")
		out.Daily = append(out.Daily, DailyUsage{Date: d, UsageTotals: byDate[d]})
	}

	var turns []TurnMetric
	if explicit {
		turns, err = s.queryTurnMetricsLocked("ts >= ? AND ts < ?", "ts DESC, id DESC",
			startTime.UnixMilli(), endTime.AddDate(0, 0, 1).UnixMilli(), latencySampleSize)
	} else {
		turns, err = s.queryTurnMetricsLocked("", "ts DESC, id DESC", latencySampleSize)
	}
	if err != nil {
		return nil, err
	}
	out.Latencies, out.RecentTurns = summarizeTurns(turns)
	return &out, nil
}

func summarizeTurns(turns []TurnMetric) (LatencySummary, []TurnMetric) {
	phaseSpecs := []struct {
		phase, label string
		get          func(TurnMetric) int64
	}{
		{"total", "总耗时", func(m TurnMetric) int64 { return m.TotalMs }},
		{"model", "模型生成", func(m TurnMetric) int64 { return m.ModelMs }},
		{"tool", "工具调用", func(m TurnMetric) int64 { return m.ToolMs }},
		{"queueWait", "排队等待", func(m TurnMetric) int64 { return m.QueueWaitMs }},
		{"classifier", "准入判断", func(m TurnMetric) int64 { return m.ClassifierMs }},
		{"settle", "收尾处理", func(m TurnMetric) int64 { return m.SettleMs }},
		{"send", "发送消息", func(m TurnMetric) int64 { return m.SendMs }},
	}
	phases := make([]PhaseLatency, len(phaseSpecs))
	vals := make([]int64, len(turns))
	for i, sp := range phaseSpecs {
		for j, m := range turns {
			vals[j] = sp.get(m)
		}
		phases[i] = PhaseLatency{
			Phase: sp.phase,
			Label: sp.label,
			P50Ms: percentile(vals, 50),
			P90Ms: percentile(vals, 90),
		}
	}
	recentN := min(len(turns), recentTurnsLimit)
	recent := make([]TurnMetric, recentN)
	for i := 0; i < recentN; i++ {
		recent[recentN-1-i] = turns[i]
	}
	return LatencySummary{SampleCount: len(turns), Phases: phases}, recent
}

func percentile(vals []int64, p int) int64 {
	if len(vals) == 0 {
		return 0
	}
	cp := slices.Clone(vals)
	slices.Sort(cp)
	rank := max(0, min(len(cp)-1, int(math.Ceil(float64(p)/100.0*float64(len(cp))))-1))
	return cp[rank]
}

func (s *Store) ThreadMetrics(threadID string, limit int) ([]TurnMetric, []UsageEvent, error) {
	if limit <= 0 {
		limit = 50
	}
	limit = min(limit, 500)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, errors.New("遥测数据库已关闭")
	}
	turns, err := s.queryTurnMetricsLocked("thread_id = ?", "ts DESC", threadID, limit)
	if err != nil {
		return nil, nil, err
	}
	uRows, err := s.db.Query(
		`SELECT id, ts, date_local, provider, model, thinking_level, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, thread_id
		 FROM usage_events WHERE thread_id = ? ORDER BY ts DESC LIMIT ?`, threadID, limit,
	)
	if err != nil {
		return nil, nil, err
	}
	defer uRows.Close()
	usages := []UsageEvent{}
	for uRows.Next() {
		var u UsageEvent
		if err := uRows.Scan(&u.ID, &u.TS, &u.DateLocal, &u.Provider, &u.Model, &u.ThinkingLevel, &u.InputTokens, &u.OutputTokens, &u.CacheReadTokens, &u.CacheWriteTokens, &u.TotalTokens, &u.CostUSD, &u.ThreadID); err != nil {
			return nil, nil, err
		}
		usages = append(usages, u)
	}
	return turns, usages, uRows.Err()
}
