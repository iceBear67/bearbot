package vault

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/sourcegraph/jsonrpc2"
	"golang.org/x/sys/unix"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/vault/netfilter"
)

const (
	vaultStartTimeout       = 30 * time.Second
	vaultControlCallTimeout = 5 * time.Second
	vaultBackoffInitial     = time.Second
	vaultBackoffMax         = 60 * time.Second
	vaultStableAfter        = 60 * time.Second
	vaultSyncRetryInitial   = time.Second
	vaultSyncRetryMax       = 60 * time.Second
	vaultLogRingLines       = 500
	updateCACommandTimeout  = 60 * time.Second
)

var errRuntimeStopping = errors.New("bearbotd 正在停止凭据库运行时")

type RuntimeOptions struct {
	Paths      layout.Paths
	Users      *layout.Users
	Config     *config.Config
	Logger     *slog.Logger
	GenerateCA func() (certPEM, keyPEM []byte, err error)
}

type RuntimeInfo struct {
	Enabled   bool       `json:"enabled"`
	Running   bool       `json:"running"`
	Ready     bool       `json:"ready"`
	Connected bool       `json:"connected"`
	PID       *int       `json:"pid,omitempty"`
	StartedAt *time.Time `json:"startedAt,omitempty"`
	Starts    int        `json:"starts"`
	Restarts  int        `json:"restarts"`
	LastExit  string     `json:"lastExit,omitempty"`
}

type acceptedConn struct {
	nc  *net.UnixConn
	pid int
}

type controlConn struct {
	conn        *jsonrpc2.Conn
	readyCh     chan struct{}
	ready       bool
	readyParams ReadyParams
}

type Runtime struct {
	paths layout.Paths
	users *layout.Users
	cfg   *config.Config
	log   *slog.Logger
	genCA func() ([]byte, []byte, error)
	vlog  *proc.LogWriter

	mu                                                                sync.Mutex
	startCalled, started, stopped, ready                              bool
	ipv6Available, tableInstalled, trustWritten                       bool
	starts, restarts                                                  int
	lastExit                                                          string
	readyAt                                                           time.Time
	process                                                           *proc.Process
	active                                                            *controlConn
	manager                                                           *Manager
	confirmedSnap                                                     *Snapshot
	endpoint                                                          *controlEndpoint
	auditObserver                                                     func()
	ctlLn                                                             *net.UnixListener
	caCertPEM, caKeyPEM                                               []byte
	ctx                                                               context.Context
	cancel                                                            context.CancelFunc
	accepted                                                          chan acceptedConn
	acceptDone, supervisorDone, resyncDone, pushSem, resyncCh, stopCh chan struct{}
	stopOnce                                                          sync.Once
	stopErr                                                           error
}

func NewRuntime(opts RuntimeOptions) (*Runtime, error) {
	switch {
	case opts.Paths.Root == "" || opts.Paths.VaultLog == "":
		return nil, errors.New("凭据库运行时的路径配置不完整")
	case opts.Users == nil:
		return nil, errors.New("凭据库运行时缺少用户信息")
	case opts.Config == nil:
		return nil, errors.New("凭据库运行时缺少配置")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Runtime{
		paths: opts.Paths, users: opts.Users, cfg: opts.Config, log: opts.Logger, genCA: opts.GenerateCA,
		vlog:     proc.NewLogWriter(opts.Paths.VaultLog, vaultLogRingLines),
		accepted: make(chan acceptedConn, 4),
		pushSem:  make(chan struct{}, 1),
		resyncCh: make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
	}, nil
}

func (r *Runtime) Enabled() bool        { return r.cfg.Vault.Enabled }
func (r *Runtime) Log() *proc.LogWriter { return r.vlog }
func (r *Runtime) SetAuditObserver(fn func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.auditObserver = fn
}
func (r *Runtime) notifyAuditChange() {
	r.mu.Lock()
	fn := r.auditObserver
	r.mu.Unlock()
	if fn != nil {
		fn()
	}
}
func (r *Runtime) Manager() *Manager {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.manager
}

func (r *Runtime) Info() RuntimeInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	info := RuntimeInfo{
		Enabled: r.cfg.Vault.Enabled, Ready: r.ready, Connected: r.active != nil && r.ready,
		Starts: r.starts, Restarts: r.restarts, LastExit: r.lastExit,
	}
	if r.process != nil && !r.process.Exited() {
		pid, started := r.process.PID(), r.process.StartedAt
		info.Running, info.PID, info.StartedAt = true, &pid, &started
	}
	return info
}

func (r *Runtime) CleanupDisabled() error {
	if r.cfg.Vault.Enabled {
		return errors.New("凭据库已启用，不能执行禁用模式清理")
	}
	return CleanupDisabled(r.paths, r.users)
}

func CleanupDisabled(paths layout.Paths, users *layout.Users) error {
	if users == nil {
		return errors.New("缺少用户信息")
	}
	if users.Rootless || os.Geteuid() != 0 {
		return nil
	}
	removed, err := removeTrustFiles(paths)
	if err != nil {
		return err
	}
	if removed {
		if err := runUpdateCACertificatesCommand(paths, true); err != nil {
			return err
		}
	}
	if ok, err := hasEffectiveCapability(unix.CAP_NET_ADMIN); err != nil {
		return err
	} else if ok {
		if err := netfilter.Remove(); err != nil {
			return fmt.Errorf("删除残留的 nftables 表失败：%w", err)
		}
	}
	return nil
}

func (r *Runtime) launch(slot *chan struct{}, fn func()) {
	done := make(chan struct{})
	r.mu.Lock()
	*slot = done
	r.mu.Unlock()
	go func() {
		defer close(done)
		fn()
	}()
}

func checkIPv6Unchanged(want bool, changedMsg string) error {
	now, err := netfilter.IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	if now != want {
		return errors.New(changedMsg)
	}
	return nil
}

func (r *Runtime) validateStartPrereqs() error {
	if err := r.users.ValidateVault(); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("凭据库需要以 root 身份运行")
	}
	if ok, err := hasEffectiveCapability(unix.CAP_NET_ADMIN); err != nil {
		return err
	} else if !ok {
		return errors.New("凭据库需要 CAP_NET_ADMIN 权限（容器需以 --cap-add NET_ADMIN 启动）")
	}
	if r.genCA == nil {
		return errors.New("缺少根 CA 生成函数")
	}
	binInfo, err := os.Stat(r.paths.VaultBin)
	if err != nil {
		return fmt.Errorf("找不到 bearbot-vault 可执行文件 %s：%w", r.paths.VaultBin, err)
	}
	if !binInfo.Mode().IsRegular() || binInfo.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s 不是可执行的 bearbot-vault 文件", r.paths.VaultBin)
	}
	return nil
}

func (r *Runtime) installNetfilter(ipv6 bool) error {
	if err := checkIPv6Unchanged(ipv6, "vault 启动期间 IPv6 可用状态发生变化"); err != nil {
		return err
	}
	if err := netfilter.Install(netfilter.Config{
		SkUID:             r.users.Bearbot.UID,
		InterceptTCPPorts: append([]int{}, r.cfg.Vault.InterceptTCPPorts...),
		BlockUDPPorts:     append([]int{}, r.cfg.Vault.BlockUDPPorts...),
		ListenPort:        config.VaultListenPort,
	}); err != nil {
		return fmt.Errorf("安装 nftables 表失败：%w", err)
	}
	r.mu.Lock()
	r.tableInstalled = true
	r.mu.Unlock()
	if err := checkIPv6Unchanged(ipv6, "安装 nftables 规则期间 IPv6 可用状态发生变化"); err != nil {
		return err
	}
	if exists, err := netfilter.Exists(); err != nil {
		return fmt.Errorf("检查 nftables 表失败：%w", err)
	} else if !exists {
		return errors.New("安装后 nftables 表 bearbot_vault 不存在")
	}
	r.log.Info("vault nftables table installed")
	return nil
}

func (r *Runtime) Start(ctx context.Context) (retErr error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !r.cfg.Vault.Enabled {
		return r.CleanupDisabled()
	}
	r.mu.Lock()
	if r.stopped || r.startCalled {
		stopped := r.stopped
		r.mu.Unlock()
		if stopped {
			return errors.New("凭据库运行时已经停止")
		}
		return errors.New("凭据库运行时已经启动过")
	}
	r.startCalled = true
	r.mu.Unlock()

	success := false
	var initStore *Store
	var initAudit *AuditLog
	defer func() {
		if success {
			return
		}
		if initAudit != nil {
			retErr = errors.Join(retErr, initAudit.Close())
		}
		if initStore != nil {
			retErr = errors.Join(retErr, initStore.Close())
		}
		if err := r.Stop(); err != nil {
			r.log.Error("vault startup cleanup failed", "err", err)
			retErr = errors.Join(retErr, err)
		}
	}()

	if err := r.validateStartPrereqs(); err != nil {
		return err
	}
	r.ctx, r.cancel = context.WithCancel(ctx)
	if err := ensureOwnedDir(r.paths.VaultDir, 0o750, r.users.Root.UID, r.users.VaultGroup, r.users); err != nil {
		return err
	}
	if err := ensureOwnedDir(r.paths.VaultCADir, 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
		return err
	}
	if err := r.prepareVaultLog(); err != nil {
		return err
	}

	store, err := OpenStore(r.paths.VaultDB, StoreOptions{})
	if err != nil {
		return fmt.Errorf("打开凭据数据库失败：%w", err)
	}
	initStore = store
	audit, err := OpenAuditLog(r.paths.VaultAuditDB, AuditLogOptions{})
	if err != nil {
		return fmt.Errorf("打开主机审计数据库失败：%w", err)
	}
	initAudit = audit
	m, err := NewManager(store, ManagerOptions{
		Sync: r.syncSnapshot, OnRemove: r.handleRemove, OnClearHosts: r.clearHosts, Audit: audit,
	})
	if err != nil {
		return fmt.Errorf("加载凭据快照失败：%w", err)
	}
	certPEM, keyPEM, err := r.genCA()
	if err != nil {
		return fmt.Errorf("生成临时根 CA 失败：%w", err)
	}
	if len(certPEM) == 0 || len(keyPEM) == 0 {
		return errors.New("生成的根 CA PEM 为空")
	}
	ipv6, err := netfilter.IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	r.mu.Lock()
	r.manager, r.caCertPEM, r.caKeyPEM, r.ipv6Available = m, certPEM, keyPEM, ipv6
	r.mu.Unlock()
	initStore, initAudit = nil, nil

	if err := netfilter.Remove(); err != nil {
		return fmt.Errorf("清理旧的 nftables 表失败：%w", err)
	}
	if err := r.listenControl(); err != nil {
		return err
	}
	r.endpoint = newControlEndpoint(audit, r.log, r.handleReady)
	r.endpoint.onAuditChange = r.notifyAuditChange
	ln := r.ctlLn
	r.launch(&r.acceptDone, func() { r.acceptLoop(ln) })

	p, appliedVersion, err := r.startAndInitChild()
	if err != nil {
		return err
	}
	if err := r.installNetfilter(ipv6); err != nil {
		return err
	}
	if err := r.installTrust(); err != nil {
		return err
	}
	if err := m.NoteVaultSynced(appliedVersion); err != nil {
		return fmt.Errorf("记录 vault 同步版本失败：%w", err)
	}
	r.mu.Lock()
	r.started = true
	r.mu.Unlock()
	r.log.Info("credential vault ready", "version", appliedVersion, "pid", p.PID(),
		"listenPort", config.VaultListenPort, "ipv6", ipv6)

	r.launch(&r.supervisorDone, func() { r.supervise(p) })
	r.launch(&r.resyncDone, r.resyncLoop)
	if m.Version() != appliedVersion {
		notifyChannel(r.resyncCh)
	}
	success = true
	return nil
}

func (r *Runtime) Stop() error {
	r.stopOnce.Do(func() { r.stopErr = r.stopInternal() })
	return r.stopErr
}

func (r *Runtime) stopInternal() error {
	var errs []error
	addErr := func(label string, err error) {
		if err != nil {
			errs = append(errs, fmt.Errorf("%s：%w", label, err))
		}
	}

	r.mu.Lock()
	r.stopped = true
	close(r.stopCh)
	cancel, ctlLn, active := r.cancel, r.ctlLn, r.active
	supervisorDone, resyncDone, acceptDone := r.supervisorDone, r.resyncDone, r.acceptDone
	process, manager := r.process, r.manager
	r.active, r.ready = nil, false
	r.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ctlLn != nil {
		_ = ctlLn.Close()
	}
	if supervisorDone != nil {
		<-supervisorDone
	} else if process != nil && !process.Exited() {
		addErr("终止 bearbot-vault 失败", process.Terminate(r.termGrace()))
	}

	r.mu.Lock()
	remaining, leftover := r.process, r.active
	r.process, r.active, r.ready, r.readyAt, r.ctlLn = nil, nil, false, time.Time{}, nil
	tableInstalled, trustWritten := r.tableInstalled, r.trustWritten
	r.tableInstalled, r.trustWritten = false, false
	r.mu.Unlock()

	if remaining != nil && remaining != process && !remaining.Exited() {
		addErr("终止 bearbot-vault 失败", remaining.Terminate(r.termGrace()))
	}
	for _, cc := range []*controlConn{active, leftover} {
		if cc != nil && cc.conn != nil {
			_ = cc.conn.Close()
		}
	}
	for _, ch := range []chan struct{}{resyncDone, acceptDone} {
		if ch != nil {
			<-ch
		}
	}
	if ctlLn != nil {
		if err := removeIfExists(r.paths.VaultCtlSock); err != nil {
			errs = append(errs, err)
		}
	}
	if tableInstalled && !r.users.Rootless {
		if err := netfilter.Remove(); err != nil {
			addErr("删除 nftables 表失败", err)
		} else {
			r.log.Info("vault nftables table removed")
		}
	}
	if trustWritten {
		removed, err := removeTrustFiles(r.paths)
		if err != nil {
			errs = append(errs, err)
		}
		if removed && !r.users.Rootless && os.Geteuid() == 0 {
			addErr("恢复系统证书包失败", runUpdateCACertificatesCommand(r.paths, true))
		}
	}
	if manager != nil {
		addErr("关闭凭据管理器失败", manager.Close())
	}
	if r.vlog != nil {
		addErr("关闭 vault 日志失败", r.vlog.Close())
	}
	return errors.Join(errs...)
}

func (r *Runtime) termGrace() time.Duration {
	if r.cfg != nil && r.cfg.Daemon.TermGrace > 0 {
		return r.cfg.Daemon.TermGrace
	}
	return 10 * time.Second
}

func (r *Runtime) stopChildProcess(p *proc.Process) {
	if p == nil {
		return
	}
	if err := p.Terminate(r.termGrace()); err != nil {
		r.log.Error("terminate bearbot-vault", "pid", p.PID(), "err", err)
	} else {
		r.log.Info("bearbot-vault stopped", "pid", p.PID())
	}
	r.mu.Lock()
	if r.process == p {
		r.process, r.ready, r.readyAt = nil, false, time.Time{}
	}
	r.mu.Unlock()
}

func (r *Runtime) isStopping() bool {
	select {
	case <-r.stopCh:
		return true
	default:
		return false
	}
}

func (r *Runtime) readyConn() (*controlConn, error) {
	r.mu.Lock()
	cc, ready := r.active, r.ready
	r.mu.Unlock()
	if cc == nil || cc.conn == nil || !ready {
		return nil, errors.New("vault 未连接或尚未就绪")
	}
	return cc, nil
}

func (r *Runtime) listenControl() error {
	path := r.paths.VaultCtlSock
	if err := removeIfExists(path); err != nil {
		return err
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return fmt.Errorf("创建 %s 失败：%w", path, err)
	}
	ln.SetUnlinkOnClose(true)
	if err := os.Chmod(path, 0o660); err != nil {
		ln.Close()
		return fmt.Errorf("修改 %s 的权限失败：%w", path, err)
	}
	if err := r.users.ChownIDs(path, r.users.Root.UID, r.users.VaultGroup); err != nil {
		ln.Close()
		return err
	}
	r.mu.Lock()
	r.ctlLn = ln
	r.mu.Unlock()
	return nil
}

func (r *Runtime) acceptLoop(ln *net.UnixListener) {
	for {
		nc, err := ln.AcceptUnix()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || r.isStopping() || (r.ctx != nil && r.ctx.Err() != nil) {
				return
			}
			r.log.Error("vault control socket accept failed", "err", err)
			if !r.waitBackoff(100 * time.Millisecond) {
				return
			}
			continue
		}
		go r.handleAcceptedConn(nc)
	}
}

func (r *Runtime) handleAcceptedConn(nc *net.UnixConn) {
	ucred, err := peerCredentials(nc)
	if err != nil {
		r.log.Warn("vault control connection rejected", "err", err)
		nc.Close()
		return
	}
	r.mu.Lock()
	process, wantUID := r.process, r.users.Vault.UID
	pid := 0
	if process != nil && !process.Exited() {
		pid = process.PID()
	}
	r.mu.Unlock()
	if pid == 0 || ucred.Uid != wantUID || int(ucred.Pid) != pid {
		r.log.Warn("vault control connection rejected", "uid", ucred.Uid, "pid", ucred.Pid,
			"expectedUid", wantUID, "expectedPid", pid)
		nc.Close()
		return
	}
	select {
	case r.accepted <- acceptedConn{nc: nc, pid: pid}:
	case <-r.stopCh:
		nc.Close()
	case <-r.ctx.Done():
		nc.Close()
	}
}

func peerCredentials(nc *net.UnixConn) (*unix.Ucred, error) {
	if nc == nil {
		return nil, errors.New("连接为空")
	}
	raw, err := nc.SyscallConn()
	if err != nil {
		return nil, fmt.Errorf("获取控制连接描述符失败：%w", err)
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return nil, fmt.Errorf("读取对端凭据失败：%w", err)
	}
	if credErr != nil {
		return nil, fmt.Errorf("读取对端凭据失败：%w", credErr)
	}
	return cred, nil
}

func (r *Runtime) startChild() (*proc.Process, error) {
	fmt.Fprintf(r.vlog, "=== bearbot-vault 启动于 %s ===\n", time.Now().Format(time.RFC3339))
	// Hold mu across proc.Start and r.process assignment to avoid rejecting
	// an immediate control socket connection as coming from an unknown PID.
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped {
		return nil, errRuntimeStopping
	}
	if r.process != nil && !r.process.Exited() {
		return nil, errors.New("bearbot-vault 已经在运行")
	}
	p, err := proc.Start(proc.Spec{
		Path: r.paths.VaultBin, Args: []string{"--ctl-sock", r.paths.VaultCtlSock},
		Env: r.paths.RootEnv(), Dir: r.paths.Root,
		Credential: r.users.Credential(r.users.Vault), Stdout: r.vlog, StderrToStdout: true,
	})
	if err != nil {
		return nil, fmt.Errorf("启动 bearbot-vault 失败：%w", err)
	}
	r.process = p
	r.starts++
	if r.started {
		r.restarts++
	}
	r.ready = false
	r.log.Info("bearbot-vault started", "pid", p.PID(), "starts", r.starts)
	return p, nil
}

func (r *Runtime) handleReady(conn *jsonrpc2.Conn, params ReadyParams) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cc := r.active
	switch {
	case cc == nil || cc.conn != conn:
		return errors.New("就绪报告来自非当前控制连接")
	case cc.ready:
		return errors.New("重复的就绪报告")
	case params.ListenPort != config.VaultListenPort:
		return fmt.Errorf("vault 监听端口 %d 与预期 %d 不一致", params.ListenPort, config.VaultListenPort)
	case params.IPv6Available != r.ipv6Available:
		return errors.New("vault 的 IPv6 监听决策与 daemon 不一致")
	}
	cc.ready, cc.readyParams = true, params
	close(cc.readyCh)
	return nil
}

func (r *Runtime) waitAndInitChild(p *proc.Process) (int64, error) {
	deadline := time.NewTimer(vaultStartTimeout)
	defer deadline.Stop()
	var accepted *acceptedConn
	for accepted == nil {
		select {
		case a := <-r.accepted:
			if a.pid != p.PID() {
				a.nc.Close()
				continue
			}
			accepted = &a
		case <-p.Done():
			return 0, fmt.Errorf("bearbot-vault 在连接控制 socket 之前退出（%s）", p.Exit())
		case <-r.stopCh:
			return 0, errRuntimeStopping
		case <-deadline.C:
			return 0, fmt.Errorf("bearbot-vault 在 %s 内没有连接控制 socket", vaultStartTimeout)
		}
	}

	conn := jsonrpc2.NewConn(r.ctx, jsonrpc2.NewPlainObjectStream(accepted.nc),
		jsonrpc2.AsyncHandler(r.endpoint), jsonrpc2.SetLogger(slogPrintf{r.log}))
	cc := &controlConn{conn: conn, readyCh: make(chan struct{})}
	r.mu.Lock()
	r.active, r.ready = cc, false
	m, ipv6 := r.manager, r.ipv6Available
	certPEM, keyPEM := string(r.caCertPEM), string(r.caKeyPEM)
	r.mu.Unlock()

	succeeded := false
	defer func() {
		if !succeeded {
			r.dropActive(cc)
		}
	}()
	if m == nil {
		return 0, errors.New("凭据管理器未初始化")
	}
	snap := m.Snapshot()
	if snap == nil {
		return 0, errors.New("凭据快照为空")
	}
	var auditGen uint64
	if r.endpoint != nil {
		auditGen = r.endpoint.currentAuditGeneration()
	}
	params := InitParams{
		CACertPEM: certPEM, CAKeyPEM: keyPEM, Snapshot: snapshotData(snap),
		InterceptTCPPorts: append([]int{}, r.cfg.Vault.InterceptTCPPorts...),
		ListenPort:        config.VaultListenPort, IPv6Available: ipv6,
		UpstreamProxy: r.cfg.Vault.UpstreamProxy, AuditGeneration: auditGen,
	}
	callCtx, cancel := context.WithTimeout(r.ctx, vaultStartTimeout)
	defer cancel()
	var res SnapshotResult
	if err := conn.Call(callCtx, MethodInit, params, &res); err != nil {
		return 0, fmt.Errorf("vault 初始化失败：%w", err)
	}
	if res.Version != snap.Version() {
		return 0, fmt.Errorf("vault 初始化确认版本 %d 与发送版本 %d 不一致", res.Version, snap.Version())
	}
	select {
	case <-cc.readyCh:
	default:
		return 0, errors.New("vault 在报告就绪之前完成了初始化")
	}
	if cc.readyParams.Version != snap.Version() {
		return 0, fmt.Errorf("vault 就绪版本 %d 与快照版本 %d 不一致", cc.readyParams.Version, snap.Version())
	}
	r.mu.Lock()
	r.confirmedSnap = snap
	if r.active == cc {
		r.ready, r.readyAt = true, time.Now()
	}
	r.mu.Unlock()
	r.log.Info("bearbot-vault control ready", "pid", p.PID(), "version", snap.Version())
	succeeded = true
	return snap.Version(), nil
}

func (r *Runtime) startAndInitChild() (*proc.Process, int64, error) {
	p, err := r.startChild()
	if err != nil {
		return nil, 0, err
	}
	version, err := r.waitAndInitChild(p)
	if err != nil {
		r.stopChildProcess(p)
		return nil, 0, err
	}
	return p, version, nil
}

func (r *Runtime) dropActive(cc *controlConn) {
	r.mu.Lock()
	if cc == nil {
		cc = r.active
	}
	if cc != nil && r.active == cc {
		r.active, r.ready = nil, false
	}
	r.mu.Unlock()
	if cc != nil && cc.conn != nil {
		_ = cc.conn.Close()
	}
}

func (r *Runtime) waitBackoff(d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-r.stopCh:
		return false
	}
}

func (r *Runtime) supervise(p *proc.Process) {
	backoff := vaultBackoffInitial
	for {
		r.mu.Lock()
		cc := r.active
		r.mu.Unlock()
		var disconnect <-chan struct{}
		if cc != nil && cc.conn != nil {
			disconnect = cc.conn.DisconnectNotify()
		}
		select {
		case <-r.stopCh:
			r.stopChildProcess(p)
			r.dropActive(cc)
			return
		case <-p.Done():
		case <-disconnect:
			r.log.Warn("vault control connection lost; terminating bearbot-vault", "pid", p.PID())
			r.dropActive(cc)
			if err := p.Terminate(r.termGrace()); err != nil {
				r.log.Error("terminate bearbot-vault", "err", err)
			}
		}
		<-p.Done()
		exit, now := p.Exit(), time.Now()
		r.mu.Lock()
		readyAt := r.readyAt
		r.lastExit, r.ready = exit.String(), false
		if r.process == p {
			r.process = nil
		}
		if r.active == cc {
			r.active = nil
		}
		r.mu.Unlock()
		if cc != nil && cc.conn != nil {
			_ = cc.conn.Close()
		}
		if r.isStopping() {
			return
		}
		r.log.Error("bearbot-vault exited unexpectedly", "pid", p.PID(), "exit", exit.String(),
			"ran", now.Sub(p.StartedAt).Round(time.Millisecond).String())
		if !readyAt.IsZero() && now.Sub(readyAt) >= vaultStableAfter {
			backoff = vaultBackoffInitial
		}
		for {
			if !r.waitBackoff(backoff) {
				return
			}
			backoff = min(backoff*2, vaultBackoffMax)
			p2, version, err := r.startAndInitChild()
			if err != nil {
				if errors.Is(err, errRuntimeStopping) || r.isStopping() {
					return
				}
				r.log.Error("restart bearbot-vault failed", "err", err)
				continue
			}
			r.log.Info("bearbot-vault restarted", "pid", p2.PID(), "version", version)
			if m := r.Manager(); m != nil {
				if err := m.NoteVaultSynced(version); err != nil {
					r.log.Warn("record vault synced version failed", "version", version, "err", err)
				}
			}
			notifyChannel(r.resyncCh)
			p = p2
			break
		}
	}
}

func (r *Runtime) withPushLock(ctx context.Context, fn func() error) error {
	select {
	case r.pushSem <- struct{}{}:
		defer func() { <-r.pushSem }()
		if err := ctx.Err(); err != nil {
			return err
		}
		return fn()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *Runtime) sendSnapshot(ctx context.Context, snap *Snapshot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m := r.Manager(); m != nil && snap.Version() < m.Version() {
		notifyChannel(r.resyncCh)
		return fmt.Errorf("快照版本 %d 已过期，当前版本为 %d", snap.Version(), m.Version())
	}
	cc, err := r.readyConn()
	if err != nil {
		return err
	}
	var res SnapshotResult
	if err := cc.conn.Call(ctx, MethodSnapshotUpdate, SnapshotUpdateParams{Snapshot: snapshotData(snap)}, &res); err != nil {
		return fmt.Errorf("同步凭据快照失败：%w", err)
	}
	if err := ctx.Err(); err != nil {
		notifyChannel(r.resyncCh)
		return err
	}
	if res.Version != snap.Version() {
		return fmt.Errorf("vault 确认的快照版本 %d 与发送版本 %d 不一致", res.Version, snap.Version())
	}
	r.mu.Lock()
	r.confirmedSnap = snap
	r.mu.Unlock()
	if m := r.Manager(); m != nil && snap.Version() < m.Version() {
		notifyChannel(r.resyncCh)
		return fmt.Errorf("快照版本 %d 已落后于当前版本 %d", snap.Version(), m.Version())
	}
	return nil
}

func (r *Runtime) pushCurrentSnapshot() error {
	if r.isStopping() {
		return errRuntimeStopping
	}
	ctx, cancel := context.WithTimeout(r.ctx, vaultControlCallTimeout)
	defer cancel()
	return r.withPushLock(ctx, func() error {
		m := r.Manager()
		if m == nil {
			return errors.New("凭据管理器未初始化")
		}
		snap := m.Snapshot()
		if err := r.sendSnapshot(ctx, snap); err != nil {
			return err
		}
		return m.NoteVaultSynced(snap.Version())
	})
}

func (r *Runtime) resyncLoop() {
	backoff := vaultSyncRetryInitial
	for {
		select {
		case <-r.resyncCh:
		case <-r.stopCh:
			return
		}
		for !r.isStopping() {
			m := r.Manager()
			if m == nil || m.Status().Synced {
				backoff = vaultSyncRetryInitial
				break
			}
			if err := r.pushCurrentSnapshot(); err != nil {
				r.log.Warn("credential snapshot resync failed", "err", err)
				timer := time.NewTimer(backoff)
				select {
				case <-r.stopCh:
					timer.Stop()
					return
				case <-r.resyncCh:
					timer.Stop()
					backoff = vaultSyncRetryInitial
				case <-timer.C:
					backoff = min(backoff*2, vaultSyncRetryMax)
				}
				continue
			}
			backoff = vaultSyncRetryInitial
		}
	}
}

func (r *Runtime) syncSnapshot(ctx context.Context, snap *Snapshot) error {
	if r.isStopping() {
		return errRuntimeStopping
	}
	if snap == nil {
		return errors.New("凭据快照为空")
	}
	if err := r.withPushLock(ctx, func() error { return r.sendSnapshot(ctx, snap) }); err != nil {
		r.log.Warn("credential snapshot sync failed", "version", snap.Version(), "err", err)
		notifyChannel(r.resyncCh)
		return err
	}
	r.log.Info("credential snapshot synced to vault", "version", snap.Version())
	if ctx.Err() != nil {
		notifyChannel(r.resyncCh)
	}
	return nil
}

func (r *Runtime) handleRemove(name string, version int64) {
	r.mu.Lock()
	snap := r.confirmedSnap
	r.mu.Unlock()
	var hosts []string
	if snap != nil && snap.Version() == version-1 {
		if cred, ok := snap.Lookup(name); ok && len(cred.Hosts) > 0 {
			hosts = append([]string{}, cred.Hosts...)
		}
	}
	if err := r.closeIdleConnections(hosts); err != nil {
		r.log.Warn("close idle upstream connections failed", "credential", name, "version", version, "err", err)
		return
	}
	r.log.Info("closed idle upstream connections", "credential", name, "version", version, "hosts", len(hosts))
}

func (r *Runtime) closeIdleConnections(hosts []string) error {
	cc, err := r.readyConn()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.ctx, vaultControlCallTimeout)
	defer cancel()
	return CallAck(ctx, cc.conn, MethodCloseIdleConnections, CloseIdleConnectionsParams{
		Hosts: append([]string{}, hosts...),
	}, "通知 vault 关闭空闲上游连接失败", "vault 未确认关闭空闲上游连接")
}

func (r *Runtime) clearHosts(ctx context.Context) error {
	var auditGen uint64
	commitClear := func(bool) {}
	if r.endpoint != nil {
		auditGen, commitClear = r.endpoint.beginHostsClear()
	}
	cc, err := r.readyConn()
	if err != nil {
		r.log.Warn("vault not connected during hosts clear; clearing audit database locally", "generation", auditGen)
		commitClear(true)
		return nil
	}
	if err := CallAck(ctx, cc.conn, MethodHostsClear, HostsClearParams{AuditGeneration: auditGen},
		"通知 vault 清空主机上报状态失败", "vault 未确认清空主机上报状态"); err != nil {
		commitClear(false)
		return err
	}
	commitClear(true)
	return nil
}

func (r *Runtime) prepareVaultLog() error {
	if err := ensureOwnedDir(filepath.Dir(r.paths.VaultLog), 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
		return err
	}
	fd, err := unix.Open(r.paths.VaultLog,
		unix.O_RDWR|unix.O_CREAT|unix.O_APPEND|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("创建 %s 失败：%w", r.paths.VaultLog, err)
	}
	f := os.NewFile(uintptr(fd), r.paths.VaultLog)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return fmt.Errorf("修改 %s 的权限失败：%w", r.paths.VaultLog, err)
	}
	if err := r.users.FchownIDs(f, r.users.Root.UID, r.users.Root.GID); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("关闭 %s 失败：%w", r.paths.VaultLog, err)
	}
	return nil
}

func ensureOwnedDir(path string, mode os.FileMode, uid, gid uint32, users *layout.Users) error {
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return fmt.Errorf("创建目录 %s 失败：%w", filepath.Dir(path), err)
		}
		if err := os.Mkdir(path, 0o700); err != nil {
			return fmt.Errorf("创建目录 %s 失败：%w", path, err)
		}
	case err != nil:
		return fmt.Errorf("无法访问 %s：%w", path, err)
	case !info.IsDir():
		return fmt.Errorf("%s 必须是目录，实际不是目录", path)
	}
	if err := users.ChownIDs(path, uid, gid); err != nil {
		return err
	}
	if err := os.Chmod(path, mode); err != nil {
		return fmt.Errorf("修改目录 %s 的权限失败：%w", path, err)
	}
	return nil
}

func hasEffectiveCapability(capability int) (bool, error) {
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&header, &data[0]); err != nil {
		return false, fmt.Errorf("读取进程能力集合失败：%w", err)
	}
	effective := uint64(data[0].Effective) | uint64(data[1].Effective)<<32
	return effective&(uint64(1)<<uint(capability)) != 0, nil
}

func (r *Runtime) writeTrustFile(path string, data []byte) error {
	if err := ensureOwnedDir(filepath.Dir(path), 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
		return err
	}
	return writeRootOwnedFileAtomic(path, data, 0o644, r.users)
}

func (r *Runtime) installTrust() error {
	if err := r.writeTrustFile(r.paths.VaultRootCert, r.caCertPEM); err != nil {
		return err
	}
	r.mu.Lock()
	r.trustWritten = true
	r.mu.Unlock()
	if err := runUpdateCACertificatesCommand(r.paths, false); err != nil {
		return err
	}
	systemPEM, err := os.ReadFile(r.paths.SystemCABundle)
	if err != nil {
		return fmt.Errorf("读取系统证书包 %s 失败：%w", r.paths.SystemCABundle, err)
	}
	if len(systemPEM) == 0 {
		return fmt.Errorf("系统证书包 %s 为空", r.paths.SystemCABundle)
	}
	if err := r.writeTrustFile(r.paths.VaultCABundle, systemPEM); err != nil {
		return err
	}
	r.log.Info("vault CA trust configured", "rootCert", r.paths.VaultRootCert, "caBundle", r.paths.VaultCABundle)
	return nil
}

func writeRootOwnedFileAtomic(path string, data []byte, mode os.FileMode, users *layout.Users) (retErr error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".bearbot-vault-*.tmp")
	if err != nil {
		return fmt.Errorf("创建 %s 的临时文件失败：%w", path, err)
	}
	name, closed := tmp.Name(), false
	defer func() {
		if !closed {
			_ = tmp.Close()
		}
		if retErr != nil {
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := users.FchownIDs(tmp, users.Root.UID, users.Root.GID); err != nil {
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		return fmt.Errorf("修改 %s 的权限失败：%w", path, err)
	}
	closed = true
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := os.Rename(name, path); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	return nil
}

func removeIfExists(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除 %s 失败：%w", path, err)
	}
	return nil
}

func removeTrustFiles(paths layout.Paths) (bool, error) {
	removed := false
	for _, p := range []string{paths.VaultRootCert, paths.VaultCABundle} {
		if err := os.Remove(p); err == nil {
			removed = true
		} else if !errors.Is(err, os.ErrNotExist) {
			return removed, fmt.Errorf("删除 %s 失败：%w", p, err)
		}
	}
	return removed, nil
}

func runUpdateCACertificatesCommand(paths layout.Paths, fresh bool) error {
	var bin string
	for dir := range strings.SplitSeq(layout.RootPATH, ":") {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, "update-ca-certificates")
		info, err := os.Stat(candidate)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("检查命令 %s 失败：%w", candidate, err)
		}
		if info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			bin = candidate
			break
		}
	}
	if bin == "" {
		return fmt.Errorf("在 %s 中找不到 update-ca-certificates 命令", layout.RootPATH)
	}
	var args []string
	if fresh {
		args = []string{"--fresh"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), updateCACommandTimeout)
	defer cancel()
	if _, err := proc.RunChecked(ctx, proc.RunSpec{
		Path: bin, Args: args, Env: paths.RootEnv(), Dir: "/", Timeout: updateCACommandTimeout,
	}); err != nil {
		return fmt.Errorf("运行 update-ca-certificates 失败：%w", err)
	}
	return nil
}

type slogPrintf struct{ log *slog.Logger }

func (l slogPrintf) Printf(format string, v ...any) { l.log.Warn(fmt.Sprintf(format, v...)) }
