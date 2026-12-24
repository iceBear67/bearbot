package vault

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sourcegraph/jsonrpc2"
)

type discardLogger struct{}

func (discardLogger) Printf(string, ...any) {}

type noopHandler struct{}

func (noopHandler) Handle(ctx context.Context, conn *jsonrpc2.Conn, req *jsonrpc2.Request) {
	if req.Notif {
		return
	}
	_ = conn.ReplyWithError(ctx, req.ID, &jsonrpc2.Error{
		Code:    jsonrpc2.CodeMethodNotFound,
		Message: "unexpected request: " + req.Method,
	})
}

func discardSlog() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func startControlServer(t *testing.T, endpoint jsonrpc2.Handler) (*jsonrpc2.Conn, func()) {
	t.Helper()
	dir, err := os.MkdirTemp("", "bvc")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "ctl.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		os.RemoveAll(dir)
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		nc, err := ln.Accept()
		if err != nil {
			return
		}
		serverConn := jsonrpc2.NewConn(ctx, jsonrpc2.NewPlainObjectStream(nc),
			jsonrpc2.AsyncHandler(endpoint), jsonrpc2.SetLogger(discardLogger{}))
		<-ctx.Done()
		_ = serverConn.Close()
	}()
	nc, err := net.Dial("unix", sock)
	if err != nil {
		cancel()
		ln.Close()
		<-serverDone
		os.RemoveAll(dir)
		t.Fatal(err)
	}
	clientConn := jsonrpc2.NewConn(ctx, jsonrpc2.NewPlainObjectStream(nc),
		jsonrpc2.AsyncHandler(noopHandler{}), jsonrpc2.SetLogger(discardLogger{}))
	var once sync.Once
	cleanup := func() {
		once.Do(func() {
			_ = clientConn.Close()
			cancel()
			_ = ln.Close()
			<-serverDone
			_ = os.RemoveAll(dir)
		})
	}
	return clientConn, cleanup
}

func TestControlEndpointMethodNotFound(t *testing.T) {
	endpoint := newControlEndpoint(nil, discardSlog())
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	err := client.Call(ctx, "no.such.method", struct{}{}, nil)
	var rpcErr *jsonrpc2.Error
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeMethodNotFound {
		t.Fatalf("unknown method error = %v", err)
	}
}

func TestControlEndpointAuditReportPaused(t *testing.T) {
	dir, err := os.MkdirTemp("", "bva")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	auditPath := filepath.Join(dir, "vault-audit.db")
	clock := &testClock{}
	clock.Set(time.Unix(1700000000, 0))
	audit, err := OpenAuditLog(auditPath, AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             clock.Now,
		CleanupInterval: 20 * time.Millisecond,
		RetryInitial:    20 * time.Millisecond,
		RetryMax:        100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()

	reader, err := sql.Open("sqlite", sqliteDSN(auditPath, nil))
	if err != nil {
		t.Fatal(err)
	}
	reader.SetMaxOpenConns(1)
	readerClosed := false
	var readTx *sql.Tx
	closeReader := func() {
		if readerClosed {
			return
		}
		readerClosed = true
		if readTx != nil {
			_ = readTx.Rollback()
		}
		_ = reader.Close()
	}
	defer closeReader()

	endpoint := newControlEndpoint(audit, discardSlog())
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if err := client.Call(ctx, MethodAuditReport,
		AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "example.com"}, {Credential: "api", Host: "sub.example.com"}}}, nil); err != nil {
		t.Fatalf("audit.report: %v", err)
	}
	hosts, err := audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "example.com,sub.example.com" {
		t.Fatalf("audited hosts = %v", hosts)
	}

	err = client.Call(ctx, MethodAuditReport,
		AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "UPPER.example.com"}}}, nil)
	var rpcErr *jsonrpc2.Error
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidParams {
		t.Fatalf("non-normalized host error = %v", err)
	}

	readTx, err = reader.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var seeded int
	if err := readTx.QueryRow(`SELECT COUNT(*) FROM audit_hosts`).Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	if seeded != 2 {
		t.Fatalf("reader saw %d rows", seeded)
	}

	waitFor(t, 10*time.Second, "audit log paused", func() bool { return !audit.Accepting() })

	err = client.Call(ctx, MethodAuditReport,
		AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "paused.example.com"}}}, nil)
	rpcErr = nil
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeAuditPaused || !strings.Contains(rpcErr.Message, "暂停") {
		t.Fatalf("paused audit.report error = %v", err)
	}
	if hosts, err := audit.Hosts(); err != nil {
		t.Fatal(err)
	} else {
		for _, h := range hosts {
			if h == "paused.example.com" {
				t.Fatal("paused report was written")
			}
		}
	}

	closeReader()
	readTx = nil
	waitFor(t, 10*time.Second, "audit log resumed", func() bool { return audit.Accepting() })
	if err := client.Call(ctx, MethodAuditReport,
		AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "paused.example.com"}}}, nil); err != nil {
		t.Fatalf("audit.report after resume: %v", err)
	}
	hosts, err = audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "example.com,paused.example.com,sub.example.com" {
		t.Fatalf("hosts after resume = %v", hosts)
	}
}

func TestPeerCredentials(t *testing.T) {
	dir, err := os.MkdirTemp("", "bvp")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "peer.sock")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	type accepted struct {
		conn *net.UnixConn
		err  error
	}
	acceptedCh := make(chan accepted, 1)
	go func() {
		conn, err := ln.AcceptUnix()
		acceptedCh <- accepted{conn: conn, err: err}
	}()
	client, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	acceptedConn := <-acceptedCh
	if acceptedConn.err != nil {
		t.Fatal(acceptedConn.err)
	}
	defer acceptedConn.conn.Close()
	cred, err := peerCredentials(acceptedConn.conn)
	if err != nil {
		t.Fatal(err)
	}
	if cred.Uid != uint32(os.Getuid()) || int(cred.Pid) != os.Getpid() {
		t.Fatalf("peer credentials = %+v, want uid=%d pid=%d", cred, os.Getuid(), os.Getpid())
	}
}

func TestControlEndpointAuditGenerationDiscard(t *testing.T) {
	audit, err := OpenAuditLog(testDBPath(t, "vault-audit.db"), AuditLogOptions{
		SkipOwnerCheck:  true,
		Now:             func() time.Time { return time.Unix(1700000000, 0) },
		CleanupInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer audit.Close()

	endpoint := newControlEndpoint(audit, discardSlog())
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "gen0.example.com"}}, AuditGeneration: 0}, nil); err != nil {
		t.Fatalf("gen0 report: %v", err)
	}

	gen, commit := endpoint.beginHostsClear()
	if gen != 1 {
		t.Fatalf("beginHostsClear gen = %d, want 1", gen)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "stale.example.com"}}, AuditGeneration: 0}, nil); err != nil {
		t.Fatalf("stale report during clear: %v", err)
	}
	hosts, err := audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "gen0.example.com" {
		t.Fatalf("stale host was written during clear: %v", hosts)
	}

	commit(false)
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "after-abort.example.com"}}, AuditGeneration: 0}, nil); err != nil {
		t.Fatalf("gen0 after abort: %v", err)
	}
	hosts, err = audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "after-abort.example.com,gen0.example.com" {
		t.Fatalf("hosts after abort = %v", hosts)
	}

	gen, commit = endpoint.beginHostsClear()
	commit(true)
	if err := audit.ClearHosts(); err != nil {
		t.Fatal(err)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "old.example.com"}}, AuditGeneration: 0}, nil); err != nil {
		t.Fatalf("old gen after commit: %v", err)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "new.example.com"}}, AuditGeneration: gen}, nil); err != nil {
		t.Fatalf("new gen after commit: %v", err)
	}
	hosts, err = audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "new.example.com" {
		t.Fatalf("hosts after commit = %v, want [new.example.com]", hosts)
	}
}

func TestDecodeParamsStrict(t *testing.T) {
	var out AuditReportParams
	if err := DecodeParams(nil, &out); err != nil {
		t.Fatalf("nil raw: %v", err)
	}
	for _, rawStr := range []string{"", "   ", "null", "  null  "} {
		raw := json.RawMessage(rawStr)
		if err := DecodeParams(&raw, &out); err != nil {
			t.Fatalf("DecodeParams(%q): %v", rawStr, err)
		}
	}
	valid := json.RawMessage(`{"events":[],"auditGeneration":3}   `)
	if err := DecodeParams(&valid, &out); err != nil || out.AuditGeneration != 3 || out.Events == nil {
		t.Fatalf("valid DecodeParams: err=%v out=%+v", err, out)
	}

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"unknown field", `{"events":[],"unknownField":1}`},
		{"trailing object", `{"events":[]} {"extra":1}`},
		{"trailing null", `{"events":[]} null`},
		{"trailing garbage", `{"events":[]} garbage`},
		{"malformed json", `{"events":`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := json.RawMessage(tc.raw)
			var dst AuditReportParams
			if err := DecodeParams(&raw, &dst); err == nil {
				t.Fatalf("DecodeParams(%q) succeeded, want error", tc.raw)
			}
		})
	}
}

func TestInitParamsValidate(t *testing.T) {
	valid := InitParams{
		CACertPEM:         "cert",
		CAKeyPEM:          "key",
		Snapshot:          SnapshotData{Version: 0, Credentials: []Credential{}},
		InterceptTCPPorts: []int{80, 443},
		ListenPort:        15001,
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid InitParams rejected: %v", err)
	}

	cases := []struct {
		name   string
		mutate func(*InitParams)
	}{
		{"empty cert", func(p *InitParams) { p.CACertPEM = "" }},
		{"empty key", func(p *InitParams) { p.CAKeyPEM = "" }},
		{"negative version", func(p *InitParams) { p.Snapshot.Version = -1 }},
		{"nil credentials", func(p *InitParams) { p.Snapshot.Credentials = nil }},
		{"listen port 0", func(p *InitParams) { p.ListenPort = 0 }},
		{"listen port negative", func(p *InitParams) { p.ListenPort = -1 }},
		{"listen port >65535", func(p *InitParams) { p.ListenPort = 65536 }},
		{"intercept port 0", func(p *InitParams) { p.InterceptTCPPorts = []int{0} }},
		{"intercept port negative", func(p *InitParams) { p.InterceptTCPPorts = []int{-5} }},
		{"intercept port >65535", func(p *InitParams) { p.InterceptTCPPorts = []int{65536} }},
		{"intercept port duplicate", func(p *InitParams) { p.InterceptTCPPorts = []int{80, 80} }},
		{"intercept port equals listen port", func(p *InitParams) { p.InterceptTCPPorts = []int{80, 15001} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := valid
			p.InterceptTCPPorts = append([]int{}, valid.InterceptTCPPorts...)
			tc.mutate(&p)
			if err := p.Validate(); err == nil {
				t.Fatalf("Validate accepted %s: %+v", tc.name, p)
			}
		})
	}
}

func TestControlEndpointEdgeCases(t *testing.T) {
	if err := SendAuditReportWithGeneration(context.Background(), nil, nil, 0); err == nil {
		t.Fatal("SendAuditReportWithGeneration accepted nil conn")
	}

	t.Run("nil audit returns internal error", func(t *testing.T) {
		endpoint := newControlEndpoint(nil, discardSlog())
		client, cleanup := startControlServer(t, endpoint)
		defer cleanup()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// Notifications are ignored without breaking the connection.
		if err := client.Notify(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "a.example.com"}}}); err != nil {
			t.Fatalf("Notify: %v", err)
		}
		err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "a.example.com"}}}, nil)
		var rpcErr *jsonrpc2.Error
		if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInternal {
			t.Fatalf("nil audit error = %v, want CodeInternal", err)
		}
	})

	t.Run("validation unknown fields observer and closed audit", func(t *testing.T) {
		audit, err := OpenAuditLog(testDBPath(t, "edge-audit.db"), AuditLogOptions{
			SkipOwnerCheck:  true,
			Now:             func() time.Time { return time.Unix(1700000000, 0) },
			CleanupInterval: time.Hour,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer audit.Close()

		var observerCalls atomic.Int32
		endpoint := newControlEndpoint(audit, discardSlog())
		endpoint.onAuditChange = func() { observerCalls.Add(1) }
		client, cleanup := startControlServer(t, endpoint)
		defer cleanup()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// Unknown field rejected with CodeInvalidParams.
		err = client.Call(ctx, MethodAuditReport, json.RawMessage(`{"events":[],"extraField":true}`), nil)
		var rpcErr *jsonrpc2.Error
		if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidParams {
			t.Fatalf("unknown field error = %v, want CodeInvalidParams", err)
		}

		// Missing events array rejected.
		err = client.Call(ctx, MethodAuditReport, json.RawMessage(`{}`), nil)
		if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidParams {
			t.Fatalf("missing events error = %v, want CodeInvalidParams", err)
		}

		// Empty events array succeeds without firing observer.
		if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{}}, nil); err != nil {
			t.Fatalf("empty events: %v", err)
		}
		if observerCalls.Load() != 0 {
			t.Fatalf("observer fired for empty events: %d", observerCalls.Load())
		}

		// Invalid credential names and invalid hosts rejected.
		for _, ev := range []AuditEvent{
			{Credential: "", Host: "a.example.com"},
			{Credential: "bad\nname", Host: "a.example.com"},
			{Credential: "api", Host: "bad host"},
			{Credential: "api", Host: "example.com."},
		} {
			err = client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{ev}}, nil)
			if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidParams {
				t.Fatalf("invalid event %+v error = %v, want CodeInvalidParams", ev, err)
			}
		}

		// Valid event fires observer.
		if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "ok.example.com"}}}, nil); err != nil {
			t.Fatalf("valid audit.report: %v", err)
		}
		if observerCalls.Load() != 1 {
			t.Fatalf("observer calls = %d, want 1", observerCalls.Load())
		}

		// Closed audit log returns CodeInternal.
		if err := audit.Close(); err != nil {
			t.Fatal(err)
		}
		err = client.Call(ctx, MethodAuditReport, AuditReportParams{Events: []AuditEvent{{Credential: "api", Host: "closed.example.com"}}}, nil)
		if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInternal {
			t.Fatalf("closed audit error = %v, want CodeInternal", err)
		}
	})
}
