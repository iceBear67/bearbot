package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"bearbot/ui/internal/subagent"
	"bearbot/ui/internal/telemetry"
	"bearbot/ui/internal/workflow"
)

func parseOverviewDateRange(r *http.Request) (string, string) {
	q := r.URL.Query()
	start := strings.TrimSpace(q.Get("start"))
	end := strings.TrimSpace(q.Get("end"))
	if start == "" && end == "" {
		if single := strings.TrimSpace(q.Get("date")); single != "" {
			return single, single
		}
	}
	return start, end
}

func parseOptionalInt64Param(raw string) (*int64, error) {
	if raw == "" {
		return nil, nil
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return nil, errors.New("invalid int64")
	}
	return &v, nil
}

func writeLocalJSON(w http.ResponseWriter, r *http.Request, status int, v any, noStore bool) {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	writeProxyJSON(w, r, status, append(data, '\n'), noStore)
}

func localRunDetail[R any](
	label string,
	valid func(string) bool,
	get func(string) (R, bool),
	getAfter func(string, int64) (R, bool, bool),
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !valid(id) {
			writeLocalJSON(w, r, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("%s id %q 不合法", label, id)}, true)
			return
		}
		afterSeq, err := parseOptionalInt64Param(r.URL.Query().Get("afterSeq"))
		if err != nil {
			writeLocalJSON(w, r, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("afterSeq 必须是非负整数，收到 %q", r.URL.Query().Get("afterSeq"))}, true)
			return
		}
		var (
			run   R
			reset bool
			ok    bool
		)
		if afterSeq != nil {
			run, reset, ok = getAfter(id, *afterSeq)
		} else {
			run, ok = get(id)
		}
		if !ok {
			writeLocalJSON(w, r, http.StatusNotFound, map[string]string{"error": fmt.Sprintf("没有这个%s：%s", label, id)}, true)
			return
		}
		writeLocalJSON(w, r, http.StatusOK, map[string]any{"run": run, "reset": reset}, true)
	}
}

func (s *Server) handleTelemetrySummary(w http.ResponseWriter, r *http.Request) {
	if s.telemetry == nil {
		writeLocalJSON(w, r, http.StatusOK, map[string]any{}, false)
		return
	}
	start, end := parseOverviewDateRange(r)
	sum, err := s.telemetry.SummaryRange(time.Now(), start, end)
	if err != nil {
		if errors.Is(err, telemetry.ErrInvalidDateRange) {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeLocalJSON(w, r, http.StatusOK, sum, false)
}

func (s *Server) handleSubagentsList(w http.ResponseWriter, r *http.Request) {
	writeLocalJSON(w, r, http.StatusOK, map[string]any{"runs": s.subagents.List()}, true)
}

func (s *Server) handleSubagentDetail() http.HandlerFunc {
	return localRunDetail("子代理", subagent.ValidID, s.subagents.Get, s.subagents.GetAfter)
}

func (s *Server) handleWorkflowsList(w http.ResponseWriter, r *http.Request) {
	writeLocalJSON(w, r, http.StatusOK, map[string]any{"runs": s.workflows.List()}, true)
}

func (s *Server) handleWorkflowDetail() http.HandlerFunc {
	return localRunDetail("工作流", workflow.ValidID, s.workflows.Get, s.workflows.GetAfter)
}

func (s *Server) fetchDaemonObject(w http.ResponseWriter, r *http.Request, daemonPath string) (map[string]any, bool) {
	status, raw, err := s.ctl.DoRaw(r.Context(), http.MethodGet, daemonPath, nil)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "无法连接 bearbotd："+err.Error())
		return nil, false
	}
	if status != http.StatusOK {
		writeProxyJSON(w, r, status, raw, false)
		return nil, false
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil || payload == nil {
		writeJSONError(w, http.StatusBadGateway, "解析 bearbotd 响应失败")
		return nil, false
	}
	return payload, true
}

func (s *Server) handleOverview(w http.ResponseWriter, r *http.Request) {
	var telSummary any
	if s.telemetry != nil {
		start, end := parseOverviewDateRange(r)
		sum, err := s.telemetry.SummaryRange(time.Now(), start, end)
		if err != nil {
			if errors.Is(err, telemetry.ErrInvalidDateRange) {
				writeJSONError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		telSummary = sum
	}
	payload, ok := s.fetchDaemonObject(w, r, "/ctl/v1/overview")
	if !ok {
		return
	}
	payload["telemetry"] = telSummary
	payload["live"] = s.live.Snapshot()
	writeLocalJSON(w, r, http.StatusOK, payload, false)
}

func (s *Server) handleSession(w http.ResponseWriter, r *http.Request) {
	target := "/ctl/v1/session"
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	payload, ok := s.fetchDaemonObject(w, r, target)
	if !ok {
		return
	}
	reset, _ := payload["reset"].(bool)
	if r.URL.Query().Get("includeLive") != "0" || reset {
		payload["live"] = s.live.Snapshot()
	}
	writeLocalJSON(w, r, http.StatusOK, payload, false)
}

func (s *Server) handleThreadMessages(w http.ResponseWriter, r *http.Request) {
	target := "/ctl" + strings.TrimPrefix(r.URL.EscapedPath(), "/ui/api")
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	payload, ok := s.fetchDaemonObject(w, r, target)
	if !ok {
		return
	}
	if s.telemetry != nil {
		if turns, usages, err := s.telemetry.ThreadMetrics(r.PathValue("id"), 100); err == nil {
			payload["turns"] = turns
			payload["usages"] = usages
		}
	}
	writeLocalJSON(w, r, http.StatusOK, payload, false)
}
