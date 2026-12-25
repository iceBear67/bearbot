package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"bearbot/daemon/internal/agent"
	"bearbot/daemon/internal/api"
	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/gateway"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/proc"
	"bearbot/daemon/internal/snapshot"
	"bearbot/daemon/internal/state"
	"bearbot/daemon/internal/testenv"
	"bearbot/daemon/internal/ui"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == snapshot.HelperCommand {
		if err := snapshot.RunHelper(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestCommandsIncludeManagementSubcommands(t *testing.T) {
	var stdout, stderr bytes.Buffer
	root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
	root.SetOut(&stdout)
	root.SetErr(&stderr)
	root.AddCommand(Commands(func() (*Client, error) {
		return nil, errors.New("unexpected client call")
	})...)

	names := map[string]bool{}
	for _, c := range root.Commands() {
		names[c.Name()] = true
	}
	for _, want := range []string{"status", "logs", "admin", "restart", "incident", "repair", "resume", "rollback", "snapshot", "vault", "ui"} {
		if !names[want] {
			t.Fatalf("Commands is missing %q", want)
		}
	}
	logs, _, err := root.Find([]string{"logs"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs.Use, "vault") || !strings.Contains(logs.Long, "vault") || !strings.Contains(logs.Use, "ui") {
		t.Fatalf("logs command must mention vault and ui: Use=%q Long=%q", logs.Use, logs.Long)
	}
	root.SetArgs([]string{"vault", "--help"})
	if err := root.Execute(); err != nil {
		t.Fatalf("vault --help: %v\n%s\n%s", err, stdout.String(), stderr.String())
	}
	for _, sub := range []string{"add", "update", "rotate", "get", "list", "remove", "status", "hosts"} {
		if !strings.Contains(stdout.String(), sub) {
			t.Fatalf("vault --help is missing %q:\n%s", sub, stdout.String())
		}
	}
	stdout.Reset()
	root.SetArgs([]string{"ui", "--help"})
	if err := root.Execute(); err != nil {
		t.Fatalf("ui --help: %v", err)
	}
	for _, sub := range []string{"approve", "passkey"} {
		if !strings.Contains(stdout.String(), sub) {
			t.Fatalf("ui --help is missing %q:\n%s", sub, stdout.String())
		}
	}
}

func startRealAdminServer(t *testing.T) (string, *api.Server, *ui.AuthManager) {
	t.Helper()
	e := testenv.New(t)
	u := e.Users(t)
	if err := os.MkdirAll(filepath.Dir(e.Paths.RunDir), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, d := range e.Paths.Dirs() {
		if _, err := layout.EnsureDir(d, u); err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.Load(e.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	repo, err := snapshot.Open(e.Paths, u, cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := repo.Init(ctx); err != nil {
		t.Fatal(err)
	}
	e.WriteFile(t, "/bearbot/workspace/.pi/extensions/sample.ts", "export default function () {}\n")
	if _, err := repo.Commit(ctx, snapshot.ApplyTag(1), snapshot.Message{Summary: "add sample"}); err != nil {
		t.Fatal(err)
	}

	gw, err := gateway.New(gateway.Options{Paths: e.Paths, Users: u, Config: cfg, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	sup := agent.New(agent.Options{
		Paths: e.Paths, Users: u, Config: cfg, Repo: repo, Gateway: gw, Logger: log, State: state.New(),
	})
	dlog := proc.NewLogWriter(e.Paths.DaemonLog, 100)
	_, _ = dlog.Write([]byte("daemon-line-1\ndaemon-line-2\ndaemon-line-3\n"))

	authStore, err := ui.OpenAuthStore(filepath.Join(t.TempDir(), "ui-auth.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	authMgr, err := ui.NewAuthManager(config.UI{
		Enabled:       true,
		Listen:        "127.0.0.1:18080",
		BaseURL:       "http://localhost:18080",
		Passkey:       true,
		RPName:        "bearbot",
		SessionTTL:    time.Hour,
		LoginTokenTTL: 5 * time.Minute,
	}, authStore, ui.NewHub(), log)
	if err != nil {
		t.Fatal(err)
	}

	srv := &api.Server{
		Sup:       sup,
		Gateway:   gw,
		UIAuth:    authMgr,
		Paths:     e.Paths,
		Config:    cfg,
		Log:       log,
		DaemonLog: dlog,
		Ctx:       ctx,
	}
	ln, err := api.ListenUnix(e.Paths.AdminSock, 0o600, u.Root.UID, u.Root.GID, u)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := api.NewHTTPServer(srv.AdminHandler(), log)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = httpSrv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = httpSrv.Close()
		<-done
		_ = dlog.Close()
		_ = authStore.Close()
		_ = gw.Stop(time.Second)
		_ = sup.Close()
	})
	return e.Paths.AdminSock, srv, authMgr
}

func TestClientAndCommandsAgainstRealAdminServer(t *testing.T) {
	sock, srv, authMgr := startRealAdminServer(t)

	runCLI := func(ctx context.Context, args ...string) (string, error) {
		var out bytes.Buffer
		root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
		root.AddCommand(Commands(func() (*Client, error) {
			return &Client{Socket: sock, Out: &out}, nil
		})...)
		root.SetArgs(args)
		err := root.ExecuteContext(ctx)
		return out.String(), err
	}

	// 1. Multi-line NDJSON streaming on status, logs -n, snapshot list, snapshot diff, and ui approve/passkey list.
	out, err := runCLI(context.Background(), "status")
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	for _, want := range []string{"gateway：", "agent：stopped", "Web UI：未启用"} {
		if !strings.Contains(out, want) {
			t.Fatalf("status output missing %q:\n%s", want, out)
		}
	}

	out, err = runCLI(context.Background(), "logs", "daemon", "-n", "2")
	if err != nil {
		t.Fatalf("logs daemon -n 2 failed: %v", err)
	}
	if out != "daemon-line-2\ndaemon-line-3\n" {
		t.Fatalf("logs daemon -n 2 = %q, want last 2 lines", out)
	}

	out, err = runCLI(context.Background(), "snapshot", "list")
	if err != nil || !strings.Contains(out, "apply/1") || !strings.Contains(out, "init") {
		t.Fatalf("snapshot list = %q, err=%v", out, err)
	}

	out, err = runCLI(context.Background(), "snapshot", "diff", "init", "apply/1")
	if err != nil || !strings.Contains(out, "sample.ts") {
		t.Fatalf("snapshot diff = %q, err=%v", out, err)
	}

	out, err = runCLI(context.Background(), "ui", "passkey", "list")
	if err != nil || !strings.Contains(out, "还没有已注册的 Passkey 设备") {
		t.Fatalf("ui passkey list = %q, err=%v", out, err)
	}

	ch, err := authMgr.CreateChallenge(ui.PurposePasskeyRegister, "CLI Device", "browser-sec")
	if err != nil {
		t.Fatal(err)
	}
	out, err = runCLI(context.Background(), "ui", "approve", ch.Token)
	if err != nil || !strings.Contains(out, "CLI Device") {
		t.Fatalf("ui approve = %q, err=%v", out, err)
	}

	// 2. Live follow stream with context cancellation delivers newly written lines.
	followCtx, followCancel := context.WithCancel(context.Background())
	var followBuf bytes.Buffer
	lineCh := make(chan struct{}, 1)
	client := &Client{
		Socket: sock,
		Out: writerFunc(func(p []byte) (int, error) {
			n, werr := followBuf.Write(p)
			if strings.Contains(followBuf.String(), "daemon-line-live") {
				select {
				case lineCh <- struct{}{}:
				default:
				}
			}
			return n, werr
		}),
	}
	followErr := make(chan error, 1)
	go func() {
		followErr <- client.Do(followCtx, http.MethodGet, "/admin/v1/logs?target=daemon&n=1&follow=1", nil)
	}()
	// Wait briefly until initial tail is flushed, then write a live line and cancel once observed.
	deadline := time.After(5 * time.Second)
	for {
		_, _ = srv.DaemonLog.Write([]byte("daemon-line-live\n"))
		select {
		case <-lineCh:
			followCancel()
			goto followed
		case <-time.After(20 * time.Millisecond):
		case <-deadline:
			followCancel()
			t.Fatalf("follow stream did not receive live line; got %q", followBuf.String())
		}
	}
followed:
	if err := <-followErr; err == nil {
		t.Fatal("expected follow stream to stop with context error after cancel")
	}

	// 3. Server error responses (done:true, ok:false) propagate real errors from AdminHandler.
	if _, err := runCLI(context.Background(), "restart"); err == nil || !strings.Contains(err.Error(), "stopped") {
		t.Fatalf("restart in stopped state err = %v", err)
	}
	if _, err := runCLI(context.Background(), "repair", "--force", "check", "ext"); err == nil || !strings.Contains(err.Error(), "stopped") {
		t.Fatalf("repair --force in stopped state err = %v", err)
	}
	if _, err := runCLI(context.Background(), "rollback", "apply/1"); err == nil || !strings.Contains(err.Error(), "stopped") {
		t.Fatalf("rollback in stopped state err = %v", err)
	}
	if _, err := runCLI(context.Background(), "admin", "token", "--ttl", "not-a-ttl"); err == nil || !strings.Contains(err.Error(), "不是有效的时长") {
		t.Fatalf("admin token invalid ttl err = %v", err)
	}
	if _, err := runCLI(context.Background(), "logs", "bogus"); err == nil || !strings.Contains(err.Error(), "bogus") {
		t.Fatalf("logs bogus err = %v", err)
	}

	var unknownOut bytes.Buffer
	c := &Client{Socket: sock, Out: &unknownOut}
	if err := c.Do(context.Background(), http.MethodGet, "/admin/v1/no-such-endpoint", nil); err == nil || !strings.Contains(err.Error(), "没有这个接口") {
		t.Fatalf("unknown endpoint err = %v", err)
	}

	// 4. Unreachable socket returns connection error.
	badClient := &Client{Socket: filepath.Join(t.TempDir(), "missing.sock"), Out: &unknownOut}
	if err := badClient.Do(context.Background(), http.MethodGet, "/admin/v1/status", nil); err == nil || !strings.Contains(err.Error(), "无法连接") {
		t.Fatalf("missing sock err = %v", err)
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }
