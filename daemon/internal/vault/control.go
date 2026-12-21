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

// JSON-RPC methods of /run/bearbot/vault-ctl.sock (VAULT_DESIGN 5.2, 8.2, 8.3).
const (
	MethodInit                 = "init"
	MethodSnapshotUpdate       = "snapshot.update"
	MethodHostsClear           = "hosts.clear"
	MethodCloseIdleConnections = "connections.close"
	MethodReady                = "ready"
	MethodAuditReport          = "audit.report"
)

// JSON-RPC error codes on the vault control channel (VAULT_DESIGN 6.6, 8.2).
const (
	CodeInvalidParams  int64 = jsonrpc2.CodeInvalidParams
	CodeMethodNotFound int64 = jsonrpc2.CodeMethodNotFound
	// CodeAuditPaused is answered to audit.report while host audit writes are
	// paused; the vault keeps the host names queued and retries later.
	CodeAuditPaused int64 = -32000
	CodeInternal    int64 = -32001
)

// ErrAuditReportPaused reports that the daemon refused an audit.report request
// because host audit writes are paused (VAULT_DESIGN 6.6).
var ErrAuditReportPaused = errors.New("主机审计写入已暂停")

// RPCError is a JSON-RPC error with its code and a safe Chinese message.
type RPCError struct {
	Code    int64
	Message string
}

func (e *RPCError) Error() string { return e.Message }

// SnapshotData carries one complete immutable credential snapshot between the
// daemon and the vault process (VAULT_DESIGN 5.2, 8.2). It includes real
// secrets and placeholder tokens and must only travel in memory over
// /run/bearbot/vault-ctl.sock.
type SnapshotData struct {
	Version     int64        `json:"version"`
	Credentials []Credential `json:"credentials"`
}

// InitParams is the daemon's init request: the ephemeral root CA, the current
// credential snapshot and the transparent proxy parameters (VAULT_DESIGN 3.2,
// 8.2).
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

// Validate checks the structural fields of init without parsing the CA or
// building the snapshot.
func (p InitParams) Validate() error {
	if p.CACertPEM == "" {
		return errors.New("缺少根 CA 证书 PEM")
	}
	if p.CAKeyPEM == "" {
		return errors.New("缺少根 CA 私钥 PEM")
	}
	if p.Snapshot.Version < 0 {
		return errors.New("快照版本不能为负")
	}
	if p.Snapshot.Credentials == nil {
		return errors.New("缺少凭据列表")
	}
	if p.ListenPort < 1 || p.ListenPort > 65535 {
		return fmt.Errorf("监听端口 %d 不合法", p.ListenPort)
	}
	seen := make(map[int]struct{}, len(p.InterceptTCPPorts))
	for _, port := range p.InterceptTCPPorts {
		if port < 1 || port > 65535 {
			return fmt.Errorf("拦截端口 %d 不合法", port)
		}
		if _, ok := seen[port]; ok {
			return fmt.Errorf("拦截端口 %d 重复", port)
		}
		if port == p.ListenPort {
			return fmt.Errorf("拦截端口不能包含监听端口 %d", p.ListenPort)
		}
		seen[port] = struct{}{}
	}
	return nil
}

// SnapshotUpdateParams replaces the vault's current compiled snapshot
// (VAULT_DESIGN 5.2).
type SnapshotUpdateParams struct {
	Snapshot SnapshotData `json:"snapshot"`
}

// SnapshotResult confirms the snapshot version now used by the vault.
type SnapshotResult struct {
	Version int64 `json:"version"`
}

// HostsClearParams asks the vault to clear its in-process audit reporting state.
type HostsClearParams struct {
	AuditGeneration uint64 `json:"auditGeneration"`
}

// CloseIdleConnectionsParams asks the vault to close idle upstream
// connections. An empty Hosts list closes every idle connection
// (VAULT_DESIGN 8.3).
type CloseIdleConnectionsParams struct {
	Hosts []string `json:"hosts"`
}

// AckResult is the acknowledgement of a control request.
type AckResult struct {
	OK bool `json:"ok"`
}

// ReadyParams is reported by the vault once its listeners are bound and its
// initial snapshot is loaded (VAULT_DESIGN 8.2 step 3).
type ReadyParams struct {
	Version       int64 `json:"version"`
	ListenPort    int   `json:"listenPort"`
	IPv6Available bool  `json:"ipv6Available"`
}

// AuditReportParams carries a batch of normalized host names observed by the
// vault (VAULT_DESIGN 6.6).
type AuditReportParams struct {
	Hosts           []string `json:"hosts"`
	AuditGeneration uint64   `json:"auditGeneration"`
}

// DecodeParams decodes JSON-RPC params strictly: unknown fields and trailing
// data are rejected. Missing or null params are decoded as {}.
func DecodeParams(raw *json.RawMessage, v any) error {
	data := []byte("{}")
	if raw != nil {
		trimmed := bytes.TrimSpace(*raw)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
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

// snapshotData copies one snapshot into the wire representation. The returned
// value contains real secrets and must not be logged.
func snapshotData(snap *Snapshot) SnapshotData {
	return SnapshotData{Version: snap.Version(), Credentials: snap.Credentials()}
}

// SendAuditReport sends one audit.report request over conn and maps the
// paused error code to ErrAuditReportPaused (VAULT_DESIGN 6.6).
func SendAuditReport(ctx context.Context, conn *jsonrpc2.Conn, hosts []string) error {
	return SendAuditReportWithGeneration(ctx, conn, hosts, 0)
}

// SendAuditReportWithGeneration sends one audit.report request carrying
// generation over conn and maps the paused error code to ErrAuditReportPaused.
func SendAuditReportWithGeneration(ctx context.Context, conn *jsonrpc2.Conn, hosts []string, generation uint64) error {
	if conn == nil {
		return errors.New("控制连接为空")
	}
	params := AuditReportParams{
		Hosts:           append([]string{}, hosts...),
		AuditGeneration: generation,
	}
	var res AckResult
	if err := conn.Call(ctx, MethodAuditReport, params, &res); err != nil {
		var rpcErr *jsonrpc2.Error
		if errors.As(err, &rpcErr) && rpcErr.Code == CodeAuditPaused {
			return fmt.Errorf("%w：%s", ErrAuditReportPaused, rpcErr.Message)
		}
		return err
	}
	if !res.OK {
		return errors.New("daemon 未确认主机审计上报")
	}
	return nil
}

// controlEndpoint handles vault-initiated JSON-RPC requests on the daemon side
// of /run/bearbot/vault-ctl.sock: ready and audit.report (VAULT_DESIGN 6.6,
// 8.2).
type controlEndpoint struct {
	audit   *AuditLog
	log     *slog.Logger
	onReady func(conn *jsonrpc2.Conn, params ReadyParams) error

	pausedMu     sync.Mutex
	pausedLogged bool

	genMu           sync.Mutex
	auditGen        uint64
	auditPendingGen uint64
	auditClearing   bool
}

func newControlEndpoint(audit *AuditLog, log *slog.Logger, onReady func(*jsonrpc2.Conn, ReadyParams) error) *controlEndpoint {
	if log == nil {
		log = slog.Default()
	}
	return &controlEndpoint{audit: audit, log: log, onReady: onReady}
}

// Handle implements jsonrpc2.Handler.
func (e *controlEndpoint) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	if req.Notif {
		e.log.Warn("vault control notification ignored", "method", req.Method)
		return
	}
	result, err := e.dispatch(ctx, conn, req)
	if err != nil {
		code, message := CodeInternal, err.Error()
		var rpcErr *RPCError
		if errors.As(err, &rpcErr) {
			code, message = rpcErr.Code, rpcErr.Message
		}
		if err := conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: code, Message: message}); err != nil {
			e.log.Warn("vault control reply lost", "method", req.Method, "err", err)
		}
		return
	}
	if err := conn.Reply(ctx, req.ID, result); err != nil {
		e.log.Warn("vault control reply lost", "method", req.Method, "err", err)
	}
}

func (e *controlEndpoint) dispatch(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
	switch req.Method {
	case MethodReady:
		var params ReadyParams
		if err := DecodeParams(req.Params, &params); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		if params.Version < 0 || params.ListenPort < 1 || params.ListenPort > 65535 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "就绪参数不合法"}
		}
		if e.onReady != nil {
			if err := e.onReady(conn, params); err != nil {
				return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
		}
		return AckResult{OK: true}, nil
	case MethodAuditReport:
		var params AuditReportParams
		if err := DecodeParams(req.Params, &params); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		if params.Hosts == nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "缺少 hosts 数组"}
		}
		if e.shouldDiscardAuditReport(params.AuditGeneration) {
			return AckResult{OK: true}, nil
		}
		if len(params.Hosts) == 0 {
			return AckResult{OK: true}, nil
		}
		hosts := make([]string, 0, len(params.Hosts))
		for _, host := range params.Hosts {
			normalized, err := NormalizeHost(host)
			if err != nil || normalized != host {
				return nil, &RPCError{Code: CodeInvalidParams, Message: "主机名不合法或未规范化"}
			}
			hosts = append(hosts, normalized)
		}
		if e.audit == nil {
			e.log.Error("audit.report received without configured audit log")
			return nil, &RPCError{Code: CodeInternal, Message: "主机审计未配置"}
		}
		err := e.audit.Report(hosts)
		if err == nil {
			e.markAuditResumed()
			return AckResult{OK: true}, nil
		}
		if errors.Is(err, ErrAuditPaused) {
			e.markAuditPaused()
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
	e.auditClearing = true
	e.auditPendingGen = e.auditGen + 1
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

func (e *controlEndpoint) markAuditPaused() {
	e.pausedMu.Lock()
	defer e.pausedMu.Unlock()
	if !e.pausedLogged {
		e.pausedLogged = true
		e.log.Warn("host audit writes paused; vault retries audit.report")
	}
}

func (e *controlEndpoint) markAuditResumed() {
	e.pausedMu.Lock()
	defer e.pausedMu.Unlock()
	if e.pausedLogged {
		e.pausedLogged = false
		e.log.Info("host audit writes resumed")
	}
}
