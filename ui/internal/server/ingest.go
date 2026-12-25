package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"golang.org/x/sys/unix"

	"bearbot/ui/internal/ctlclient"
	"bearbot/ui/internal/subagent"
	"bearbot/ui/internal/telemetry"
	"bearbot/ui/internal/workflow"
)

const maxIngestBodyBytes = 16 << 20

var errIngestBodyTooLarge = errors.New("请求体过大")

type PeerCredListener struct {
	*net.UnixListener
	Check func(*unix.Ucred) bool
	Log   *log.Logger
}

func (l *PeerCredListener) Accept() (net.Conn, error) {
	for {
		nc, err := l.UnixListener.AcceptUnix()
		if err != nil {
			return nil, err
		}
		ucred, cerr := readPeerCred(nc)
		if cerr != nil {
			if l.Log != nil {
				l.Log.Printf("ingest.sock 读取对端凭据失败：%v", cerr)
			}
			_ = nc.Close()
			continue
		}
		if l.Check != nil && !l.Check(ucred) {
			if l.Log != nil {
				l.Log.Printf("ingest.sock 拒绝未授权连接：uid=%d pid=%d", ucred.Uid, ucred.Pid)
			}
			_ = nc.Close()
			continue
		}
		return nc, nil
	}
}

func readPeerCred(nc *net.UnixConn) (*unix.Ucred, error) {
	raw, err := nc.SyscallConn()
	if err != nil {
		return nil, err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return nil, err
	}
	return cred, credErr
}

// ListenIngestUnix 创建并监听 agent 上报使用的 Unix 套接字，并校验对端 UID 等于 agentUID。
func ListenIngestUnix(path string, agentUID uint32, logger *log.Logger) (net.Listener, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("删除旧的 %s 失败：%w", path, err)
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	ln.SetUnlinkOnClose(true)
	if err := os.Chmod(path, 0o660); err != nil {
		_ = ln.Close()
		return nil, fmt.Errorf("修改 %s 权限失败：%w", path, err)
	}
	return &PeerCredListener{
		UnixListener: ln,
		Log:          logger,
		Check: func(ucred *unix.Ucred) bool {
			return ucred.Uid == agentUID
		},
	}, nil
}

func decodeStrictJSON(r io.Reader, dst any) error {
	data, err := io.ReadAll(io.LimitReader(r, maxIngestBodyBytes+1))
	if err != nil {
		return fmt.Errorf("读取请求失败：%w", err)
	}
	if len(data) > maxIngestBodyBytes {
		return errIngestBodyTooLarge
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("请求不是有效的 JSON：%w", err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("请求包含多余的 JSON 内容")
	}
	return nil
}

func (s *Server) publishLocal(topic string, data any) {
	raw, err := json.Marshal(data)
	if err != nil {
		panic(err)
	}
	s.hub.Broadcast(ctlclient.Event{
		Topic: topic,
		TS:    time.Now().UnixMilli(),
		Data:  raw,
	})
}

func ingestJSON[T any](fn func(T) (int, any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body T
		if err := decodeStrictJSON(r.Body, &body); err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, errIngestBodyTooLarge) {
				status = http.StatusRequestEntityTooLarge
			}
			writeJSONError(w, status, err.Error())
			return
		}
		status, res, err := fn(body)
		if err != nil {
			if status == 0 {
				status = http.StatusInternalServerError
			}
			writeJSONError(w, status, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, res)
	}
}

func (s *Server) IngestHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/telemetry/usage", ingestJSON(func(ev telemetry.UsageEvent) (int, any, error) {
		if s.telemetry != nil {
			if err := s.telemetry.RecordUsage(ev); err != nil {
				return http.StatusInternalServerError, nil, err
			}
		}
		s.publishLocal("overview", map[string]any{"kind": "telemetry_updated"})
		return http.StatusOK, map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/telemetry/turn", ingestJSON(func(m telemetry.TurnMetric) (int, any, error) {
		if s.telemetry != nil {
			if err := s.telemetry.RecordTurn(m); err != nil {
				return http.StatusInternalServerError, nil, err
			}
		}
		s.publishLocal("overview", map[string]any{"kind": "turn_recorded", "threadId": m.ThreadID})
		return http.StatusOK, map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/telemetry/live", ingestJSON(func(ev telemetry.LiveEvent) (int, any, error) {
		ev = s.live.Apply(ev)
		s.publishLocal("session", ev)
		if ev.Kind == "state" || ev.Kind == "context" {
			s.publishLocal("overview", map[string]any{
				"kind":          "session_meta",
				"phase":         ev.Phase,
				"provider":      ev.Provider,
				"modelId":       ev.ModelID,
				"thinkingLevel": ev.ThinkingLevel,
			})
		}
		return http.StatusOK, map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/subagents/event", ingestJSON(func(ev subagent.Event) (int, any, error) {
		if !subagent.ValidID(ev.RunID) {
			return http.StatusBadRequest, nil, errors.New("runId 不合法")
		}
		summary, applied, ok := s.subagents.Apply(ev)
		if !ok {
			return http.StatusBadRequest, nil, fmt.Errorf("无法应用子代理事件：%s %s", ev.RunID, ev.Kind)
		}
		s.publishLocal("subagents", map[string]any{"kind": "update", "run": summary})
		s.publishLocal("subagent:"+applied.RunID, map[string]any{"kind": "event", "event": applied})
		return http.StatusOK, map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("POST /v1/workflows/event", ingestJSON(func(ev workflow.Event) (int, any, error) {
		if !workflow.ValidID(ev.WorkflowID) {
			return http.StatusBadRequest, nil, errors.New("workflowId 不合法")
		}
		summary, ok := s.workflows.Apply(ev)
		if !ok {
			return http.StatusBadRequest, nil, fmt.Errorf("无法应用工作流事件：%s %s", ev.WorkflowID, ev.Kind)
		}
		if run, found := s.workflows.Get(ev.WorkflowID); found && len(run.Events) > 0 {
			ev = run.Events[len(run.Events)-1]
		}
		s.publishLocal("workflows", map[string]any{"kind": "update", "run": summary})
		s.publishLocal("workflow:"+ev.WorkflowID, map[string]any{"kind": "event", "event": ev})
		return http.StatusOK, map[string]bool{"ok": true}, nil
	}))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSONError(w, http.StatusNotFound, fmt.Sprintf("没有这个接口：%s %s", r.Method, r.URL.Path))
	})
	return mux
}
