package main

import (
	"context"
	"encoding/json"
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
	if err := unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{Cur: 0, Max: 0}); err != nil {
		return fmt.Errorf("设置 core dump 限制失败：%w", err)
	}
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return fmt.Errorf("设置 PR_SET_DUMPABLE 失败：%w", err)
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

func attachControlConn(app *vaultApp, nc net.Conn, logger *log.Logger) *jsonrpc2.Conn {
	conn := jsonrpc2.NewConn(app.ctx, jsonrpc2.NewPlainObjectStream(nc),
		jsonrpc2.AsyncHandler(app), jsonrpc2.SetLogger(logger))
	app.connMu.Lock()
	app.conn = conn
	app.connMu.Unlock()
	return conn
}

func invalidParamsErr(msg string) error {
	return &vault.RPCError{Code: vault.CodeInvalidParams, Message: msg}
}
func internalRPCErr(msg string) error { return &vault.RPCError{Code: vault.CodeInternal, Message: msg} }

func dispatchRPC[P any](raw *json.RawMessage, fn func(P) (any, error)) (any, error) {
	var params P
	if err := vault.DecodeParams(raw, &params); err != nil {
		return nil, invalidParamsErr(err.Error())
	}
	return fn(params)
}

func dispatchAckRPC[P any](raw *json.RawMessage, fn func(P) error) (any, error) {
	return dispatchRPC(raw, func(p P) (any, error) {
		if err := fn(p); err != nil {
			return nil, err
		}
		return vault.AckResult{OK: true}, nil
	})
}

type vaultApp struct {
	ctx    context.Context
	cancel context.CancelFunc
	logger *log.Logger

	connMu, initMu, snapMu, mu sync.Mutex
	conn                       *jsonrpc2.Conn
	closed, initialized        bool
	server                     *proto.Server
	reporter                   *vault.AuditReporter
	interceptPorts             map[uint16]struct{}
	listeners                  []net.Listener
	snapshot                   atomic.Pointer[vault.Snapshot]

	wg           sync.WaitGroup
	shutdownOnce sync.Once
}

func newVaultApp(parent context.Context, logger *log.Logger) *vaultApp {
	ctx, cancel := context.WithCancel(parent)
	return &vaultApp{ctx: ctx, cancel: cancel, logger: logger}
}

func (a *vaultApp) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	vault.ReplyRPC(ctx, conn, req, a.dispatch, func(method string, err error) {
		if err == nil {
			a.logger.Printf("忽略控制通知 %s", method)
		} else {
			a.logger.Printf("回复 %s 失败：%v", method, err)
		}
	})
}

func (a *vaultApp) dispatch(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) (any, error) {
	switch req.Method {
	case vault.MethodInit:
		return dispatchRPC(req.Params, func(p vault.InitParams) (any, error) { return a.handleInit(ctx, conn, p) })
	case vault.MethodSnapshotUpdate:
		return dispatchRPC(req.Params, func(p vault.SnapshotUpdateParams) (any, error) { return a.handleSnapshotUpdate(p) })
	case vault.MethodHostsClear:
		return dispatchAckRPC(req.Params, a.handleHostsClear)
	case vault.MethodCloseIdleConnections:
		return dispatchAckRPC(req.Params, a.handleCloseIdleConnections)
	default:
		return nil, &vault.RPCError{Code: vault.CodeMethodNotFound, Message: "Method not found: " + req.Method}
	}
}

func listenLoopback(port int, ipv6 bool) ([]net.Listener, error) {
	v4, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
	if err != nil {
		return nil, internalRPCErr(fmt.Sprintf("监听 127.0.0.1:%d 失败：%v", port, err))
	}
	listeners := []net.Listener{v4}
	if ipv6 {
		v6, err := net.ListenTCP("tcp6", &net.TCPAddr{IP: net.IPv6loopback, Port: port})
		if err != nil {
			_ = v4.Close()
			return nil, internalRPCErr(fmt.Sprintf("监听 [::1]:%d 失败：%v", port, err))
		}
		listeners = append(listeners, v6)
	}
	return listeners, nil
}

func (a *vaultApp) handleInit(ctx context.Context, conn *jsonrpc2.Conn, params vault.InitParams) (vault.SnapshotResult, error) {
	if err := params.Validate(); err != nil {
		return vault.SnapshotResult{}, invalidParamsErr(err.Error())
	}
	if err := proto.ValidateUpstreamProxy(params.UpstreamProxy); err != nil {
		return vault.SnapshotResult{}, invalidParamsErr(err.Error())
	}
	if params.ListenPort != config.VaultListenPort {
		return vault.SnapshotResult{}, invalidParamsErr(
			fmt.Sprintf("vault 监听端口必须为 %d，收到 %d", config.VaultListenPort, params.ListenPort))
	}
	ca, err := proto.ParseCA([]byte(params.CACertPEM), []byte(params.CAKeyPEM))
	if err != nil {
		return vault.SnapshotResult{}, invalidParamsErr(err.Error())
	}
	snap, err := vault.NewSnapshot(params.Snapshot.Version, params.Snapshot.Credentials)
	if err != nil {
		return vault.SnapshotResult{}, invalidParamsErr(err.Error())
	}

	a.initMu.Lock()
	defer a.initMu.Unlock()
	a.mu.Lock()
	closed, initialized := a.closed, a.initialized
	a.mu.Unlock()
	if closed {
		return vault.SnapshotResult{}, internalRPCErr("vault 正在关闭")
	}
	if initialized {
		return vault.SnapshotResult{}, invalidParamsErr("vault 已经初始化")
	}

	var listeners []net.Listener
	var reporter *vault.AuditReporter
	committed := false
	defer func() {
		if committed {
			return
		}
		a.mu.Lock()
		if a.reporter == reporter {
			a.reporter = nil
		}
		if len(a.listeners) == len(listeners) {
			a.listeners = nil
		}
		a.server, a.interceptPorts, a.initialized = nil, nil, false
		a.snapshot.Store(nil)
		a.mu.Unlock()
		closeListeners(listeners)
		if reporter != nil {
			_ = reporter.Close()
		}
	}()

	if listeners, err = listenLoopback(params.ListenPort, params.IPv6Available); err != nil {
		return vault.SnapshotResult{}, err
	}
	ports := make(map[uint16]struct{}, len(params.InterceptTCPPorts))
	for _, port := range params.InterceptTCPPorts {
		ports[uint16(port)] = struct{}{}
	}
	reporter, err = vault.NewAuditReporter(vault.AuditReporterOptions{
		InitialGeneration: params.AuditGeneration,
		ReportWithGeneration: func(rctx context.Context, events []vault.AuditEvent, generation uint64) error {
			return vault.SendAuditReportWithGeneration(rctx, conn, events, generation)
		},
	})
	if err != nil {
		return vault.SnapshotResult{}, internalRPCErr(err.Error())
	}
	server, err := proto.NewServer(proto.Options{
		Snapshot: func() *vault.Snapshot { return a.snapshot.Load() },
		CA:       ca, Audit: reporter.Observe, UpstreamProxy: params.UpstreamProxy,
	})
	if err != nil {
		return vault.SnapshotResult{}, internalRPCErr(err.Error())
	}

	a.snapMu.Lock()
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		a.snapMu.Unlock()
		return vault.SnapshotResult{}, internalRPCErr("vault 正在关闭")
	}
	a.snapshot.Store(snap)
	a.server, a.reporter, a.interceptPorts, a.listeners = server, reporter, ports, listeners
	a.mu.Unlock()
	a.snapMu.Unlock()

	readyCtx, cancel := context.WithTimeout(ctx, vaultReadyTimeout)
	defer cancel()
	if err := vault.CallAck(readyCtx, conn, vault.MethodReady, vault.ReadyParams{
		Version: snap.Version(), ListenPort: params.ListenPort, IPv6Available: params.IPv6Available,
	}, "向 daemon 报告就绪失败", "daemon 未确认就绪"); err != nil {
		return vault.SnapshotResult{}, internalRPCErr(err.Error())
	}

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return vault.SnapshotResult{}, internalRPCErr("vault 正在关闭")
	}
	a.initialized = true
	a.wg.Add(len(listeners))
	for _, ln := range listeners {
		go a.acceptLoop(ln)
	}
	a.mu.Unlock()
	committed = true
	return vault.SnapshotResult{Version: snap.Version()}, nil
}

func (a *vaultApp) handleSnapshotUpdate(params vault.SnapshotUpdateParams) (vault.SnapshotResult, error) {
	if params.Snapshot.Credentials == nil {
		return vault.SnapshotResult{}, invalidParamsErr("缺少凭据列表")
	}
	a.mu.Lock()
	initialized := a.initialized
	a.mu.Unlock()
	if !initialized {
		return vault.SnapshotResult{}, internalRPCErr("vault 尚未初始化")
	}
	snap, err := vault.NewSnapshot(params.Snapshot.Version, params.Snapshot.Credentials)
	if err != nil {
		return vault.SnapshotResult{}, invalidParamsErr(err.Error())
	}
	a.snapMu.Lock()
	defer a.snapMu.Unlock()
	a.mu.Lock()
	stillInitialized := a.initialized && !a.closed
	a.mu.Unlock()
	if !stillInitialized {
		return vault.SnapshotResult{}, internalRPCErr("vault 尚未初始化")
	}
	if cur := a.snapshot.Load(); cur != nil {
		switch {
		case snap.Version() < cur.Version():
			return vault.SnapshotResult{}, invalidParamsErr(
				fmt.Sprintf("快照版本 %d 已过期，当前版本为 %d", snap.Version(), cur.Version()))
		case snap.Version() == cur.Version():
			if !snapshotsEqual(cur, snap) {
				return vault.SnapshotResult{}, invalidParamsErr(
					fmt.Sprintf("快照版本 %d 内容与当前快照不一致", snap.Version()))
			}
			return vault.SnapshotResult{Version: cur.Version()}, nil
		}
	}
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
	return slices.EqualFunc(a.Credentials(), b.Credentials(), func(x, y vault.Credential) bool {
		return x.Name == y.Name && x.Secret == y.Secret && x.Dummy == y.Dummy && x.ApplyToHTTP == y.ApplyToHTTP &&
			slices.Equal(x.Hosts, y.Hosts) && slices.Equal(x.PathPrefixes, y.PathPrefixes) && slices.Equal(x.Placements, y.Placements)
	})
}

func (a *vaultApp) handleHostsClear(params vault.HostsClearParams) error {
	a.mu.Lock()
	initialized, reporter := a.initialized, a.reporter
	a.mu.Unlock()
	if !initialized || reporter == nil {
		return internalRPCErr("vault 尚未初始化")
	}
	reporter.ClearToGeneration(params.AuditGeneration)
	return nil
}

func (a *vaultApp) handleCloseIdleConnections(params vault.CloseIdleConnectionsParams) error {
	if params.Hosts == nil {
		return invalidParamsErr("缺少 hosts 数组")
	}
	a.mu.Lock()
	initialized, server := a.initialized, a.server
	a.mu.Unlock()
	if !initialized || server == nil {
		return internalRPCErr("vault 尚未初始化")
	}
	hosts := make([]string, 0, len(params.Hosts))
	for _, host := range params.Hosts {
		normalized, err := vault.NormalizeHost(host)
		if err != nil || normalized != host {
			return invalidParamsErr("主机名不合法或未规范化")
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
	if local, err := netfilter.IsLocalAddr(orig.Addr()); err != nil || local {
		_ = client.Close()
		return
	}
	if err := server.ServeConn(a.ctx, client, orig); err != nil && !errors.Is(err, context.Canceled) {
		a.logger.Printf("代理连接处理失败（%s）：%v", orig, err)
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
		a.closed, a.initialized = true, false
		listeners, server, reporter := a.listeners, a.server, a.reporter
		a.listeners, a.server, a.reporter, a.interceptPorts = nil, nil, nil, nil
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
