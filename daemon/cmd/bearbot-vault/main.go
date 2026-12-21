// Command bearbot-vault is the transparent credential proxy process. It runs
// as the bearbot-vault user, receives the root CA and credential snapshots
// only in memory over /run/bearbot/vault-ctl.sock and serves the loopback
// transparent port (VAULT_DESIGN 2, 3, 8.2, 8.3).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/sourcegraph/jsonrpc2"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/vault"
	"bearbot/daemon/internal/vault/netfilter"
	"bearbot/daemon/internal/vault/proto"
)

const (
	vaultReadyTimeout  = 30 * time.Second
	vaultShutdownWait  = 5 * time.Second
	acceptRetryBackoff = 100 * time.Millisecond
)

func main() {
	flagSet := flag.NewFlagSet("bearbot-vault", flag.ContinueOnError)
	flagSet.SetOutput(os.Stderr)
	ctlSock := flagSet.String("ctl-sock", "", "daemon 的 vault 控制 socket 路径")
	if err := flagSet.Parse(os.Args[1:]); err != nil {
		os.Exit(2)
	}
	if flagSet.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "bearbot-vault：不接受位置参数")
		os.Exit(2)
	}
	if *ctlSock == "" {
		fmt.Fprintln(os.Stderr, "bearbot-vault：缺少 --ctl-sock 参数")
		os.Exit(2)
	}
	if err := run(*ctlSock); err != nil {
		fmt.Fprintln(os.Stderr, "bearbot-vault："+err.Error())
		os.Exit(1)
	}
}

func run(ctlSock string) error {
	if err := disableCoreDumps(); err != nil {
		return err
	}
	logger := log.New(os.Stderr, "bearbot-vault ", log.LstdFlags)
	app := newVaultApp(context.Background(), logger)
	defer app.cancel()
	nc, err := net.Dial("unix", ctlSock)
	if err != nil {
		return fmt.Errorf("连接控制 socket %s 失败：%w", ctlSock, err)
	}
	conn := attachControlConn(app, nc, logger)
	logger.Printf("控制 socket 已连接，pid %d", os.Getpid())

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)
	select {
	case sig := <-signals:
		logger.Printf("收到信号 %s，正在退出", sig)
	case <-conn.DisconnectNotify():
		logger.Printf("控制连接已断开，正在退出")
	}
	return app.shutdown()
}

func disableCoreDumps() error {
	if err := unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{Cur: 0, Max: 0}); err != nil {
		return fmt.Errorf("设置 core dump 限制失败：%w", err)
	}
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return fmt.Errorf("设置 PR_SET_DUMPABLE 失败：%w", err)
	}
	return nil
}

func attachControlConn(app *vaultApp, nc net.Conn, logger *log.Logger) *jsonrpc2.Conn {
	conn := jsonrpc2.NewConn(app.ctx, jsonrpc2.NewPlainObjectStream(nc),
		jsonrpc2.AsyncHandler(app), jsonrpc2.SetLogger(logger))
	app.setConn(conn)
	return conn
}

type vaultApp struct {
	ctx    context.Context
	cancel context.CancelFunc
	logger *log.Logger

	connMu sync.Mutex
	conn   *jsonrpc2.Conn

	initMu sync.Mutex
	snapMu sync.Mutex

	mu             sync.Mutex
	closed         bool
	initialized    bool
	server         *proto.Server
	reporter       *vault.AuditReporter
	interceptPorts map[uint16]struct{}
	listeners      []net.Listener
	snapshot       atomic.Pointer[vault.Snapshot]

	wg           sync.WaitGroup
	shutdownOnce sync.Once
}

func newVaultApp(parent context.Context, logger *log.Logger) *vaultApp {
	ctx, cancel := context.WithCancel(parent)
	return &vaultApp{ctx: ctx, cancel: cancel, logger: logger}
}

func (a *vaultApp) setConn(conn *jsonrpc2.Conn) {
	a.connMu.Lock()
	a.conn = conn
	a.connMu.Unlock()
}

// Handle implements jsonrpc2.Handler for daemon requests on the control
// connection.
func (a *vaultApp) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	if req.Notif {
		a.logger.Printf("忽略控制通知 %s", req.Method)
		return
	}
	result, err := a.dispatch(ctx, conn, req)
	if err != nil {
		code, message := vault.CodeInternal, err.Error()
		var rpcErr *vault.RPCError
		if errors.As(err, &rpcErr) {
			code, message = rpcErr.Code, rpcErr.Message
		}
		if err := conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: code, Message: message}); err != nil {
			a.logger.Printf("回复 %s 失败：%v", req.Method, err)
		}
		return
	}
	if err := conn.Reply(ctx, req.ID, result); err != nil {
		a.logger.Printf("回复 %s 失败：%v", req.Method, err)
	}
}

func (a *vaultApp) dispatch(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
	switch req.Method {
	case vault.MethodInit:
		var params vault.InitParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			return nil, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
		}
		return a.handleInit(ctx, conn, params)
	case vault.MethodSnapshotUpdate:
		var params vault.SnapshotUpdateParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			return nil, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
		}
		return a.handleSnapshotUpdate(params)
	case vault.MethodHostsClear:
		var params vault.HostsClearParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			return nil, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
		}
		if err := a.handleHostsClear(params); err != nil {
			return nil, err
		}
		return vault.AckResult{OK: true}, nil
	case vault.MethodCloseIdleConnections:
		var params vault.CloseIdleConnectionsParams
		if err := vault.DecodeParams(req.Params, &params); err != nil {
			return nil, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
		}
		if err := a.handleCloseIdleConnections(params); err != nil {
			return nil, err
		}
		return vault.AckResult{OK: true}, nil
	default:
		return nil, &vault.RPCError{Code: vault.CodeMethodNotFound, Message: "Method not found: " + req.Method}
	}
}

func (a *vaultApp) handleInit(ctx context.Context, conn *jsonrpc2.Conn, params vault.InitParams) (vault.SnapshotResult, error) {
	if err := params.Validate(); err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
	}
	if err := proto.ValidateUpstreamProxy(params.UpstreamProxy); err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
	}
	if params.ListenPort != config.VaultListenPort {
		return vault.SnapshotResult{}, &vault.RPCError{
			Code:    vault.CodeInvalidParams,
			Message: fmt.Sprintf("vault 监听端口必须为 %d，收到 %d", config.VaultListenPort, params.ListenPort),
		}
	}
	ca, err := proto.ParseCA([]byte(params.CACertPEM), []byte(params.CAKeyPEM))
	if err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
	}
	snap, err := vault.NewSnapshot(params.Snapshot.Version, params.Snapshot.Credentials)
	if err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
	}

	a.initMu.Lock()
	defer a.initMu.Unlock()
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "vault 正在关闭"}
	}
	if a.initialized {
		a.mu.Unlock()
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: "vault 已经初始化"}
	}
	a.mu.Unlock()

	v4, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: params.ListenPort})
	if err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{
			Code:    vault.CodeInternal,
			Message: fmt.Sprintf("监听 127.0.0.1:%d 失败：%v", params.ListenPort, err),
		}
	}
	listeners := []net.Listener{v4}
	if params.IPv6Available {
		v6, err := net.ListenTCP("tcp6", &net.TCPAddr{IP: net.IPv6loopback, Port: params.ListenPort})
		if err != nil {
			_ = v4.Close()
			return vault.SnapshotResult{}, &vault.RPCError{
				Code:    vault.CodeInternal,
				Message: fmt.Sprintf("监听 [::1]:%d 失败：%v", params.ListenPort, err),
			}
		}
		listeners = append(listeners, v6)
	}

	ports := make(map[uint16]struct{}, len(params.InterceptTCPPorts))
	for _, port := range params.InterceptTCPPorts {
		ports[uint16(port)] = struct{}{}
	}
	reporter, err := vault.NewAuditReporter(vault.AuditReporterOptions{
		InitialGeneration: params.AuditGeneration,
		ReportWithGeneration: func(rctx context.Context, hosts []string, generation uint64) error {
			return vault.SendAuditReportWithGeneration(rctx, conn, hosts, generation)
		},
	})
	if err != nil {
		closeListeners(listeners)
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: err.Error()}
	}
	server, err := proto.NewServer(proto.Options{
		Snapshot:      func() *vault.Snapshot { return a.snapshot.Load() },
		CA:            ca,
		Audit:         reporter.Observe,
		UpstreamProxy: params.UpstreamProxy,
	})
	if err != nil {
		_ = reporter.Close()
		closeListeners(listeners)
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: err.Error()}
	}

	a.snapMu.Lock()
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		a.snapMu.Unlock()
		_ = reporter.Close()
		closeListeners(listeners)
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "vault 正在关闭"}
	}
	a.snapshot.Store(snap)
	a.server = server
	a.reporter = reporter
	a.interceptPorts = ports
	a.listeners = listeners
	a.mu.Unlock()
	a.snapMu.Unlock()

	readyCtx, cancel := context.WithTimeout(ctx, vaultReadyTimeout)
	defer cancel()
	readyParams := vault.ReadyParams{
		Version:       snap.Version(),
		ListenPort:    params.ListenPort,
		IPv6Available: params.IPv6Available,
	}
	var ack vault.AckResult
	if err := conn.Call(readyCtx, vault.MethodReady, readyParams, &ack); err != nil {
		a.abortInit(listeners, reporter)
		return vault.SnapshotResult{}, &vault.RPCError{
			Code:    vault.CodeInternal,
			Message: "向 daemon 报告就绪失败：" + err.Error(),
		}
	}
	if !ack.OK {
		a.abortInit(listeners, reporter)
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "daemon 未确认就绪"}
	}

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		a.abortInit(listeners, reporter)
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "vault 正在关闭"}
	}
	a.initialized = true
	a.wg.Add(len(listeners))
	for _, ln := range listeners {
		go a.acceptLoop(ln)
	}
	a.mu.Unlock()
	return vault.SnapshotResult{Version: snap.Version()}, nil
}

func (a *vaultApp) abortInit(listeners []net.Listener, reporter *vault.AuditReporter) {
	a.mu.Lock()
	if a.reporter == reporter {
		a.reporter = nil
	}
	if len(a.listeners) == len(listeners) {
		a.listeners = nil
	}
	a.server = nil
	a.interceptPorts = nil
	a.snapshot.Store(nil)
	a.initialized = false
	a.mu.Unlock()
	closeListeners(listeners)
	_ = reporter.Close()
}

func (a *vaultApp) handleSnapshotUpdate(params vault.SnapshotUpdateParams) (vault.SnapshotResult, error) {
	if params.Snapshot.Credentials == nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: "缺少凭据列表"}
	}
	a.mu.Lock()
	initialized := a.initialized
	a.mu.Unlock()
	if !initialized {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "vault 尚未初始化"}
	}
	snap, err := vault.NewSnapshot(params.Snapshot.Version, params.Snapshot.Credentials)
	if err != nil {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInvalidParams, Message: err.Error()}
	}
	a.snapMu.Lock()
	defer a.snapMu.Unlock()
	a.mu.Lock()
	stillInitialized := a.initialized && !a.closed
	a.mu.Unlock()
	if !stillInitialized {
		return vault.SnapshotResult{}, &vault.RPCError{Code: vault.CodeInternal, Message: "vault 尚未初始化"}
	}
	cur := a.snapshot.Load()
	if cur != nil {
		switch {
		case snap.Version() < cur.Version():
			return vault.SnapshotResult{}, &vault.RPCError{
				Code:    vault.CodeInvalidParams,
				Message: fmt.Sprintf("快照版本 %d 已过期，当前版本为 %d", snap.Version(), cur.Version()),
			}
		case snap.Version() == cur.Version():
			if !snapshotsEqual(cur, snap) {
				return vault.SnapshotResult{}, &vault.RPCError{
					Code:    vault.CodeInvalidParams,
					Message: fmt.Sprintf("快照版本 %d 内容与当前快照不一致", snap.Version()),
				}
			}
			return vault.SnapshotResult{Version: cur.Version()}, nil
		}
	}
	// Snapshots are immutable: requests that already loaded the previous
	// pointer keep using it while new connections see the replacement.
	a.snapshot.Store(snap)
	return vault.SnapshotResult{Version: snap.Version()}, nil
}

func snapshotsEqual(a, b *vault.Snapshot) bool {
	if a == b {
		return true
	}
	if a == nil || b == nil || a.Version() != b.Version() {
		return false
	}
	ca := a.Credentials()
	cb := b.Credentials()
	if len(ca) != len(cb) {
		return false
	}
	for i := range ca {
		if ca[i].Name != cb[i].Name ||
			ca[i].Secret != cb[i].Secret ||
			ca[i].Dummy != cb[i].Dummy ||
			ca[i].ApplyToHTTP != cb[i].ApplyToHTTP ||
			!slices.Equal(ca[i].Hosts, cb[i].Hosts) ||
			!slices.Equal(ca[i].PathPrefixes, cb[i].PathPrefixes) ||
			!slices.Equal(ca[i].Placements, cb[i].Placements) {
			return false
		}
	}
	return true
}

func (a *vaultApp) handleHostsClear(params vault.HostsClearParams) error {
	a.mu.Lock()
	initialized := a.initialized
	reporter := a.reporter
	a.mu.Unlock()
	if !initialized || reporter == nil {
		return &vault.RPCError{Code: vault.CodeInternal, Message: "vault 尚未初始化"}
	}
	reporter.ClearToGeneration(params.AuditGeneration)
	return nil
}

func (a *vaultApp) handleCloseIdleConnections(params vault.CloseIdleConnectionsParams) error {
	if params.Hosts == nil {
		return &vault.RPCError{Code: vault.CodeInvalidParams, Message: "缺少 hosts 数组"}
	}
	a.mu.Lock()
	initialized := a.initialized
	server := a.server
	a.mu.Unlock()
	if !initialized || server == nil {
		return &vault.RPCError{Code: vault.CodeInternal, Message: "vault 尚未初始化"}
	}
	hosts := make([]string, 0, len(params.Hosts))
	for _, host := range params.Hosts {
		normalized, err := vault.NormalizeHost(host)
		if err != nil || normalized != host {
			return &vault.RPCError{Code: vault.CodeInvalidParams, Message: "主机名不合法或未规范化"}
		}
		hosts = append(hosts, normalized)
	}
	if len(hosts) == 0 {
		server.CloseIdleConnections()
	} else {
		server.CloseIdleConnectionsForHosts(hosts)
	}
	return nil
}

func (a *vaultApp) acceptLoop(ln net.Listener) {
	defer a.wg.Done()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if a.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			a.logger.Printf("接受连接失败（%s）：%v", ln.Addr(), err)
			timer := time.NewTimer(acceptRetryBackoff)
			select {
			case <-timer.C:
			case <-a.ctx.Done():
				timer.Stop()
				return
			}
			continue
		}
		a.wg.Add(1)
		go a.handleConnection(conn)
	}
}

func (a *vaultApp) handleConnection(client net.Conn) {
	defer a.wg.Done()
	orig, err := netfilter.OriginalDst(client)
	if err != nil {
		_ = client.Close()
		return
	}
	a.mu.Lock()
	_, allowed := a.interceptPorts[orig.Port()]
	server := a.server
	a.mu.Unlock()
	if !allowed || server == nil {
		_ = client.Close()
		return
	}
	local, err := netfilter.IsLocalAddr(orig.Addr())
	if err != nil || local {
		_ = client.Close()
		return
	}
	if err := server.ServeConn(a.ctx, client, orig); err != nil && !errors.Is(err, context.Canceled) {
		// The error may describe client-controlled bytes (host, SNI); log only
		// the connection-level failure without request content (VAULT_DESIGN 6.5).
		a.logger.Printf("代理连接处理失败")
	}
}

func (a *vaultApp) shutdown() error {
	a.shutdownOnce.Do(func() {
		a.cancel()
		a.connMu.Lock()
		conn := a.conn
		a.conn = nil
		a.connMu.Unlock()
		if conn != nil {
			_ = conn.Close()
		}
		a.mu.Lock()
		a.closed = true
		a.initialized = false
		listeners := a.listeners
		a.listeners = nil
		server := a.server
		a.server = nil
		reporter := a.reporter
		a.reporter = nil
		a.interceptPorts = nil
		a.mu.Unlock()
		closeListeners(listeners)
		if server != nil {
			server.CloseIdleConnections()
		}
		if reporter != nil {
			_ = reporter.Close()
		}
		done := make(chan struct{})
		go func() {
			a.wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(vaultShutdownWait):
		}
	})
	return nil
}

func closeListeners(listeners []net.Listener) {
	for _, ln := range listeners {
		if ln != nil {
			_ = ln.Close()
		}
	}
}
