package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"bearbot/daemon/internal/config"
	"bearbot/daemon/internal/layout"
	"bearbot/daemon/internal/vault"
)

func newTestLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func newTestVaultRuntime(t *testing.T, enabled bool) (*vault.Runtime, layout.Paths) {
	t.Helper()
	paths, err := layout.NewPaths(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	text := "[platforms.telegram]\nenabled = false\n"
	if enabled {
		text += "[vault]\nenabled = true\n"
	}
	cfg, err := config.Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	rt, err := vault.NewRuntime(vault.RuntimeOptions{
		Paths:  paths,
		Users:  users,
		Config: cfg,
		Logger: newTestLogger(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return rt, paths
}

func newTestVaultManager(t *testing.T, opts vault.ManagerOptions) *vault.Manager {
	t.Helper()
	store, err := vault.OpenStore(filepath.Join(t.TempDir(), "vault.db"), vault.StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	mgr, err := vault.NewManager(store, opts)
	if err != nil {
		t.Fatal(err)
	}
	return mgr
}

func startAdminTestServer(t *testing.T, s *Server) (string, *bytes.Buffer) {
	t.Helper()
	logs := &bytes.Buffer{}
	if s.Log == nil {
		s.Log = slog.New(slog.NewTextHandler(logs, nil))
	}
	if s.Ctx == nil {
		s.Ctx = context.Background()
	}
	sock := filepath.Join(t.TempDir(), "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := NewHTTPServer(s.AdminHandler(), s.Log)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
		<-done
	})
	return sock, logs
}

func unixHTTPClient(sock string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}}
}

type adminAnswer struct {
	lines []string
	ok    bool
	err   string
}

func callAdminTest(t *testing.T, client *http.Client, method, path, body string) adminAnswer {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, "http://bearbotd"+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("%s %s: status %d", method, path, resp.StatusCode)
	}
	var res adminAnswer
	dec := json.NewDecoder(resp.Body)
	for {
		var rec struct {
			Line  *string `json:"line"`
			Done  bool    `json:"done"`
			OK    bool    `json:"ok"`
			Error string  `json:"error"`
		}
		if err := dec.Decode(&rec); err != nil {
			if errors.Is(err, io.EOF) {
				t.Fatalf("%s %s: answer ended without done record (lines %q)", method, path, res.lines)
			}
			t.Fatalf("%s %s: %v", method, path, err)
		}
		if rec.Done {
			res.ok, res.err = rec.OK, rec.Error
			return res
		}
		if rec.Line == nil {
			t.Fatalf("%s %s: record without line or done", method, path)
		}
		res.lines = append(res.lines, *rec.Line)
	}
}

func TestVaultEndpointsUnavailable(t *testing.T) {
	cases := []struct {
		name  string
		vault func(*testing.T) *vault.Runtime
	}{
		{"nil runtime", func(*testing.T) *vault.Runtime { return nil }},
		{"disabled runtime", func(t *testing.T) *vault.Runtime { rt, _ := newTestVaultRuntime(t, false); return rt }},
		{"enabled without manager", func(t *testing.T) *vault.Runtime { rt, _ := newTestVaultRuntime(t, true); return rt }},
	}
	endpoints := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/admin/v1/vault/enabled", ""},
		{http.MethodPost, "/admin/v1/vault/add", `{"name":"github","secret":"s3cret"}`},
		{http.MethodPost, "/admin/v1/vault/update", `{"name":"github","hosts":["example.com"]}`},
		{http.MethodPost, "/admin/v1/vault/update", `{}`},
		{http.MethodPost, "/admin/v1/vault/rotate", `{"name":"github","secret":"s3cret"}`},
		{http.MethodPost, "/admin/v1/vault/get", `{"name":"github"}`},
		{http.MethodPost, "/admin/v1/vault/get", `{}`},
		{http.MethodPost, "/admin/v1/vault/list", `{}`},
		{http.MethodPost, "/admin/v1/vault/remove", `{"name":"github"}`},
		{http.MethodGet, "/admin/v1/vault/status", ""},
		{http.MethodGet, "/admin/v1/vault/hosts", ""},
		{http.MethodPost, "/admin/v1/vault/hosts/clear", `{}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rt := c.vault(t)
			sock, logs := startAdminTestServer(t, &Server{Vault: rt})
			client := unixHTTPClient(sock)
			for _, ep := range endpoints {
				res := callAdminTest(t, client, ep.method, ep.path, ep.body)
				if res.ok || res.err != "凭据库未启用" || len(res.lines) != 0 {
					t.Fatalf("%s %s = ok %v err %q lines %q", ep.method, ep.path, res.ok, res.err, res.lines)
				}
			}
			if strings.Contains(logs.String(), "s3cret") {
				t.Fatalf("secret written to admin log: %s", logs.String())
			}
		})
	}
}

func TestVaultEndpointsStrictJSON(t *testing.T) {
	sock, _ := startAdminTestServer(t, &Server{})
	client := unixHTTPClient(sock)
	cases := []struct {
		path string
		body string
	}{
		{"/admin/v1/vault/add", `{"name":"x","unknown":1}`},
		{"/admin/v1/vault/update", `{"name":"x","hosts":"example.com"}`},
		{"/admin/v1/vault/rotate", `{"name":"x","secret":1}`},
		{"/admin/v1/vault/get", `{"name":"x","reveal":"yes"}`},
		{"/admin/v1/vault/list", `{"extra":true}`},
		{"/admin/v1/vault/remove", `{"name":1}`},
		{"/admin/v1/vault/hosts/clear", `{"extra":true}`},
		{"/admin/v1/vault/add", `{`},
	}
	for _, c := range cases {
		res := callAdminTest(t, client, http.MethodPost, c.path, c.body)
		if res.ok || !strings.Contains(res.err, "请求不是有效的 JSON") {
			t.Fatalf("%s %s = ok %v err %q", c.path, c.body, res.ok, res.err)
		}
	}
	for _, path := range []string{"/admin/v1/vault/status", "/admin/v1/vault/hosts"} {
		res := callAdminTest(t, client, http.MethodGet, path, `{"extra":true}`)
		if res.ok || !strings.Contains(res.err, "请求不是有效的 JSON") {
			t.Fatalf("GET %s with body = ok %v err %q", path, res.ok, res.err)
		}
	}
}

func TestAdminLogsVaultDisabled(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "vault.log")
	if err := os.WriteFile(logPath, []byte("should not be read\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	disabledRT, _ := newTestVaultRuntime(t, false)
	for _, rt := range []*vault.Runtime{nil, disabledRT} {
		sock, _ := startAdminTestServer(t, &Server{Vault: rt, Paths: layout.Paths{VaultLog: logPath}})
		client := unixHTTPClient(sock)
		res := callAdminTest(t, client, http.MethodGet, "/admin/v1/logs?target=vault&n=10&follow=0", "")
		if res.ok || res.err != "凭据库未启用" {
			t.Fatalf("logs vault = ok %v err %q", res.ok, res.err)
		}
	}
	sock, _ := startAdminTestServer(t, &Server{Paths: layout.Paths{VaultLog: logPath}})
	client := unixHTTPClient(sock)
	res := callAdminTest(t, client, http.MethodGet, "/admin/v1/logs?target=bogus&n=10&follow=0", "")
	if res.ok || !strings.Contains(res.err, "daemon、gateway、agent、vault、ui 或 recovery:<故障id>") {
		t.Fatalf("logs bogus = ok %v err %q", res.ok, res.err)
	}
}

func TestAdminLogsVaultTailAndFollow(t *testing.T) {
	rt, paths := newTestVaultRuntime(t, true)
	if _, err := rt.Log().Write([]byte("vault line 1\nvault line 2\n")); err != nil {
		t.Fatal(err)
	}
	sock, _ := startAdminTestServer(t, &Server{Vault: rt, Paths: paths})
	client := unixHTTPClient(sock)

	tail := callAdminTest(t, client, http.MethodGet, "/admin/v1/logs?target=vault&n=10&follow=0", "")
	if !tail.ok || tail.err != "" {
		t.Fatalf("tail vault log = ok %v err %q", tail.ok, tail.err)
	}
	if !slices.Equal(tail.lines, []string{"vault line 1", "vault line 2"}) {
		t.Fatalf("tail lines = %q", tail.lines)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://bearbotd/admin/v1/logs?target=vault&n=1&follow=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	dec := json.NewDecoder(resp.Body)
	readLine := func() string {
		t.Helper()
		for {
			var rec struct {
				Line *string `json:"line"`
				Done bool    `json:"done"`
				OK   bool    `json:"ok"`
				Err  string  `json:"error"`
			}
			if err := dec.Decode(&rec); err != nil {
				t.Fatalf("read follow line: %v", err)
			}
			if rec.Done {
				t.Fatalf("follow ended early: ok %v err %q", rec.OK, rec.Err)
			}
			if rec.Line == nil {
				t.Fatal("record without line")
			}
			return *rec.Line
		}
	}
	if got := readLine(); got != "vault line 2" {
		t.Fatalf("first followed line = %q", got)
	}
	if _, err := rt.Log().Write([]byte("vault line 3\n")); err != nil {
		t.Fatal(err)
	}
	if got := readLine(); got != "vault line 3" {
		t.Fatalf("followed line = %q", got)
	}
	cancel()
}

func TestVaultStatusLines(t *testing.T) {
	pid := 123
	started := time.Unix(1700000000, 0)
	stopped := vault.RuntimeInfo{Enabled: true, Starts: 1}
	cases := []struct {
		name    string
		info    vault.RuntimeInfo
		st      *vault.Status
		want    []string
		notWant []string
	}{
		{
			name: "running unsynced with errors",
			info: vault.RuntimeInfo{Enabled: true, Running: true, Ready: true, Connected: true, PID: &pid, StartedAt: &started, Starts: 2, Restarts: 1, LastExit: "exit status 1"},
			st:   &vault.Status{Version: 5, VaultVersion: 3, LastSyncError: "同步超时", Audit: vault.AuditStatus{LastCleanupError: "磁盘已满", RetryScheduled: true}},
			want: []string{
				"凭据库：已启用",
				"vault 进程：运行中（PID 123，启动于 ",
				"启动次数：2，重启次数：1；最近退出：exit status 1",
				"vault 就绪：是，控制连接：已连接",
				"凭据版本：5，vault 已确认版本：3，尚未同步",
				"最近同步错误：同步超时",
				"主机审计：已暂停上报，已安排重试；最近清理错误：磁盘已满",
			},
		},
		{
			name:    "stopped synced",
			info:    stopped,
			st:      &vault.Status{Version: 5, VaultVersion: 5, Synced: true, Audit: vault.AuditStatus{Accepting: true}},
			want:    []string{"vault 进程：未运行", "启动次数：1，重启次数：0；最近退出：无", "vault 就绪：否，控制连接：未连接", "凭据版本：5，vault 已确认版本：5，已同步", "主机审计：接受上报"},
			notWant: []string{"尚未同步", "最近同步错误"},
		},
		{
			name: "without manager",
			info: stopped,
			want: []string{"凭据管理器尚未就绪"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := strings.Join(vaultStatusLines(tc.info, tc.st), "\n")
			for _, w := range tc.want {
				if !strings.Contains(got, w) {
					t.Fatalf("status lines lack %q:\n%s", w, got)
				}
			}
			for _, nw := range tc.notWant {
				if strings.Contains(got, nw) {
					t.Fatalf("status lines unexpectedly contain %q:\n%s", nw, got)
				}
			}
		})
	}
}

func TestVaultUpdateBodyResolvesOmittedFields(t *testing.T) {
	mgr := newTestVaultManager(t, vault.ManagerOptions{})
	cases := []struct {
		name      string
		body      string
		wantHosts []string
		wantPaths []string
		wantPlace []string
		wantApply bool
		wantClean bool
	}{
		{"omitted keeps current", `{"name":"github"}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, true, true},
		{"null keeps current", `{"name":"github","hosts":null,"pathPrefixes":null,"placements":null,"applyToHttp":null,"cleanResponse":null}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, true, true},
		{"empty arrays clear", `{"name":"github","hosts":[],"pathPrefixes":[],"placements":[],"applyToHttp":false,"cleanResponse":false}`, []string{}, []string{}, []string{}, false, false},
		{"arrays replace", `{"name":"github","hosts":["example.com"],"placements":["header:authorization"]}`, []string{"example.com"}, []string{"/api"}, []string{"header:authorization"}, true, true},
		{"apply only", `{"name":"github","applyToHttp":false}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, false, true},
		{"clean response false only", `{"name":"github","cleanResponse":false}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, _ = mgr.Remove("github")
			if _, err := mgr.AddWithOptions("github", "sec", []string{"github.com"}, []string{"/api"}, []string{"body"}, true, true); err != nil {
				t.Fatal(err)
			}
			var body vaultUpdateBody
			if err := decode(strings.NewReader(c.body), &body); err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.UpdateFieldsWithOptions(body.Name, body.Hosts, body.PathPrefixes, body.Placements, body.ApplyToHTTP, body.CleanResponse); err != nil {
				t.Fatal(err)
			}
			got, err := mgr.Get("github", false)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(got.Hosts, c.wantHosts) || !slices.Equal(got.PathPrefixes, c.wantPaths) ||
				!slices.Equal(got.Placements, c.wantPlace) || got.ApplyToHTTP != c.wantApply || got.CleanResponse != c.wantClean {
				t.Fatalf("got = %q %q %q apply=%v clean=%v, want %q %q %q apply=%v clean=%v",
					got.Hosts, got.PathPrefixes, got.Placements, got.ApplyToHTTP, got.CleanResponse,
					c.wantHosts, c.wantPaths, c.wantPlace, c.wantApply, c.wantClean)
			}
		})
	}
}

func TestVaultConcurrentUpdateFieldsPreservesBothChanges(t *testing.T) {
	firstSyncEntered := make(chan struct{})
	releaseFirstSync := make(chan struct{})
	var syncOnce sync.Once
	mgr := newTestVaultManager(t, vault.ManagerOptions{
		Sync: func(ctx context.Context, snap *vault.Snapshot) error {
			if snap.Version() == 2 {
				syncOnce.Do(func() {
					close(firstSyncEntered)
					<-releaseFirstSync
				})
			}
			return nil
		},
	})
	if _, err := mgr.AddWithOptions("github", "sec", nil, nil, nil, true, false); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	errCh := make(chan error, 2)
	go func() {
		defer wg.Done()
		hosts := []string{"api.github.com"}
		paths := []string{"/v1"}
		_, err := mgr.UpdateFieldsWithOptions("github", &hosts, &paths, nil, nil, nil)
		errCh <- err
	}()
	<-firstSyncEntered
	secondLaunched := make(chan struct{})
	go func() {
		defer wg.Done()
		close(secondLaunched)
		placements := []string{"header:authorization"}
		apply := false
		_, err := mgr.UpdateFieldsWithOptions("github", nil, nil, &placements, &apply, nil)
		errCh <- err
	}()
	<-secondLaunched
	close(releaseFirstSync)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatal(err)
		}
	}
	got, err := mgr.Get("github", false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Hosts, []string{"api.github.com"}) ||
		!slices.Equal(got.PathPrefixes, []string{"/v1"}) ||
		!slices.Equal(got.Placements, []string{"header:authorization"}) ||
		got.ApplyToHTTP {
		t.Fatalf("并发更新丢失字段：%#v", got)
	}
}

func TestVaultConcurrentRemoveAddUpdateDoesNotRestoreOldFields(t *testing.T) {
	removeEntered := make(chan struct{})
	releaseRemove := make(chan struct{})
	var once sync.Once
	mgr := newTestVaultManager(t, vault.ManagerOptions{
		Sync: func(ctx context.Context, snap *vault.Snapshot) error {
			if snap.Version() == 2 {
				once.Do(func() {
					close(removeEntered)
					<-releaseRemove
				})
			}
			return nil
		},
	})
	if _, err := mgr.AddWithOptions("dup", "old-sec", nil, nil, nil, true, false); err != nil {
		t.Fatal(err)
	}

	var (
		wg        sync.WaitGroup
		removeErr error
		addErr    error
		updateErr error
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, removeErr = mgr.Remove("dup")
	}()
	<-removeEntered
	addLaunched := make(chan struct{})
	updateLaunched := make(chan struct{})
	go func() {
		defer wg.Done()
		close(addLaunched)
		_, addErr = mgr.AddWithOptions("dup", "new-sec", []string{"narrow.example.com"}, []string{"/strict"}, []string{"header:x-api-key"}, false, false)
	}()
	go func() {
		defer wg.Done()
		close(updateLaunched)
		apply := false
		_, updateErr = mgr.UpdateFieldsWithOptions("dup", nil, nil, nil, &apply, nil)
	}()
	<-addLaunched
	<-updateLaunched
	close(releaseRemove)
	wg.Wait()

	if removeErr != nil {
		t.Fatalf("Remove error: %v", removeErr)
	}
	if addErr != nil {
		t.Fatalf("Add error: %v", addErr)
	}
	if updateErr != nil && !strings.Contains(updateErr.Error(), "不存在") {
		t.Fatalf("unexpected Update error: %v", updateErr)
	}

	got, err := mgr.Get("dup", false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Hosts, []string{"narrow.example.com"}) ||
		!slices.Equal(got.PathPrefixes, []string{"/strict"}) ||
		!slices.Equal(got.Placements, []string{"header:x-api-key"}) ||
		got.ApplyToHTTP {
		t.Fatalf("同名重建与并发更新放宽了条件：%#v", got)
	}
}

func TestVaultWriteStatusRuntimeStates(t *testing.T) {
	disabledRT, _ := newTestVaultRuntime(t, false)
	enabledNoMgrRT, _ := newTestVaultRuntime(t, true)
	for _, tc := range []struct {
		name string
		s    *Server
		want string
	}{
		{"nil runtime", &Server{}, "凭据库：不可用"},
		{"disabled", &Server{Vault: disabledRT}, "凭据库：未启用"},
		{"enabled without manager", &Server{Vault: enabledNoMgrRT}, "凭据管理器尚未就绪"},
	} {
		rec := httptest.NewRecorder()
		out := newStream(rec)
		tc.s.writeVaultStatus(out)
		if !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("writeVaultStatus(%s) = %q, want %q", tc.name, rec.Body.String(), tc.want)
		}
	}
}
