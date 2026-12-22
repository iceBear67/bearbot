package vault

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"

	"github.com/sourcegraph/jsonrpc2"
)

const (
	MethodInit                 = "init"
	MethodSnapshotUpdate       = "snapshot.update"
	MethodHostsClear           = "hosts.clear"
	MethodCloseIdleConnections = "connections.close"
	MethodReady                = "ready"
	MethodAuditReport          = "audit.report"
)

const (
	CodeInvalidParams  int64 = jsonrpc2.CodeInvalidParams
	CodeMethodNotFound int64 = jsonrpc2.CodeMethodNotFound
	CodeAuditPaused    int64 = -32000
	CodeInternal       int64 = -32001
)

var ErrAuditReportPaused = errors.New("主机审计写入已暂停")

type RPCError struct {
	Code    int64
	Message string
}

func (e *RPCError) Error() string { return e.Message }

type SnapshotData struct {
	Version     int64        `json:"version"`
	Credentials []Credential `json:"credentials"`
}

type InitParams struct {
	CACertPEM         string       `json:"caCertPem"`
	CAKeyPEM          string       `json:"caKeyPem"`
	Snapshot          SnapshotData `json:"snapshot"`
	InterceptTCPPorts []int        `json:"interceptTcpPorts"`
	ListenPort        int          `json:"listenPort"`
	IPv6Available     bool         `json:"ipv6Available"`
	UpstreamProxy     string       `json:"upstreamProxy"`
	AuditGeneration   uint64       `json:"auditGeneration"`
}

func (p InitParams) Validate() error {
	switch {
	case p.CACertPEM == "":
		return errors.New("缺少根 CA 证书 PEM")
	case p.CAKeyPEM == "":
		return errors.New("缺少根 CA 私钥 PEM")
	case p.Snapshot.Version < 0:
		return errors.New("快照版本不能为负")
	case p.Snapshot.Credentials == nil:
		return errors.New("缺少凭据列表")
	case p.ListenPort < 1 || p.ListenPort > 65535:
		return fmt.Errorf("监听端口 %d 不合法", p.ListenPort)
	}
	seen := make(map[int]struct{}, len(p.InterceptTCPPorts))
	for _, port := range p.InterceptTCPPorts {
		switch {
		case port < 1 || port > 65535:
			return fmt.Errorf("拦截端口 %d 不合法", port)
		case port == p.ListenPort:
			return fmt.Errorf("拦截端口不能包含监听端口 %d", p.ListenPort)
		}
		if _, ok := seen[port]; ok {
			return fmt.Errorf("拦截端口 %d 重复", port)
		}
		seen[port] = struct{}{}
	}
	return nil
}

type SnapshotUpdateParams struct {
	Snapshot SnapshotData `json:"snapshot"`
}
type SnapshotResult struct {
	Version int64 `json:"version"`
}
type HostsClearParams struct {
	AuditGeneration uint64 `json:"auditGeneration"`
}
type CloseIdleConnectionsParams struct {
	Hosts []string `json:"hosts"`
}
type AckResult struct {
	OK bool `json:"ok"`
}
type ReadyParams struct {
	Version       int64 `json:"version"`
	ListenPort    int   `json:"listenPort"`
	IPv6Available bool  `json:"ipv6Available"`
}
type AuditReportParams struct {
	Events          []AuditEvent `json:"events"`
	AuditGeneration uint64       `json:"auditGeneration"`
}

func DecodeParams(raw *json.RawMessage, v any) error {
	data := []byte("{}")
	if raw != nil {
		if trimmed := bytes.TrimSpace(*raw); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			data = trimmed
		}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("参数不合法：%w", err)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("参数不合法：包含多余内容")
		}
		return fmt.Errorf("参数不合法：%w", err)
	}
	return nil
}

func ReplyRPC(
	ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request,
	dispatch func(context.Context, *jsonrpc2.Conn, *jsonrpc2.Request) (any, error),
	onWarn func(method string, err error),
) {
	if req.Notif {
		onWarn(req.Method, nil)
		return
	}
	result, err := dispatch(ctx, conn, req)
	if err != nil {
		code, msg := CodeInternal, err.Error()
		var rpcErr *RPCError
		if errors.As(err, &rpcErr) {
			code, msg = rpcErr.Code, rpcErr.Message
		}
		if err := conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: code, Message: msg}); err != nil {
			onWarn(req.Method, err)
		}
		return
	}
	if err := conn.Reply(ctx, req.ID, result); err != nil {
		onWarn(req.Method, err)
	}
}

func CallAck(ctx context.Context, conn *jsonrpc2.Conn, method string, params any, callErrPrefix, unackMsg string) error {
	var res AckResult
	if err := conn.Call(ctx, method, params, &res); err != nil {
		if callErrPrefix != "" {
			return fmt.Errorf("%s：%w", callErrPrefix, err)
		}
		return err
	}
	if !res.OK {
		return errors.New(unackMsg)
	}
	return nil
}

func snapshotData(snap *Snapshot) SnapshotData {
	return SnapshotData{Version: snap.Version(), Credentials: snap.Credentials()}
}

func SendAuditReport(ctx context.Context, conn *jsonrpc2.Conn, events []AuditEvent) error {
	return SendAuditReportWithGeneration(ctx, conn, events, 0)
}

func SendAuditReportWithGeneration(ctx context.Context, conn *jsonrpc2.Conn, events []AuditEvent, generation uint64) error {
	if conn == nil {
		return errors.New("控制连接为空")
	}
	err := CallAck(ctx, conn, MethodAuditReport, AuditReportParams{
		Events: append([]AuditEvent{}, events...), AuditGeneration: generation,
	}, "", "daemon 未确认主机审计上报")
	var rpcErr *jsonrpc2.Error
	if errors.As(err, &rpcErr) && rpcErr.Code == CodeAuditPaused {
		return fmt.Errorf("%w：%s", ErrAuditReportPaused, rpcErr.Message)
	}
	return err
}

type controlEndpoint struct {
	audit         *AuditLog
	log           *slog.Logger
	onReady       func(conn *jsonrpc2.Conn, params ReadyParams) error
	onAuditChange func()

	pausedMu     sync.Mutex
	pausedLogged bool

	genMu                     sync.Mutex
	auditGen, auditPendingGen uint64
	auditClearing             bool
}

func newControlEndpoint(audit *AuditLog, log *slog.Logger, onReady func(*jsonrpc2.Conn, ReadyParams) error) *controlEndpoint {
	if log == nil {
		log = slog.Default()
	}
	return &controlEndpoint{audit: audit, log: log, onReady: onReady}
}

func (e *controlEndpoint) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	ReplyRPC(ctx, conn, req, e.dispatch, func(method string, err error) {
		if err == nil {
			e.log.Warn("vault control notification ignored", "method", method)
		} else {
			e.log.Warn("vault control reply lost", "method", method, "err", err)
		}
	})
}

func (e *controlEndpoint) dispatch(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
	invalid := func(msg string) error { return &RPCError{Code: CodeInvalidParams, Message: msg} }
	switch req.Method {
	case MethodReady:
		var params ReadyParams
		if err := DecodeParams(req.Params, &params); err != nil {
			return nil, invalid(err.Error())
		}
		if params.Version < 0 || params.ListenPort < 1 || params.ListenPort > 65535 {
			return nil, invalid("就绪参数不合法")
		}
		if e.onReady != nil {
			if err := e.onReady(conn, params); err != nil {
				return nil, invalid(err.Error())
			}
		}
		return AckResult{OK: true}, nil
	case MethodAuditReport:
		var params AuditReportParams
		if err := DecodeParams(req.Params, &params); err != nil {
			return nil, invalid(err.Error())
		}
		if params.Events == nil {
			return nil, invalid("缺少 events 数组")
		}
		if e.shouldDiscardAuditReport(params.AuditGeneration) || len(params.Events) == 0 {
			return AckResult{OK: true}, nil
		}
		events := make([]AuditEvent, 0, len(params.Events))
		for _, ev := range params.Events {
			if !validNonControl(ev.Credential) {
				return nil, invalid("凭据名称不合法")
			}
			normalized, err := NormalizeHost(ev.Host)
			if err != nil || normalized != ev.Host {
				return nil, invalid("主机名不合法或未规范化")
			}
			events = append(events, AuditEvent{Credential: ev.Credential, Host: normalized})
		}
		if e.audit == nil {
			e.log.Error("audit.report received without configured audit log")
			return nil, &RPCError{Code: CodeInternal, Message: "主机审计未配置"}
		}
		err := e.audit.Report(events)
		if err == nil {
			e.setAuditPaused(false)
			if e.onAuditChange != nil {
				e.onAuditChange()
			}
			return AckResult{OK: true}, nil
		}
		if errors.Is(err, ErrAuditPaused) {
			e.setAuditPaused(true)
			return nil, &RPCError{Code: CodeAuditPaused, Message: "主机审计写入已暂停，请稍后重试"}
		}
		e.log.Error("host audit report failed", "err", err)
		return nil, &RPCError{Code: CodeInternal, Message: "写入主机审计失败"}
	default:
		return nil, &RPCError{Code: CodeMethodNotFound, Message: "Method not found: " + req.Method}
	}
}

func (e *controlEndpoint) currentAuditGeneration() uint64 {
	e.genMu.Lock()
	defer e.genMu.Unlock()
	return e.auditGen
}

func (e *controlEndpoint) beginHostsClear() (uint64, func(committed bool)) {
	e.genMu.Lock()
	e.auditClearing, e.auditPendingGen = true, e.auditGen+1
	gen := e.auditPendingGen
	e.genMu.Unlock()
	var once sync.Once
	return gen, func(committed bool) {
		once.Do(func() {
			e.genMu.Lock()
			if committed && e.auditPendingGen > e.auditGen {
				e.auditGen = e.auditPendingGen
			}
			e.auditClearing = false
			e.genMu.Unlock()
		})
	}
}

func (e *controlEndpoint) shouldDiscardAuditReport(gen uint64) bool {
	e.genMu.Lock()
	defer e.genMu.Unlock()
	if e.auditClearing {
		return gen < e.auditPendingGen
	}
	return gen < e.auditGen
}

func (e *controlEndpoint) setAuditPaused(paused bool) {
	e.pausedMu.Lock()
	defer e.pausedMu.Unlock()
	if paused == e.pausedLogged {
		return
	}
	e.pausedLogged = paused
	if paused {
		e.log.Warn("host audit writes paused; vault retries audit.report")
	} else {
		e.log.Info("host audit writes resumed")
	}
}
