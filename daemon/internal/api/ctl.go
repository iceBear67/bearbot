package api

import (
	"context"
	"encoding/json"
	"fmt"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/gateway"
)

func (s *Server) HandleCtl(ctx context.Context, method string, params json.RawMessage) (any, error) {
	switch method {
	case "status":
		return ctlCall(params, func(_ struct{}) (any, error) { return s.Sup.Status(ctx) })
	case "restart":
		return ctlText(params, func(_ struct{}) (string, error) { return s.Sup.Restart() })
	case "incident.list":
		return ctlText(params, func(_ struct{}) (string, error) { return s.Sup.IncidentList() })
	case "resume":
		return ctlText(params, func(_ struct{}) (string, error) { return s.Sup.Resume() })
	case "snapshot.list":
		return ctlText(params, func(_ struct{}) (string, error) { return s.Sup.SnapshotList(ctx) })
	case "incident.get":
		return ctlText(params, func(p idBody) (string, error) { return s.Sup.IncidentShow(p.ID) })
	case "session":
		return ctlText(params, func(p struct {
			Action       string  `json:"action"`
			Instructions *string `json:"instructions"`
		}) (string, error) {
			if p.Action != "new" && p.Action != "abort" && p.Action != "compact" {
				return "", &gateway.CtlError{Code: gateway.CodeInvalidParams, Message: fmt.Sprintf("action 必须是 new、abort 或 compact，收到 %q", p.Action)}
			}
			return s.Sup.Session(ctx, p.Action, orDefault(p.Instructions, ""))
		})
	case "repair":
		return ctlText(params, func(p struct {
			Note  *string `json:"note"`
			Force *bool   `json:"force"`
		}) (string, error) {
			return s.Sup.Repair(orDefault(p.Note, ""), p.Force != nil && *p.Force)
		})
	case "rollback":
		return ctlText(params, func(p struct {
			Snapshot  *string `json:"snapshot"`
			Requester string  `json:"requester"`
			Thread    string  `json:"thread"`
		}) (string, error) {
			if p.Requester == "" || p.Thread == "" {
				return "", &gateway.CtlError{Code: gateway.CodeInvalidParams, Message: "requester 与 thread 不能为空"}
			}
			return s.Sup.Rollback(ctx, agent.RollbackRequest{Snapshot: orDefault(p.Snapshot, ""), Requester: &p.Requester, Thread: &p.Thread})
		})
	case "snapshot.diff":
		return ctlText(params, func(p struct {
			Ref  string  `json:"ref"`
			Ref2 *string `json:"ref2"`
		}) (string, error) {
			return s.Sup.SnapshotDiff(ctx, p.Ref, orDefault(p.Ref2, ""))
		})
	default:
		return nil, &gateway.CtlError{Code: gateway.CodeMethodNotFound, Message: "Method not found: " + method}
	}
}

func ctlCall[P any](params json.RawMessage, fn func(P) (any, error)) (any, error) {
	var v P
	if err := decodeStrict(params, &v); err != nil {
		return nil, &gateway.CtlError{Code: gateway.CodeInvalidParams, Message: "参数无效：" + err.Error()}
	}
	return fn(v)
}

func ctlText[P any](params json.RawMessage, fn func(P) (string, error)) (any, error) {
	return ctlCall(params, func(p P) (any, error) { return textResult(fn(p)) })
}
