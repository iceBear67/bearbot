package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/sourcegraph/jsonrpc2"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/wire"
)

const (
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeApp            = -32000

	StartTimeout   = 60 * time.Second
	RequestTimeout = 30 * time.Second
	DrainTimeout   = 60 * time.Second
	StableAfter    = 60 * time.Second
	minBackoff     = time.Second
	maxBackoff     = 60 * time.Second
)

type CtlError struct {
	Code    int64
	Message string
}

func (e *CtlError) Error() string { return e.Message }

type Handler interface {
	HandleCtl(ctx context.Context, method string, params json.RawMessage) (any, error)
}

type Options struct {
	Paths         layout.Paths
	Users         *layout.Users
	Config        *config.Config
	Logger        *slog.Logger
	Console       bool
	Stdin, Stdout *os.File
	OnCrashLimit  func(reason, report string)
}

type Info struct {
	PID             *int
	StartedAt       *time.Time
	Connected       bool
	ConnectedAt     *time.Time
	Starts, Crashes int
}

type notice struct {
	id   uint64
	text string
}

type wakers struct{ state, notify chan struct{} }

type Supervisor struct {
	o       Options
	node    string
	log     *slog.Logger
	glog    *proc.LogWriter
	handler Handler
	onNotif func(method string, params json.RawMessage)
	stateFn func() (wire.AgentState, *string)
	baseCtx context.Context

	mu                   sync.Mutex
	conn                 *jsonrpc2.Conn
	connectedAt          time.Time
	connectedCh          chan struct{}
	wake                 *wakers
	process              *proc.Process
	queue                []notice
	nextNotice           uint64
	starts, crashes      int
	stateVersion, nextID atomic.Uint64

	stopOnce     sync.Once
	stopCh, done chan struct{}
}

func New(o Options) (*Supervisor, error) {
	node, err := exec.LookPath("node")
	if err != nil {
		return nil, fmt.Errorf("找不到 node 命令：%w", err)
	}
	g := &Supervisor{
		o:           o,
		node:        node,
		log:         o.Logger,
		glog:        proc.NewLogWriter(o.Paths.GatewayLog, 500),
		connectedCh: make(chan struct{}),
		stopCh:      make(chan struct{}),
		done:        make(chan struct{}),
	}
	g.stateVersion.Store(1)
	return g, nil
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func waitChan[T any](ch <-chan T, done <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	case <-done:
		return false
	}
}

func (g *Supervisor) SetHandler(h Handler) { g.handler = h }
func (g *Supervisor) SetNotificationHandler(fn func(method string, params json.RawMessage)) {
	g.onNotif = fn
}
func (g *Supervisor) SetStateSource(fn func() (wire.AgentState, *string)) { g.stateFn = fn }
func (g *Supervisor) Log() *proc.LogWriter                                { return g.glog }

func (g *Supervisor) Notify(text string) {
	g.mu.Lock()
	g.nextNotice++
	g.queue = append(g.queue, notice{id: g.nextNotice, text: text})
	w := g.wake
	g.mu.Unlock()
	if w != nil {
		signal(w.notify)
	}
}

func (g *Supervisor) AgentStateChanged() {
	g.stateVersion.Add(1)
	g.mu.Lock()
	w := g.wake
	g.mu.Unlock()
	if w != nil {
		signal(w.state)
	}
}

func (g *Supervisor) WaitConnected(ctx context.Context) error {
	for {
		g.mu.Lock()
		conn, ch := g.conn, g.connectedCh
		g.mu.Unlock()
		if conn != nil {
			return nil
		}
		if !waitChan(ch, ctx.Done()) {
			return ctx.Err()
		}
	}
}

func (g *Supervisor) Info() Info {
	g.mu.Lock()
	defer g.mu.Unlock()
	info := Info{Connected: g.conn != nil, Starts: g.starts, Crashes: g.crashes}
	if g.process != nil && !g.process.Exited() {
		pid, started := g.process.PID(), g.process.StartedAt
		info.PID, info.StartedAt = &pid, &started
	}
	if g.conn != nil {
		t := g.connectedAt
		info.ConnectedAt = &t
	}
	return info
}

func (g *Supervisor) currentConn() *jsonrpc2.Conn {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.conn
}

var (
	ErrNotConnected = errors.New("gateway 没有连接，请稍后再试")
	errStopping     = errors.New("bearbotd 正在关闭")
)

func (g *Supervisor) call(ctx context.Context, conn *jsonrpc2.Conn, method string, params, result any) error {
	id := jsonrpc2.ID{Str: "d" + strconv.FormatUint(g.nextID.Add(1), 10), IsString: true}
	err := conn.Call(ctx, method, params, result, jsonrpc2.PickID(id))
	if rpcErr, ok := errors.AsType[*jsonrpc2.Error](err); ok {
		return &CtlError{Code: rpcErr.Code, Message: rpcErr.Message}
	}
	return err
}

func (g *Supervisor) callTimeout(ctx context.Context, conn *jsonrpc2.Conn, timeout time.Duration, method string, params, result any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return g.call(ctx, conn, method, params, result)
}

func (g *Supervisor) Call(ctx context.Context, method string, params, result any) error {
	conn := g.currentConn()
	if conn == nil {
		return ErrNotConnected
	}
	if err := g.callTimeout(ctx, conn, RequestTimeout, method, params, result); err != nil {
		if _, ok := errors.AsType[*CtlError](err); ok {
			return err
		}
		return fmt.Errorf("gateway 没有回应 %s：%w", method, err)
	}
	return nil
}

func (g *Supervisor) Drain(ctx context.Context) error {
	conn := g.currentConn()
	if conn == nil {
		g.log.Warn("gateway not connected, drain skipped")
		return nil
	}
	if err := g.callTimeout(ctx, conn, DrainTimeout, "drain", struct{}{}, nil); err != nil {
		return fmt.Errorf("gateway drain 失败：%w", err)
	}
	g.log.Info("gateway drained")
	return nil
}

func (g *Supervisor) Run(ctx context.Context) {
	defer close(g.done)
	g.baseCtx = ctx
	backoff, hooked := minBackoff, false
	for {
		p, err := g.start()
		if errors.Is(err, errStopping) {
			return
		}
		stable := false
		if err != nil {
			g.log.Error("gateway did not start", "err", err)
		} else {
			stable = g.serve(p)
			if g.stopping() {
				return
			}
			g.log.Error("gateway exited unexpectedly", "pid", p.PID(), "exit", p.Exit().String(), "stable", stable)
		}
		g.mu.Lock()
		if stable {
			g.crashes = 0
			backoff, hooked = minBackoff, false
		}
		g.crashes++
		crashes := g.crashes
		g.mu.Unlock()
		if crashes > g.o.Config.Gateway.CrashLimit {
			backoff = maxBackoff
			if !hooked {
				hooked = true
				reason := fmt.Sprintf("gateway 连续意外退出 %d 次，超过 [gateway] crash_limit（%d），之后每 %s 重启一次", crashes, g.o.Config.Gateway.CrashLimit, maxBackoff)
				g.log.Error("gateway crash limit exceeded", "crashes", crashes)
				lines, lerr := proc.TailFile(g.o.Paths.GatewayLog, 50)
				if lerr != nil {
					g.log.Error("read gateway.log", "err", lerr)
				}
				if g.o.OnCrashLimit != nil {
					g.o.OnCrashLimit(reason, strings.Join(lines, "\n"))
				}
				g.Notify(reason + "。gateway 恢复连接后收到这条通知；详情见 gateway.log。")
			}
		}
		t := time.NewTimer(backoff)
		if !waitChan(t.C, g.stopCh) {
			t.Stop()
			return
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func (g *Supervisor) stopping() bool {
	select {
	case <-g.stopCh:
		return true
	default:
		return false
	}
}

func (g *Supervisor) start() (*proc.Process, error) {
	o := g.o
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.stopping() {
		return nil, errStopping
	}
	var extra []*os.File
	if o.Console {
		extra = []*os.File{o.Stdin, o.Stdout}
	}
	fmt.Fprintf(g.glog, "=== gateway 启动于 %s ===\n", time.Now().Format(time.RFC3339))
	p, err := proc.Start(proc.Spec{
		Path:           g.node,
		Args:           o.Paths.GatewayArgs(),
		Env:            o.Paths.GatewayEnv(o.Config),
		Dir:            o.Paths.GatewayCwd(),
		Credential:     o.Users.Credential(o.Users.Gateway),
		ExtraFiles:     extra,
		Stdout:         g.glog,
		StderrToStdout: true,
	})
	if err != nil {
		return nil, err
	}
	g.process = p
	g.starts++
	g.log.Info("gateway started", "pid", p.PID(), "console", o.Console)
	return p, nil
}

func (g *Supervisor) serve(p *proc.Process) (stable bool) {
	for {
		conn, err := g.connect(p, time.Now().Add(StartTimeout))
		if err != nil {
			if !p.Exited() && !g.stopping() {
				g.log.Error("gateway-ctl.sock not usable, killing the gateway", "err", err)
				if kerr := p.KillTree(); kerr != nil {
					g.log.Error("kill gateway", "err", kerr)
				}
			}
			<-p.Done()
			return stable
		}
		connectedAt := time.Now()
		waitChan(p.Done(), conn.DisconnectNotify())
		g.disconnected(conn)
		if time.Since(connectedAt) >= StableAfter {
			stable = true
		}
		if p.Exited() || g.stopping() {
			<-p.Done()
			return stable
		}
		g.log.Warn("gateway-ctl.sock connection lost while the gateway runs, reconnecting")
	}
}

// connect dials gateway-ctl.sock and completes hello within deadline, retrying when the peer drops a reconnect race.
func (g *Supervisor) connect(p *proc.Process, deadline time.Time) (*jsonrpc2.Conn, error) {
	for {
		if time.Until(deadline) <= 0 {
			return nil, fmt.Errorf("gateway 在 %s 内没有完成 hello", StartTimeout)
		}
		nc, err := g.dial(p, deadline)
		if err != nil {
			return nil, err
		}
		rem := min(RequestTimeout, time.Until(deadline))
		if rem <= 0 {
			nc.Close()
			return nil, fmt.Errorf("gateway 在 %s 内没有完成 hello", StartTimeout)
		}
		conn := jsonrpc2.NewConn(context.Background(), jsonrpc2.NewPlainObjectStream(nc), jsonrpc2.AsyncHandler((*rpcHandler)(g)), jsonrpc2.SetLogger(slogPrintf{g.log}))
		if err = g.callTimeout(context.Background(), conn, rem, "hello", struct{}{}, nil); err == nil {
			w := &wakers{state: make(chan struct{}, 1), notify: make(chan struct{}, 1)}
			g.mu.Lock()
			g.conn, g.wake, g.connectedAt = conn, w, time.Now()
			close(g.connectedCh)
			g.mu.Unlock()
			g.log.Info("gateway-ctl.sock connected", "pid", p.PID())
			firstState := make(chan struct{})
			go g.stateSender(conn, w, firstState)
			go g.notifySender(conn, w, firstState)
			return conn, nil
		}
		conn.Close()
		if !errors.Is(err, jsonrpc2.ErrClosed) && !errors.Is(err, io.EOF) && !errors.Is(err, syscall.EPIPE) && !errors.Is(err, syscall.ECONNRESET) {
			return nil, fmt.Errorf("gateway 没有回应 hello：%w", err)
		}
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("gateway 在 %s 内一直关闭新的 gateway-ctl.sock 连接：%w", StartTimeout, err)
		}
		g.log.Info("gateway closed the new gateway-ctl.sock connection before hello, dialing again", "err", err)
		if err := g.pause(p); err != nil {
			return nil, err
		}
	}
}

func (g *Supervisor) dial(p *proc.Process, deadline time.Time) (net.Conn, error) {
	for {
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("%s 在 %s 内没有接受连接", g.o.Paths.GatewayCtlSock, StartTimeout)
		}
		c, err := net.Dial("unix", g.o.Paths.GatewayCtlSock)
		if err == nil {
			if time.Now().Before(deadline) {
				return c, nil
			}
			c.Close()
			continue
		}
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("%s 在 %s 内没有接受连接：%w", g.o.Paths.GatewayCtlSock, StartTimeout, err)
		}
		if err := g.pause(p); err != nil {
			return nil, err
		}
	}
}

func (g *Supervisor) pause(p *proc.Process) error {
	t := time.NewTimer(100 * time.Millisecond)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-p.Done():
		return fmt.Errorf("gateway 在接受 gateway-ctl.sock 连接之前退出（%s）", p.Exit())
	case <-g.stopCh:
		return errStopping
	}
}

func (g *Supervisor) disconnected(conn *jsonrpc2.Conn) {
	conn.Close()
	g.mu.Lock()
	if g.conn == conn {
		g.conn, g.wake, g.connectedCh = nil, nil, make(chan struct{})
	}
	g.mu.Unlock()
	g.log.Info("gateway-ctl.sock disconnected")
}

func (g *Supervisor) stateSender(conn *jsonrpc2.Conn, w *wakers, firstState chan struct{}) {
	for sent := uint64(0); ; {
		if version := g.stateVersion.Load(); version != sent {
			st, reason := g.stateFn()
			err := g.callTimeout(context.Background(), conn, RequestTimeout, "agent.state", map[string]any{"state": st, "reason": reason}, nil)
			if !g.handleSendErr(conn, "agent.state", err) {
				return
			}
			if firstState != nil {
				close(firstState)
				firstState = nil
			}
			sent = version
			continue
		}
		if !waitChan(w.state, conn.DisconnectNotify()) {
			return
		}
	}
}

func (g *Supervisor) notifySender(conn *jsonrpc2.Conn, w *wakers, firstState <-chan struct{}) {
	if !waitChan(firstState, conn.DisconnectNotify()) {
		return
	}
	for {
		g.mu.Lock()
		pending := len(g.queue) > 0
		var head notice
		if pending {
			head = g.queue[0]
		}
		g.mu.Unlock()
		if !pending {
			if !waitChan(w.notify, conn.DisconnectNotify()) {
				return
			}
			continue
		}
		if !g.handleSendErr(conn, "notify", g.call(context.Background(), conn, "notify", map[string]any{"text": head.text}, nil)) {
			return
		}
		g.mu.Lock()
		if len(g.queue) > 0 && g.queue[0].id == head.id {
			g.queue = g.queue[1:]
		}
		g.mu.Unlock()
	}
}

func (g *Supervisor) handleSendErr(conn *jsonrpc2.Conn, method string, err error) bool {
	if err == nil {
		return true
	}
	if ce, ok := errors.AsType[*CtlError](err); ok {
		g.log.Error("gateway rejected a request", "method", method, "code", ce.Code, "message", ce.Message)
		return true
	}
	g.log.Warn("request to the gateway failed, closing the connection", "method", method, "err", err)
	conn.Close()
	return false
}

func (g *Supervisor) Stop(grace time.Duration) error {
	g.mu.Lock()
	g.stopOnce.Do(func() { close(g.stopCh) })
	p := g.process
	g.mu.Unlock()
	var err error
	if p != nil && !p.Exited() {
		err = p.Terminate(grace)
	}
	<-g.done
	return errors.Join(err, g.glog.Close())
}

type rpcHandler Supervisor

func (h *rpcHandler) Handle(_ context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	g := (*Supervisor)(h)
	var params json.RawMessage
	if req.Params != nil {
		params = *req.Params
	}
	if req.Notif {
		if g.onNotif != nil {
			g.onNotif(req.Method, params)
			return
		}
		g.log.Warn("notification on gateway-ctl.sock ignored", "method", req.Method)
		return
	}
	g.log.Info("gateway request", "method", req.Method, "id", req.ID.String())
	result, err := g.handler.HandleCtl(g.baseCtx, req.Method, params)
	ctx := context.Background()
	var replyErr error
	if err != nil {
		code, msg := int64(CodeApp), err.Error()
		if ce, ok := errors.AsType[*CtlError](err); ok {
			code, msg = ce.Code, ce.Message
		}
		g.log.Info("gateway request failed", "method", req.Method, "code", code, "message", msg)
		replyErr = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{Code: code, Message: msg})
	} else {
		replyErr = conn.Reply(ctx, req.ID, result)
	}
	if replyErr != nil {
		g.log.Warn("answer to the gateway lost", "method", req.Method, "err", replyErr)
	}
}

type slogPrintf struct{ log *slog.Logger }

func (l slogPrintf) Printf(format string, v ...any) { l.log.Warn(fmt.Sprintf(format, v...)) }
