package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/subagent"
	"bearbot/daemon/internal/telemetry"
	"bearbot/daemon/internal/wire"
	"bearbot/daemon/internal/workflow"
)

var (
	agentOnly     = agent.AgentStates
	agentOrRepair = append(slices.Clone(agent.AgentStates), wire.Repairing, wire.Resuming)
	repairOnly    = []wire.AgentState{wire.Repairing, wire.Resuming}
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(append(data, '\n'))
}

func (s *Server) writeError(w http.ResponseWriter, r *http.Request, err error) {
	status := statusOf(err)
	if status == http.StatusInternalServerError {
		s.Log.Error("agent.sock request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	} else {
		s.Log.Info("agent.sock request rejected", "method", r.Method, "path", r.URL.Path, "status", status, "err", err)
	}
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func (s *Server) gateRaw(states []wire.AgentState, h func(http.ResponseWriter, *http.Request, int) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		gen, err := s.Sup.RequireGen("", states...)
		if err == nil {
			err = h(w, r, gen)
		}
		if err != nil {
			s.writeError(w, r, err)
		}
	}
}

func (s *Server) gate(states []wire.AgentState, h func(*http.Request, int) (any, error)) http.HandlerFunc {
	return s.gateRaw(states, func(w http.ResponseWriter, r *http.Request, gen int) error {
		res, err := h(r, gen)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func gateJSON[T any](s *Server, states []wire.AgentState, h func(int, T) (any, error)) http.HandlerFunc {
	return s.gate(states, func(r *http.Request, gen int) (any, error) {
		var body T
		if err := decode(r.Body, &body); err != nil {
			return nil, err
		}
		return h(gen, body)
	})
}

func (s *Server) AgentHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/bridge/ready", gateJSON(s, agentOnly, func(_ int, b struct {
		Tools    []string `json:"tools"`
		Commands []string `json:"commands"`
	}) (any, error) {
		if b.Tools == nil || b.Commands == nil {
			return nil, badRequest("tools 与 commands 必须是数组")
		}
		return s.Sup.Ready(b.Tools, b.Commands)
	}))
	mux.HandleFunc("GET /v1/bridge/events", s.gateRaw(agentOnly, s.bridgeEvents))
	mux.HandleFunc("GET /v1/status", s.gate(agentOrRepair, func(*http.Request, int) (any, error) { return s.Sup.Status(s.Ctx) }))
	mux.HandleFunc("GET /v1/logs", s.gate(agentOrRepair, s.logs))
	mux.HandleFunc("POST /v1/check", gateJSON(s, agentOrRepair, func(_ int, _ struct{}) (any, error) { return s.Sup.Check(s.Ctx) }))
	mux.HandleFunc("POST /v1/apply", gateJSON(s, agentOnly, func(_ int, b struct {
		Summary string        `json:"summary"`
		Origin  *state.Origin `json:"origin"`
	}) (any, error) {
		if b.Origin == nil {
			return nil, badRequest("缺少 origin")
		}
		return s.Sup.Apply(s.Ctx, b.Summary, *b.Origin)
	}))
	mux.HandleFunc("POST /v1/snapshot", gateJSON(s, agentOrRepair, func(_ int, b struct {
		Action string   `json:"action"`
		Ref    string   `json:"ref"`
		Ref2   string   `json:"ref2"`
		Paths  []string `json:"paths"`
	}) (any, error) {
		switch b.Action {
		case "list":
			return textResult(s.Sup.SnapshotList(s.Ctx))
		case "diff":
			return textResult(s.Sup.SnapshotDiff(s.Ctx, b.Ref, b.Ref2))
		case "restore":
			return s.Sup.SnapshotRestore(s.Ctx, b.Ref, b.Paths)
		default:
			return nil, badRequest("action 必须是 list、diff 或 restore，收到 %q", b.Action)
		}
	}))
	mux.HandleFunc("POST /v1/classifier/turn", gateJSON(s, agentOnly, func(gen int, b struct {
		Phase   string   `json:"phase"`
		TurnID  string   `json:"turnId"`
		Senders []string `json:"senders"`
	}) (any, error) {
		switch b.Phase {
		case "start":
			return s.Sup.ClassifierTurnStart(gen, b.TurnID, b.Senders)
		case "end":
			return s.Sup.ClassifierTurnEnd(gen, b.TurnID)
		default:
			return nil, badRequest("phase 必须是 start 或 end，收到 %q", b.Phase)
		}
	}))
	mux.HandleFunc("POST /v1/classifier/decisions", gateJSON(s, agentOnly, func(_ int, d wire.ClassifierDecision) (any, error) {
		return struct{}{}, s.Sup.RecordDecision(d)
	}))
	mux.HandleFunc("POST /v1/rollback/ack", gateJSON(s, agentOnly, func(_ int, b struct {
		ID *int `json:"id"`
	}) (any, error) {
		if b.ID == nil {
			return nil, badRequest("缺少 id")
		}
		return struct{}{}, s.Sup.RollbackAck(*b.ID)
	}))
	mux.HandleFunc("POST /v1/recovery/report", gateJSON(s, repairOnly, func(_ int, rep wire.RecoveryReport) (any, error) {
		return map[string]bool{"accepted": true}, s.Sup.RecoveryReport(rep)
	}))
	mux.HandleFunc("POST /v1/telemetry/usage", gateJSON(s, agentOnly, func(_ int, ev telemetry.UsageEvent) (any, error) {
		if s.Telemetry != nil {
			if err := s.Telemetry.RecordUsage(ev); err != nil {
				return nil, err
			}
		}
		if s.UIHub != nil {
			s.UIHub.Publish("overview", map[string]any{"kind": "telemetry_updated"})
		}
		return map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/telemetry/turn", gateJSON(s, agentOnly, func(_ int, m telemetry.TurnMetric) (any, error) {
		if s.Telemetry != nil {
			if err := s.Telemetry.RecordTurn(m); err != nil {
				return nil, err
			}
		}
		if s.UIHub != nil {
			s.UIHub.Publish("overview", map[string]any{"kind": "turn_recorded", "threadId": m.ThreadID})
		}
		return map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/telemetry/live", gateJSON(s, agentOnly, func(_ int, ev telemetry.LiveEvent) (any, error) {
		if s.Live != nil {
			ev = s.Live.Apply(ev)
		}
		if s.UIHub != nil {
			s.UIHub.Publish("session", ev)
			if ev.Kind == "state" || ev.Kind == "context" {
				s.UIHub.Publish("overview", map[string]any{
					"kind":          "session_meta",
					"phase":         ev.Phase,
					"provider":      ev.Provider,
					"modelId":       ev.ModelID,
					"thinkingLevel": ev.ThinkingLevel,
				})
			}
		}
		return map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/subagents/event", gateJSON(s, agentOnly, func(_ int, ev subagent.Event) (any, error) {
		if !subagent.ValidID(ev.RunID) {
			return nil, badRequest("runId 不合法")
		}
		summary, applied, ok := s.Subagents.Apply(ev)
		if !ok {
			return nil, badRequest("无法应用子代理事件：%s %s", ev.RunID, ev.Kind)
		}
		if s.UIHub != nil {
			s.UIHub.Publish("subagents", map[string]any{"kind": "update", "run": summary})
			s.UIHub.Publish("subagent:"+applied.RunID, map[string]any{"kind": "event", "event": applied})
		}
		return map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/workflows/event", gateJSON(s, agentOnly, func(_ int, ev workflow.Event) (any, error) {
		if !workflow.ValidID(ev.WorkflowID) {
			return nil, badRequest("workflowId 不合法")
		}
		summary, ok := s.Workflows.Apply(ev)
		if !ok {
			return nil, badRequest("无法应用工作流事件：%s %s", ev.WorkflowID, ev.Kind)
		}
		if run, found := s.Workflows.Get(ev.WorkflowID); found && len(run.Events) > 0 {
			ev = run.Events[len(run.Events)-1]
		}
		if s.UIHub != nil {
			s.UIHub.Publish("workflows", map[string]any{"kind": "update", "run": summary})
			s.UIHub.Publish("workflow:"+ev.WorkflowID, map[string]any{"kind": "event", "event": ev})
		}
		return map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("GET /v1/workflows/commands", s.gateRaw(agentOnly, s.workflowCommands))
	mux.HandleFunc("POST /v1/workflows/commands/{commandId}/result", s.gate(agentOnly, func(r *http.Request, _ int) (any, error) {
		commandID := r.PathValue("commandId")
		if commandID == "" {
			return nil, badRequest("缺少 commandId")
		}
		var res workflow.CommandResult
		if err := decode(r.Body, &res); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": s.Workflows.CompleteCommand(commandID, res)}, nil
	}))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": fmt.Sprintf("没有这个接口：%s %s", r.Method, r.URL.Path)})
	})
	return mux
}

func (s *Server) bridgeEvents(w http.ResponseWriter, r *http.Request, _ int) error {
	sub, err := s.Sup.Subscribe()
	if err != nil {
		return err
	}
	defer s.Sup.Unsubscribe(sub)
	out := newStream(w)
	if out.err = out.rc.Flush(); out.err != nil {
		return nil
	}
	for {
		ev, ack, ok := sub.Next(r.Context())
		if !ok {
			return nil
		}
		out.write(ev)
		ack(out.err)
		if out.err != nil {
			s.Log.Info("bridge events connection ended", "err", out.err)
			return nil
		}
	}
}

func (s *Server) workflowCommands(w http.ResponseWriter, r *http.Request, _ int) error {
	sub := s.Workflows.SubscribeCommands()
	if sub == nil {
		return badRequest("工作流存储未初始化")
	}
	defer s.Workflows.UnsubscribeCommands(sub)
	out := newStream(w)
	if out.err = out.rc.Flush(); out.err != nil {
		return nil
	}
	for {
		cmd, ok := sub.Next(r.Context())
		if !ok {
			return nil
		}
		out.write(cmd)
		if out.err != nil {
			s.Log.Info("workflow commands connection ended", "err", out.err)
			return nil
		}
	}
}

func (s *Server) logs(r *http.Request, _ int) (any, error) {
	q := r.URL.Query()
	source := q.Get("source")
	if st := s.Sup.CurrentState(); st != wire.Repairing && st != wire.Resuming && source != "agent" {
		return nil, &agent.StateError{State: st, Op: "读取 source=" + source + " 的日志（agent 进程只能读取 source=agent）"}
	}
	n, err := lineCount(q.Get("n"))
	if err != nil {
		return nil, err
	}
	lines, err := s.Sup.Logs(source, q.Get("kind"), n)
	return map[string]any{"lines": lines}, err
}

func lineCount(v string) (int, error) {
	if v == "" {
		return agent.LogsDefault, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 {
		return 0, badRequest("n 必须是正整数，收到 %q", v)
	}
	return min(n, agent.LogsMax), nil
}
