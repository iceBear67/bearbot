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

// RuntimeOptions configures the daemon-side credential vault runtime.
type RuntimeOptions struct {
	Paths  layout.Paths
	Users  *layout.Users
	Config *config.Config
	Logger *slog.Logger
	// GenerateCA creates the ephemeral root CA PEM pair. The daemon wires
	// proto.GenerateCA here because package proto imports package vault.
	GenerateCA func() (certPEM, keyPEM []byte, err error)
}

// RuntimeInfo describes the bearbot-vault process for status and CLI output.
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

// Runtime manages the credential databases, the ephemeral root CA, the
// bearbot-vault child process, its control socket and the nftables rules
// (VAULT_DESIGN 5.2, 5.3, 6.6, 8.1-8.3).
type Runtime struct {
	paths layout.Paths
	users *layout.Users
	cfg   *config.Config
	log   *slog.Logger
	genCA func() ([]byte, []byte, error)
	vlog  *proc.LogWriter

	mu             sync.Mutex
	startCalled    bool
	started        bool
	stopped        bool
	process        *proc.Process
	ready          bool
	readyAt        time.Time
	active         *controlConn
	starts         int
	restarts       int
	lastExit       string
	manager        *Manager
	store          *Store
	audit          *AuditLog
	endpoint       *controlEndpoint
	ctlLn          *net.UnixListener
	caCertPEM      []byte
	caKeyPEM       []byte
	ipv6Available  bool
	tableInstalled bool
	trustWritten   bool
	ctx            context.Context
	cancel         context.CancelFunc
	accepted       chan acceptedConn
	acceptDone     chan struct{}
	supervisorDone chan struct{}
	resyncDone     chan struct{}

	lastSnapMu    sync.Mutex
	lastSnap      *Snapshot
	confirmedSnap *Snapshot

	pushSem  chan struct{}
	resyncCh chan struct{}

	stopCh   chan struct{}
	stopOnce sync.Once
	stopErr  error
}

// NewRuntime validates the options and creates the runtime object. Start
// performs the privileged initialization when [vault] enabled is true.
func NewRuntime(opts RuntimeOptions) (*Runtime, error) {
	if opts.Paths.Root == "" || opts.Paths.VaultLog == "" {
		return nil, errors.New("凭据库运行时的路径配置不完整")
	}
	if opts.Users == nil {
		return nil, errors.New("凭据库运行时缺少用户信息")
	}
	if opts.Config == nil {
		return nil, errors.New("凭据库运行时缺少配置")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Runtime{
		paths:    opts.Paths,
		users:    opts.Users,
		cfg:      opts.Config,
		log:      opts.Logger,
		genCA:    opts.GenerateCA,
		vlog:     proc.NewLogWriter(opts.Paths.VaultLog, vaultLogRingLines),
		accepted: make(chan acceptedConn, 4),
		pushSem:  make(chan struct{}, 1),
		resyncCh: make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
	}, nil
}

// Enabled reports whether [vault] enabled is true.
func (r *Runtime) Enabled() bool { return r.cfg.Vault.Enabled }

// Log returns the rotating log writer of bearbot-vault (vault.log).
func (r *Runtime) Log() *proc.LogWriter { return r.vlog }

// Manager returns the credential manager, or nil until Start succeeds.
func (r *Runtime) Manager() *Manager {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.manager
}

// Info returns the process state of bearbot-vault.
func (r *Runtime) Info() RuntimeInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	info := RuntimeInfo{
		Enabled:   r.cfg.Vault.Enabled,
		Ready:     r.ready,
		Connected: r.active != nil && r.ready,
		Starts:    r.starts,
		Restarts:  r.restarts,
		LastExit:  r.lastExit,
	}
	if r.process != nil && !r.process.Exited() {
		pid := r.process.PID()
		started := r.process.StartedAt
		info.Running = true
		info.PID = &pid
		info.StartedAt = &started
	}
	return info
}

// CleanupDisabled removes residual vault trust files and nftables rules when
// [vault] enabled is false (VAULT_DESIGN 8.1). It is skipped in rootless mode.
func (r *Runtime) CleanupDisabled() error {
	if r.cfg.Vault.Enabled {
		return errors.New("凭据库已启用，不能执行禁用模式清理")
	}
	return CleanupDisabled(r.paths, r.users)
}

// CleanupDisabled removes residual vault trust files and the bearbot_vault
// nftables table left by a previous run when the credential vault is
// disabled (VAULT_DESIGN 8.1). Rootless mode is skipped; cleanup errors fail
// fast.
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
	ok, err := hasEffectiveCapability(unix.CAP_NET_ADMIN)
	if err != nil {
		return err
	}
	if ok {
		if err := netfilter.Remove(); err != nil {
			return fmt.Errorf("删除残留的 nftables 表失败：%w", err)
		}
	}
	return nil
}

// Start performs the enabled-mode initialization and starts the bearbot-vault
// child process, installs the nftables table and configures CA trust
// (VAULT_DESIGN 8.1, 8.2). Any startup failure cleans up and returns an error.
func (r *Runtime) Start(ctx context.Context) (retErr error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !r.cfg.Vault.Enabled {
		return r.CleanupDisabled()
	}
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return errors.New("凭据库运行时已经停止")
	}
	if r.startCalled {
		r.mu.Unlock()
		return errors.New("凭据库运行时已经启动过")
	}
	r.startCalled = true
	r.mu.Unlock()

	success := false
	defer func() {
		if success {
			return
		}
		if err := r.Stop(); err != nil {
			r.log.Error("vault startup cleanup failed", "err", err)
			if retErr == nil {
				retErr = err
			} else {
				retErr = errors.Join(retErr, err)
			}
		}
	}()

	if err := r.users.ValidateVault(); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("凭据库需要以 root 身份运行")
	}
	hasNetAdmin, err := hasEffectiveCapability(unix.CAP_NET_ADMIN)
	if err != nil {
		return err
	}
	if !hasNetAdmin {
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

	r.ctx, r.cancel = context.WithCancel(ctx)
	if err := prepareVaultDirs(r.paths, r.users); err != nil {
		return err
	}
	if err := r.prepareVaultLog(); err != nil {
		return err
	}

	store, err := OpenStore(r.paths.VaultDB, StoreOptions{})
	if err != nil {
		return fmt.Errorf("打开凭据数据库失败：%w", err)
	}
	r.mu.Lock()
	r.store = store
	r.mu.Unlock()
	audit, err := OpenAuditLog(r.paths.VaultAuditDB, AuditLogOptions{})
	if err != nil {
		return fmt.Errorf("打开主机审计数据库失败：%w", err)
	}
	r.mu.Lock()
	r.audit = audit
	r.mu.Unlock()
	m, err := NewManager(store, ManagerOptions{
		Sync:         r.syncSnapshot,
		OnRemove:     r.handleRemove,
		OnClearHosts: r.clearHosts,
		Audit:        audit,
	})
	if err != nil {
		return fmt.Errorf("加载凭据快照失败：%w", err)
	}
	r.mu.Lock()
	r.manager = m
	r.mu.Unlock()
	r.setLastSnapshot(m.Snapshot())

	certPEM, keyPEM, err := r.genCA()
	if err != nil {
		return fmt.Errorf("生成临时根 CA 失败：%w", err)
	}
	if len(certPEM) == 0 || len(keyPEM) == 0 {
		return errors.New("生成的根 CA PEM 为空")
	}
	r.mu.Lock()
	r.caCertPEM = certPEM
	r.caKeyPEM = keyPEM
	r.mu.Unlock()

	ipv6, err := netfilter.IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	r.mu.Lock()
	r.ipv6Available = ipv6
	r.mu.Unlock()

	if err := netfilter.Remove(); err != nil {
		return fmt.Errorf("清理旧的 nftables 表失败：%w", err)
	}
	if err := r.listenControl(); err != nil {
		return err
	}
	r.endpoint = newControlEndpoint(audit, r.log, r.handleReady)

	ln := r.ctlLn
	acceptDone := make(chan struct{})
	r.mu.Lock()
	r.acceptDone = acceptDone
	r.mu.Unlock()
	go r.acceptLoop(ln, acceptDone)

	p, err := r.startChild()
	if err != nil {
		return err
	}
	appliedVersion, _, err := r.waitAndInitChild(p)
	if err != nil {
		return err
	}

	ipv6Now, err := netfilter.IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	if ipv6Now != ipv6 {
		return errors.New("vault 启动期间 IPv6 可用状态发生变化")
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
	ipv6After, err := netfilter.IPv6Available()
	if err != nil {
		return fmt.Errorf("检测 IPv6 状态失败：%w", err)
	}
	if ipv6After != ipv6 {
		return errors.New("安装 nftables 规则期间 IPv6 可用状态发生变化")
	}
	exists, err := netfilter.Exists()
	if err != nil {
		return fmt.Errorf("检查 nftables 表失败：%w", err)
	}
	if !exists {
		return errors.New("安装后 nftables 表 bearbot_vault 不存在")
	}
	r.log.Info("vault nftables table installed")

	if err := r.installTrust(); err != nil {
		return err
	}
	if err := m.NoteVaultSynced(appliedVersion); err != nil {
		return fmt.Errorf("记录 vault 同步版本失败：%w", err)
	}
	r.setLastSnapshot(m.Snapshot())
	r.mu.Lock()
	r.started = true
	r.mu.Unlock()
	r.log.Info("credential vault ready", "version", appliedVersion, "pid", p.PID(),
		"listenPort", config.VaultListenPort, "ipv6", ipv6)

	supervisorDone := make(chan struct{})
	r.mu.Lock()
	r.supervisorDone = supervisorDone
	r.mu.Unlock()
	go r.supervise(p, supervisorDone)

	resyncDone := make(chan struct{})
	r.mu.Lock()
	r.resyncDone = resyncDone
	r.mu.Unlock()
	go r.resyncLoop(resyncDone)
	if m.Version() != appliedVersion {
		r.triggerResync()
	}
	success = true
	return nil
}

// Stop terminates bearbot-vault, removes the nftables table and CA trust
// files, restores the system CA bundle and closes the databases
// (VAULT_DESIGN 8.3). It is safe to call more than once.
func (r *Runtime) Stop() error {
	r.stopOnce.Do(func() {
		r.stopErr = r.stopInternal()
	})
	return r.stopErr
}

func (r *Runtime) stopInternal() error {
	var errs []error
	r.mu.Lock()
	r.stopped = true
	close(r.stopCh)
	cancel := r.cancel
	ctlLn := r.ctlLn
	active := r.active
	supervisorDone := r.supervisorDone
	resyncDone := r.resyncDone
	acceptDone := r.acceptDone
	process := r.process
	manager := r.manager
	audit := r.audit
	store := r.store
	r.active = nil
	r.ready = false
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
		if err := r.terminateProcess(process, r.termGrace()); err != nil {
			errs = append(errs, fmt.Errorf("终止 bearbot-vault 失败：%w", err))
		}
	}

	r.mu.Lock()
	remaining := r.process
	r.process = nil
	r.ready = false
	r.readyAt = time.Time{}
	r.ctlLn = nil
	r.mu.Unlock()
	if remaining != nil && remaining != process && !remaining.Exited() {
		if err := r.terminateProcess(remaining, r.termGrace()); err != nil {
			errs = append(errs, fmt.Errorf("终止 bearbot-vault 失败：%w", err))
		}
	}
	if active != nil && active.conn != nil {
		_ = active.conn.Close()
	}
	r.mu.Lock()
	leftover := r.active
	r.active = nil
	r.ready = false
	r.mu.Unlock()
	if leftover != nil && leftover != active && leftover.conn != nil {
		_ = leftover.conn.Close()
	}
	if resyncDone != nil {
		<-resyncDone
	}
	if acceptDone != nil {
		<-acceptDone
	}
	if ctlLn != nil {
		if err := removeIfExists(r.paths.VaultCtlSock); err != nil {
			errs = append(errs, err)
		}
	}

	r.mu.Lock()
	tableInstalled := r.tableInstalled
	r.tableInstalled = false
	r.mu.Unlock()
	if tableInstalled && !r.users.Rootless {
		if err := netfilter.Remove(); err != nil {
			errs = append(errs, fmt.Errorf("删除 nftables 表失败：%w", err))
		} else {
			r.log.Info("vault nftables table removed")
		}
	}

	r.mu.Lock()
	trustWritten := r.trustWritten
	r.trustWritten = false
	r.mu.Unlock()
	if trustWritten {
		removed, err := removeTrustFiles(r.paths)
		if err != nil {
			errs = append(errs, err)
		}
		if removed && !r.users.Rootless && os.Geteuid() == 0 {
			if err := runUpdateCACertificatesCommand(r.paths, true); err != nil {
				errs = append(errs, fmt.Errorf("恢复系统证书包失败：%w", err))
			}
		}
	}

	if manager != nil {
		if err := manager.Close(); err != nil {
			errs = append(errs, fmt.Errorf("关闭凭据管理器失败：%w", err))
		}
	} else {
		if audit != nil {
			if err := audit.Close(); err != nil {
				errs = append(errs, fmt.Errorf("关闭主机审计数据库失败：%w", err))
			}
		}
		if store != nil {
			if err := store.Close(); err != nil {
				errs = append(errs, fmt.Errorf("关闭凭据数据库失败：%w", err))
			}
		}
	}
	if r.vlog != nil {
		if err := r.vlog.Close(); err != nil {
			errs = append(errs, fmt.Errorf("关闭 vault 日志失败：%w", err))
		}
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	return nil
}

func (r *Runtime) termGrace() time.Duration {
	if r.cfg != nil && r.cfg.Daemon.TermGrace > 0 {
		return r.cfg.Daemon.TermGrace
	}
	return 10 * time.Second
}

func (r *Runtime) terminateProcess(p *proc.Process, grace time.Duration) error {
	if p == nil {
		return nil
	}
	return p.Terminate(grace)
}

func (r *Runtime) stopChildProcess(p *proc.Process) {
	if p == nil {
		return
	}
	if err := r.terminateProcess(p, r.termGrace()); err != nil {
		r.log.Error("terminate bearbot-vault", "pid", p.PID(), "err", err)
	} else {
		r.log.Info("bearbot-vault stopped", "pid", p.PID())
	}
	r.clearProcess(p)
}

func (r *Runtime) clearProcess(p *proc.Process) {
	r.mu.Lock()
	if r.process == p {
		r.process = nil
		r.ready = false
		r.readyAt = time.Time{}
	}
	r.mu.Unlock()
}

func (r *Runtime) setLastSnapshot(snap *Snapshot) {
	r.lastSnapMu.Lock()
	r.lastSnap = snap
	r.lastSnapMu.Unlock()
}

func (r *Runtime) setConfirmedSnapshot(snap *Snapshot) {
	r.lastSnapMu.Lock()
	r.confirmedSnap = snap
	r.lastSnapMu.Unlock()
}

func (r *Runtime) isStopping() bool {
	select {
	case <-r.stopCh:
		return true
	default:
		return false
	}
}

func (r *Runtime) triggerResync() {
	select {
	case r.resyncCh <- struct{}{}:
	default:
	}
}

func (r *Runtime) listenControl() error {
	path := r.paths.VaultCtlSock
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除旧的 %s 失败：%w", path, err)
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

func (r *Runtime) acceptLoop(ln *net.UnixListener, done chan struct{}) {
	defer close(done)
	for {
		nc, err := ln.AcceptUnix()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || r.isStopping() || (r.ctx != nil && r.ctx.Err() != nil) {
				return
			}
			r.log.Error("vault control socket accept failed", "err", err)
			timer := time.NewTimer(100 * time.Millisecond)
			select {
			case <-timer.C:
			case <-r.stopCh:
				timer.Stop()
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
	process := r.process
	wantUID := r.users.Vault.UID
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
	// Hold mu across proc.Start and storing the process so an accepted control
	// connection cannot be rejected as coming from an unknown PID in the small
	// window between fork/exec and r.process assignment.
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return nil, errRuntimeStopping
	}
	if r.process != nil && !r.process.Exited() {
		r.mu.Unlock()
		return nil, errors.New("bearbot-vault 已经在运行")
	}
	p, err := proc.Start(proc.Spec{
		Path:           r.paths.VaultBin,
		Args:           []string{"--ctl-sock", r.paths.VaultCtlSock},
		Env:            r.paths.RootEnv(),
		Dir:            r.paths.Root,
		Credential:     r.users.Credential(r.users.Vault),
		Stdout:         r.vlog,
		StderrToStdout: true,
	})
	if err != nil {
		r.mu.Unlock()
		return nil, fmt.Errorf("启动 bearbot-vault 失败：%w", err)
	}
	r.process = p
	r.starts++
	starts := r.starts
	if r.started {
		r.restarts++
	}
	r.ready = false
	r.mu.Unlock()
	r.log.Info("bearbot-vault started", "pid", p.PID(), "starts", starts)
	return p, nil
}

func (r *Runtime) handleReady(conn *jsonrpc2.Conn, params ReadyParams) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cc := r.active
	if cc == nil || cc.conn != conn {
		return errors.New("就绪报告来自非当前控制连接")
	}
	if cc.ready {
		return errors.New("重复的就绪报告")
	}
	if params.ListenPort != config.VaultListenPort {
		return fmt.Errorf("vault 监听端口 %d 与预期 %d 不一致", params.ListenPort, config.VaultListenPort)
	}
	if params.IPv6Available != r.ipv6Available {
		return errors.New("vault 的 IPv6 监听决策与 daemon 不一致")
	}
	cc.ready = true
	cc.readyParams = params
	close(cc.readyCh)
	return nil
}

func (r *Runtime) waitAndInitChild(p *proc.Process) (version int64, result *controlConn, err error) {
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
			return 0, nil, fmt.Errorf("bearbot-vault 在连接控制 socket 之前退出（%s）", p.Exit())
		case <-r.stopCh:
			return 0, nil, errRuntimeStopping
		case <-deadline.C:
			return 0, nil, fmt.Errorf("bearbot-vault 在 %s 内没有连接控制 socket", vaultStartTimeout)
		}
	}

	cc := &controlConn{readyCh: make(chan struct{})}
	conn := jsonrpc2.NewConn(r.ctx, jsonrpc2.NewPlainObjectStream(accepted.nc),
		jsonrpc2.AsyncHandler(r.endpoint), jsonrpc2.SetLogger(slogPrintf{r.log}))
	cc.conn = conn
	r.mu.Lock()
	r.active = cc
	r.ready = false
	r.mu.Unlock()
	succeeded := false
	defer func() {
		if !succeeded {
			r.dropActive(cc)
		}
	}()

	r.mu.Lock()
	m := r.manager
	certPEM := append([]byte(nil), r.caCertPEM...)
	keyPEM := append([]byte(nil), r.caKeyPEM...)
	ipv6 := r.ipv6Available
	r.mu.Unlock()
	if m == nil {
		return 0, nil, errors.New("凭据管理器未初始化")
	}
	snap := m.Snapshot()
	if snap == nil {
		return 0, nil, errors.New("凭据快照为空")
	}
	var auditGen uint64
	if r.endpoint != nil {
		auditGen = r.endpoint.currentAuditGeneration()
	}
	params := InitParams{
		CACertPEM:         string(certPEM),
		CAKeyPEM:          string(keyPEM),
		Snapshot:          snapshotData(snap),
		InterceptTCPPorts: append([]int{}, r.cfg.Vault.InterceptTCPPorts...),
		ListenPort:        config.VaultListenPort,
		IPv6Available:     ipv6,
		UpstreamProxy:     r.cfg.Vault.UpstreamProxy,
		AuditGeneration:   auditGen,
	}
	callCtx, cancel := context.WithTimeout(r.ctx, vaultStartTimeout)
	defer cancel()
	var res SnapshotResult
	if err := conn.Call(callCtx, MethodInit, params, &res); err != nil {
		return 0, nil, fmt.Errorf("vault 初始化失败：%w", err)
	}
	if res.Version != snap.Version() {
		return 0, nil, fmt.Errorf("vault 初始化确认版本 %d 与发送版本 %d 不一致", res.Version, snap.Version())
	}
	select {
	case <-cc.readyCh:
	default:
		return 0, nil, errors.New("vault 在报告就绪之前完成了初始化")
	}
	if cc.readyParams.Version != snap.Version() {
		return 0, nil, fmt.Errorf("vault 就绪版本 %d 与快照版本 %d 不一致", cc.readyParams.Version, snap.Version())
	}
	r.setConfirmedSnapshot(snap)
	r.mu.Lock()
	if r.active == cc {
		r.ready = true
		r.readyAt = time.Now()
	}
	r.mu.Unlock()
	r.log.Info("bearbot-vault control ready", "pid", p.PID(), "version", snap.Version())
	succeeded = true
	return snap.Version(), cc, nil
}

func (r *Runtime) dropActive(cc *controlConn) {
	r.mu.Lock()
	if cc == nil {
		cc = r.active
	}
	if cc != nil && r.active == cc {
		r.active = nil
		r.ready = false
	}
	r.mu.Unlock()
	if cc != nil && cc.conn != nil {
		_ = cc.conn.Close()
	}
}

func (r *Runtime) currentActive() *controlConn {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active
}

func (r *Runtime) managerPtr() *Manager {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.manager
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

func (r *Runtime) supervise(p *proc.Process, done chan struct{}) {
	defer close(done)
	backoff := vaultBackoffInitial
	for {
		cc := r.currentActive()
		var disconnect <-chan struct{}
		if cc != nil && cc.conn != nil {
			disconnect = cc.conn.DisconnectNotify()
		}
		reason := ""
		select {
		case <-r.stopCh:
			r.stopChildProcess(p)
			r.dropActive(cc)
			return
		case <-p.Done():
			reason = "exit"
		case <-disconnect:
			reason = "control connection closed"
		}
		if reason == "control connection closed" {
			r.log.Warn("vault control connection lost; terminating bearbot-vault", "pid", p.PID())
			r.dropActive(cc)
			if err := r.terminateProcess(p, r.termGrace()); err != nil {
				r.log.Error("terminate bearbot-vault", "err", err)
			}
		}
		<-p.Done()
		exit := p.Exit()
		now := time.Now()
		r.mu.Lock()
		readyAt := r.readyAt
		r.lastExit = exit.String()
		r.ready = false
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
		if !r.waitBackoff(backoff) {
			return
		}
		backoff = min(backoff*2, vaultBackoffMax)

		for {
			p2, err := r.startChild()
			if err != nil {
				if errors.Is(err, errRuntimeStopping) || r.isStopping() {
					return
				}
				r.log.Error("restart bearbot-vault failed to start", "err", err)
				if !r.waitBackoff(backoff) {
					return
				}
				backoff = min(backoff*2, vaultBackoffMax)
				continue
			}
			version, _, err := r.waitAndInitChild(p2)
			if err != nil {
				if errors.Is(err, errRuntimeStopping) || r.isStopping() {
					r.stopChildProcess(p2)
					return
				}
				r.log.Error("restart bearbot-vault failed", "pid", p2.PID(), "err", err)
				r.stopChildProcess(p2)
				if !r.waitBackoff(backoff) {
					return
				}
				backoff = min(backoff*2, vaultBackoffMax)
				continue
			}
			r.mu.Lock()
			r.ready = true
			r.mu.Unlock()
			r.log.Info("bearbot-vault restarted", "pid", p2.PID(), "version", version)
			if m := r.managerPtr(); m != nil {
				if err := m.NoteVaultSynced(version); err != nil {
					r.log.Warn("record vault synced version failed", "version", version, "err", err)
				}
			}
			r.triggerResync()
			p = p2
			break
		}
	}
}

func (r *Runtime) acquirePush(ctx context.Context) error {
	select {
	case r.pushSem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			r.releasePush()
			return err
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *Runtime) releasePush() { <-r.pushSem }

func (r *Runtime) pushSnapshot(ctx context.Context, snap *Snapshot) error {
	if snap == nil {
		return errors.New("凭据快照为空")
	}
	if err := r.acquirePush(ctx); err != nil {
		return err
	}
	defer r.releasePush()
	return r.sendSnapshot(ctx, snap)
}

// sendSnapshot sends snap over the active control connection while the caller
// holds pushSem, so snapshot updates reach the vault in version order.
func (r *Runtime) sendSnapshot(ctx context.Context, snap *Snapshot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m := r.managerPtr(); m != nil && snap.Version() < m.Version() {
		r.triggerResync()
		return fmt.Errorf("快照版本 %d 已过期，当前版本为 %d", snap.Version(), m.Version())
	}
	r.mu.Lock()
	cc := r.active
	ready := r.ready
	r.mu.Unlock()
	if cc == nil || cc.conn == nil || !ready {
		return errors.New("vault 未连接或尚未就绪")
	}
	params := SnapshotUpdateParams{Snapshot: snapshotData(snap)}
	var res SnapshotResult
	if err := cc.conn.Call(ctx, MethodSnapshotUpdate, params, &res); err != nil {
		return fmt.Errorf("同步凭据快照失败：%w", err)
	}
	if err := ctx.Err(); err != nil {
		r.triggerResync()
		return err
	}
	if res.Version != snap.Version() {
		return fmt.Errorf("vault 确认的快照版本 %d 与发送版本 %d 不一致", res.Version, snap.Version())
	}
	r.setConfirmedSnapshot(snap)
	if m := r.managerPtr(); m != nil && snap.Version() < m.Version() {
		r.triggerResync()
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
	if err := r.acquirePush(ctx); err != nil {
		return err
	}
	defer r.releasePush()
	m := r.managerPtr()
	if m == nil {
		return errors.New("凭据管理器未初始化")
	}
	// Read the snapshot after acquiring pushSem so a concurrently committed
	// version is never overwritten by an older one sent later.
	snap := m.Snapshot()
	if err := r.sendSnapshot(ctx, snap); err != nil {
		return err
	}
	if err := m.NoteVaultSynced(snap.Version()); err != nil {
		return err
	}
	return nil
}

func (r *Runtime) resyncLoop(done chan struct{}) {
	defer close(done)
	backoff := vaultSyncRetryInitial
	for {
		select {
		case <-r.resyncCh:
		case <-r.stopCh:
			return
		}
		for {
			if r.isStopping() {
				return
			}
			m := r.managerPtr()
			if m == nil {
				break
			}
			if m.Status().Synced {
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
			if m.Status().Synced {
				break
			}
		}
	}
}

func (r *Runtime) syncSnapshot(ctx context.Context, snap *Snapshot) error {
	r.setLastSnapshot(snap)
	if r.isStopping() {
		return errRuntimeStopping
	}
	if err := r.pushSnapshot(ctx, snap); err != nil {
		r.log.Warn("credential snapshot sync failed", "version", snap.Version(), "err", err)
		r.triggerResync()
		return err
	}
	r.log.Info("credential snapshot synced to vault", "version", snap.Version())
	if ctx.Err() != nil {
		// Manager timed out concurrently with this successful push; let the
		// resync loop record and re-check the current snapshot.
		r.triggerResync()
	}
	return nil
}

// removedCredentialHosts returns the removed credential's host suffixes
// before deletion when vault's confirmed snapshot matches beforeVersion.
// known is false when the confirmed snapshot version does not match, the
// credential is absent or it had no host restriction; callers then close all
// idle upstream connections.
func (r *Runtime) removedCredentialHosts(name string, beforeVersion int64) (hosts []string, known bool) {
	r.lastSnapMu.Lock()
	snap := r.confirmedSnap
	r.lastSnapMu.Unlock()
	if snap == nil || snap.Version() != beforeVersion {
		return nil, false
	}
	cred, ok := snap.Lookup(name)
	if !ok || len(cred.Hosts) == 0 {
		return nil, false
	}
	return append([]string{}, cred.Hosts...), true
}

func (r *Runtime) handleRemove(name string, version int64) {
	hosts, _ := r.removedCredentialHosts(name, version-1)
	// When the credential's hosts cannot be recovered from the previous
	// snapshot (or the credential had no host conditions), close all idle
	// upstream connections.
	if err := r.closeIdleConnections(hosts); err != nil {
		r.log.Warn("close idle upstream connections failed", "credential", name,
			"version", version, "err", err)
		return
	}
	r.log.Info("closed idle upstream connections", "credential", name, "version", version,
		"hosts", len(hosts))
}

func (r *Runtime) closeIdleConnections(hosts []string) error {
	r.mu.Lock()
	cc := r.active
	ready := r.ready
	r.mu.Unlock()
	if cc == nil || cc.conn == nil || !ready {
		return errors.New("vault 未连接或尚未就绪")
	}
	ctx, cancel := context.WithTimeout(r.ctx, vaultControlCallTimeout)
	defer cancel()
	params := CloseIdleConnectionsParams{Hosts: append([]string{}, hosts...)}
	var res AckResult
	if err := cc.conn.Call(ctx, MethodCloseIdleConnections, params, &res); err != nil {
		return fmt.Errorf("通知 vault 关闭空闲上游连接失败：%w", err)
	}
	if !res.OK {
		return errors.New("vault 未确认关闭空闲上游连接")
	}
	return nil
}

func (r *Runtime) clearHosts(ctx context.Context) error {
	var auditGen uint64
	commitClear := func(bool) {}
	if r.endpoint != nil {
		auditGen, commitClear = r.endpoint.beginHostsClear()
	}
	r.mu.Lock()
	cc := r.active
	ready := r.ready
	r.mu.Unlock()
	if cc == nil || cc.conn == nil || !ready {
		r.log.Warn("vault not connected during hosts clear; clearing audit database locally", "generation", auditGen)
		commitClear(true)
		return nil
	}
	var res AckResult
	if err := cc.conn.Call(ctx, MethodHostsClear, HostsClearParams{AuditGeneration: auditGen}, &res); err != nil {
		commitClear(false)
		return fmt.Errorf("通知 vault 清空主机上报状态失败：%w", err)
	}
	if !res.OK {
		commitClear(false)
		return errors.New("vault 未确认清空主机上报状态")
	}
	commitClear(true)
	return nil
}

func prepareVaultDirs(paths layout.Paths, users *layout.Users) error {
	if err := ensureOwnedDir(paths.VaultDir, 0o750, users.Root.UID, users.VaultGroup, users); err != nil {
		return err
	}
	if err := ensureOwnedDir(paths.VaultCADir, 0o755, users.Root.UID, users.Root.GID, users); err != nil {
		return err
	}
	return nil
}

// prepareVaultLog creates the vault.log file with root ownership and mode
// 0600 explicitly, independent of the daemon's umask (VAULT_DESIGN 8.2).
func (r *Runtime) prepareVaultLog() error {
	logDir := filepath.Dir(r.paths.VaultLog)
	if err := ensureOwnedDir(logDir, 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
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

func (r *Runtime) installTrust() error {
	certDir := filepath.Dir(r.paths.VaultRootCert)
	if err := ensureOwnedDir(certDir, 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
		return err
	}
	if err := writeRootOwnedFileAtomic(r.paths.VaultRootCert, r.caCertPEM, 0o644, r.users); err != nil {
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
	if err := ensureOwnedDir(r.paths.VaultCADir, 0o755, r.users.Root.UID, r.users.Root.GID, r.users); err != nil {
		return err
	}
	if err := writeRootOwnedFileAtomic(r.paths.VaultCABundle, systemPEM, 0o644, r.users); err != nil {
		return err
	}
	r.log.Info("vault CA trust configured", "rootCert", r.paths.VaultRootCert, "caBundle", r.paths.VaultCABundle)
	return nil
}

func writeRootOwnedFileAtomic(path string, data []byte, mode os.FileMode, users *layout.Users) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".bearbot-vault-*.tmp")
	if err != nil {
		return fmt.Errorf("创建 %s 的临时文件失败：%w", path, err)
	}
	name := tmp.Name()
	removeTemp := true
	defer func() {
		if removeTemp {
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := users.FchownIDs(tmp, users.Root.UID, users.Root.GID); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return fmt.Errorf("修改 %s 的权限失败：%w", path, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	if err := os.Rename(name, path); err != nil {
		return fmt.Errorf("写入 %s 失败：%w", path, err)
	}
	removeTemp = false
	return nil
}

func removeIfExists(path string) error {
	err := os.Remove(path)
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("删除 %s 失败：%w", path, err)
}

func removeTrustFiles(paths layout.Paths) (bool, error) {
	removed := false
	for _, path := range []string{paths.VaultRootCert, paths.VaultCABundle} {
		err := os.Remove(path)
		switch {
		case err == nil:
			removed = true
		case errors.Is(err, os.ErrNotExist):
		default:
			return removed, fmt.Errorf("删除 %s 失败：%w", path, err)
		}
	}
	return removed, nil
}

func lookupRootCommand(name string) (string, error) {
	for _, dir := range strings.Split(layout.RootPATH, ":") {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("检查命令 %s 失败：%w", candidate, err)
		}
		if info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("在 %s 中找不到 %s 命令", layout.RootPATH, name)
}

func runUpdateCACertificatesCommand(paths layout.Paths, fresh bool) error {
	bin, err := lookupRootCommand("update-ca-certificates")
	if err != nil {
		return err
	}
	var args []string
	if fresh {
		args = append(args, "--fresh")
	}
	ctx, cancel := context.WithTimeout(context.Background(), updateCACommandTimeout)
	defer cancel()
	if _, err := proc.RunChecked(ctx, proc.RunSpec{
		Path:    bin,
		Args:    args,
		Env:     paths.RootEnv(),
		Dir:     "/",
		Timeout: updateCACommandTimeout,
	}); err != nil {
		return fmt.Errorf("运行 update-ca-certificates 失败：%w", err)
	}
	return nil
}

// slogPrintf adapts slog to the jsonrpc2 logger.
type slogPrintf struct{ log *slog.Logger }

func (l slogPrintf) Printf(format string, v ...any) {
	l.log.Warn(fmt.Sprintf(format, v...))
}
