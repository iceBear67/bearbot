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

func newTestVaultRuntime(t *testing.T, enabled bool) *vault.Runtime {
	t.Helper()
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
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
	return rt
}

// startAdminTestServer serves s.AdminHandler over a real unix socket.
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
		{"disabled runtime", func(t *testing.T) *vault.Runtime { return newTestVaultRuntime(t, false) }},
		{"enabled without manager", func(t *testing.T) *vault.Runtime { return newTestVaultRuntime(t, true) }},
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
		// A GET with a JSON body is parsed strictly as an empty object.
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
	for _, rt := range []*vault.Runtime{nil, newTestVaultRuntime(t, false)} {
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
	if res.ok || !strings.Contains(res.err, "daemon、gateway、agent、vault 或 recovery:<故障id>") {
		t.Fatalf("logs bogus = ok %v err %q", res.ok, res.err)
	}
}

func TestAdminLogsVaultTailAndFollow(t *testing.T) {
	root := t.TempDir()
	paths, err := layout.NewPaths(root)
	if err != nil {
		t.Fatal(err)
	}
	users, err := layout.LookupUsers(true)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Parse([]byte("[platforms.telegram]\nenabled = false\n[vault]\nenabled = true\n"))
	if err != nil {
		t.Fatal(err)
	}
	rt, err := vault.NewRuntime(vault.RuntimeOptions{Paths: paths, Users: users, Config: cfg, Logger: newTestLogger()})
	if err != nil {
		t.Fatal(err)
	}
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
	info := vault.RuntimeInfo{
		Enabled:   true,
		Running:   true,
		Ready:     true,
		Connected: true,
		PID:       &pid,
		StartedAt: &started,
		Starts:    2,
		Restarts:  1,
		LastExit:  "exit status 1",
	}
	st := vault.Status{
		Version:       5,
		VaultVersion:  3,
		Synced:        false,
		LastSyncError: "同步超时",
		Audit: vault.AuditStatus{
			Accepting:        false,
			LastCleanupError: "磁盘已满",
			RetryScheduled:   true,
		},
	}
	got := strings.Join(vaultStatusLines(info, &st), "\n")
	for _, want := range []string{
		"凭据库：已启用",
		"vault 进程：运行中（PID 123，启动于 ",
		"启动次数：2，重启次数：1；最近退出：exit status 1",
		"vault 就绪：是，控制连接：已连接",
		"凭据版本：5，vault 已确认版本：3，尚未同步",
		"最近同步错误：同步超时",
		"主机审计：已暂停上报，已安排重试；最近清理错误：磁盘已满",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("status lines lack %q:\n%s", want, got)
		}
	}

	synced := vault.Status{Version: 5, VaultVersion: 5, Synced: true, Audit: vault.AuditStatus{Accepting: true}}
	stopped := vault.RuntimeInfo{Enabled: true, Starts: 1}
	got = strings.Join(vaultStatusLines(stopped, &synced), "\n")
	for _, want := range []string{
		"vault 进程：未运行",
		"启动次数：1，重启次数：0；最近退出：无",
		"vault 就绪：否，控制连接：未连接",
		"凭据版本：5，vault 已确认版本：5，已同步",
		"主机审计：接受上报",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("status lines lack %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "尚未同步") || strings.Contains(got, "最近同步错误") {
		t.Fatalf("synced status contains stale sync errors:\n%s", got)
	}

	got = strings.Join(vaultStatusLines(stopped, nil), "\n")
	if !strings.Contains(got, "凭据管理器尚未就绪") {
		t.Fatalf("status lines without manager:\n%s", got)
	}
}

func TestVaultUpdateBodyResolvesOmittedFields(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "vault.db")
	store, err := vault.OpenStore(dbPath, vault.StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	mgr, err := vault.NewManager(store, vault.ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name      string
		body      string
		wantHosts []string
		wantPaths []string
		wantPlace []string
		wantApply bool
	}{
		{"omitted keeps current", `{"name":"github"}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, true},
		{"null keeps current", `{"name":"github","hosts":null,"pathPrefixes":null,"placements":null,"applyToHttp":null}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, true},
		{"empty arrays clear", `{"name":"github","hosts":[],"pathPrefixes":[],"placements":[],"applyToHttp":false}`, []string{}, []string{}, []string{}, false},
		{"arrays replace", `{"name":"github","hosts":["example.com"],"placements":["header:authorization"]}`, []string{"example.com"}, []string{"/api"}, []string{"header:authorization"}, true},
		{"apply only", `{"name":"github","applyToHttp":false}`, []string{"github.com"}, []string{"/api"}, []string{"body"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, _ = mgr.Remove("github")
			if _, err := mgr.Add("github", "sec", []string{"github.com"}, []string{"/api"}, []string{"body"}, true); err != nil {
				t.Fatal(err)
			}
			var body vaultUpdateBody
			if err := decode(strings.NewReader(c.body), &body); err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.UpdateFields(body.Name, body.Hosts, body.PathPrefixes, body.Placements, body.ApplyToHTTP); err != nil {
				t.Fatal(err)
			}
			got, err := mgr.Get("github", false)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(got.Hosts, c.wantHosts) || !slices.Equal(got.PathPrefixes, c.wantPaths) ||
				!slices.Equal(got.Placements, c.wantPlace) || got.ApplyToHTTP != c.wantApply {
				t.Fatalf("got = %q %q %q %v, want %q %q %q %v",
					got.Hosts, got.PathPrefixes, got.Placements, got.ApplyToHTTP,
					c.wantHosts, c.wantPaths, c.wantPlace, c.wantApply)
			}
		})
	}
}

func TestVaultConcurrentUpdateFieldsPreservesBothChanges(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "vault.db")
	store, err := vault.OpenStore(dbPath, vault.StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	firstSyncEntered := make(chan struct{})
	releaseFirstSync := make(chan struct{})
	var syncOnce sync.Once
	mgr, err := vault.NewManager(store, vault.ManagerOptions{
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
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Add("github", "sec", nil, nil, nil, true); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	errCh := make(chan error, 2)
	go func() {
		defer wg.Done()
		hosts := []string{"api.github.com"}
		paths := []string{"/v1"}
		_, err := mgr.UpdateFields("github", &hosts, &paths, nil, nil)
		errCh <- err
	}()
	<-firstSyncEntered
	go func() {
		defer wg.Done()
		placements := []string{"header:authorization"}
		apply := false
		_, err := mgr.UpdateFields("github", nil, nil, &placements, &apply)
		errCh <- err
	}()
	time.Sleep(30 * time.Millisecond)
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
	dbPath := filepath.Join(t.TempDir(), "vault.db")
	store, err := vault.OpenStore(dbPath, vault.StoreOptions{SkipOwnerCheck: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	removeEntered := make(chan struct{})
	releaseRemove := make(chan struct{})
	var once sync.Once
	mgr, err := vault.NewManager(store, vault.ManagerOptions{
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
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Add("dup", "old-sec", nil, nil, nil, true); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, _ = mgr.Remove("dup")
	}()
	<-removeEntered
	go func() {
		defer wg.Done()
		_, _ = mgr.Add("dup", "new-sec", []string{"narrow.example.com"}, []string{"/strict"}, []string{"header:x-api-key"}, false)
	}()
	go func() {
		defer wg.Done()
		apply := false
		_, _ = mgr.UpdateFields("dup", nil, nil, nil, &apply)
	}()
	time.Sleep(30 * time.Millisecond)
	close(releaseRemove)
	wg.Wait()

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

func TestCredentialConditions(t *testing.T) {
	hosts, paths, placements, httpText := credentialConditions(vault.Credential{})
	if hosts != "所有主机" || paths != "所有路径" || placements != "全部位置" || httpText != "否" {
		t.Fatalf("empty conditions = %q %q %q %q", hosts, paths, placements, httpText)
	}
	c := vault.Credential{
		Name:         "github",
		Dummy:        "bbv1_test",
		Hosts:        []string{"api.github.com", "github.com"},
		PathPrefixes: []string{"/", "/api"},
		Placements:   []string{"body", "header:authorization"},
		ApplyToHTTP:  true,
		UpdatedAt:    time.Unix(1700000000, 0),
	}
	hosts, paths, placements, httpText = credentialConditions(c)
	if hosts != "api.github.com、github.com" || paths != "/、/api" ||
		placements != "body、header:authorization" || httpText != "是" {
		t.Fatalf("populated conditions = %q %q %q %q", hosts, paths, placements, httpText)
	}
}
