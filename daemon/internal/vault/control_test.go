package vault

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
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

// startControlServer exposes endpoint on a real unix socket and returns a
// bidirectional jsonrpc2 client connection to it.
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

func TestControlEndpointReady(t *testing.T) {
	var (
		mu      sync.Mutex
		got     ReadyParams
		gotConn *jsonrpc2.Conn
	)
	endpoint := newControlEndpoint(nil, discardSlog(), func(conn *jsonrpc2.Conn, params ReadyParams) error {
		mu.Lock()
		defer mu.Unlock()
		got = params
		gotConn = conn
		return nil
	})
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var ack AckResult
	if err := client.Call(ctx, MethodReady, ReadyParams{Version: 3, ListenPort: 15001, IPv6Available: true}, &ack); err != nil {
		t.Fatalf("ready call: %v", err)
	}
	if !ack.OK {
		t.Fatalf("ready ack = %+v", ack)
	}
	mu.Lock()
	if got != (ReadyParams{Version: 3, ListenPort: 15001, IPv6Available: true}) || gotConn == nil {
		t.Fatalf("ready callback got %+v conn=%v", got, gotConn)
	}
	mu.Unlock()

	err := client.Call(ctx, MethodReady, map[string]any{
		"version": 1, "listenPort": 15001, "ipv6Available": false, "extra": true,
	}, &ack)
	var rpcErr *jsonrpc2.Error
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidParams {
		t.Fatalf("unknown field error = %v", err)
	}
	err = client.Call(ctx, "no.such.method", struct{}{}, &ack)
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

	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var ack AckResult
	if err := client.Call(ctx, MethodAuditReport,
		AuditReportParams{Hosts: []string{"example.com", "sub.example.com"}}, &ack); err != nil {
		t.Fatalf("audit.report: %v", err)
	}
	if !ack.OK {
		t.Fatalf("audit.report ack = %+v", ack)
	}
	hosts, err := audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "example.com,sub.example.com" {
		t.Fatalf("audited hosts = %v", hosts)
	}

	err = client.Call(ctx, MethodAuditReport,
		AuditReportParams{Hosts: []string{"UPPER.example.com"}}, &ack)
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
		AuditReportParams{Hosts: []string{"paused.example.com"}}, &ack)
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
		AuditReportParams{Hosts: []string{"paused.example.com"}}, &ack); err != nil {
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

	endpoint := newControlEndpoint(audit, discardSlog(), nil)
	client, cleanup := startControlServer(t, endpoint)
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Generation 0 accepted initially.
	var ack AckResult
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Hosts: []string{"gen0.example.com"}, AuditGeneration: 0}, &ack); err != nil || !ack.OK {
		t.Fatalf("gen0 report: %+v, %v", ack, err)
	}

	// Begin clear (pendingGen = 1): gen 0 must be discarded, gen 1 accepted.
	gen, commit := endpoint.beginHostsClear()
	if gen != 1 {
		t.Fatalf("beginHostsClear gen = %d, want 1", gen)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Hosts: []string{"stale.example.com"}, AuditGeneration: 0}, &ack); err != nil || !ack.OK {
		t.Fatalf("stale report during clear: %+v, %v", ack, err)
	}
	hosts, err := audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "gen0.example.com" {
		t.Fatalf("stale host was written during clear: %v", hosts)
	}

	// Abort clear: gen 0 accepted again.
	commit(false)
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Hosts: []string{"after-abort.example.com"}, AuditGeneration: 0}, &ack); err != nil || !ack.OK {
		t.Fatalf("gen0 after abort: %+v, %v", ack, err)
	}
	hosts, err = audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "after-abort.example.com,gen0.example.com" {
		t.Fatalf("hosts after abort = %v", hosts)
	}

	// Commit clear: gen 0 discarded, gen 1 accepted.
	gen, commit = endpoint.beginHostsClear()
	commit(true)
	if err := audit.ClearHosts(); err != nil {
		t.Fatal(err)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Hosts: []string{"old.example.com"}, AuditGeneration: 0}, &ack); err != nil || !ack.OK {
		t.Fatalf("old gen after commit: %+v, %v", ack, err)
	}
	if err := client.Call(ctx, MethodAuditReport, AuditReportParams{Hosts: []string{"new.example.com"}, AuditGeneration: gen}, &ack); err != nil || !ack.OK {
		t.Fatalf("new gen after commit: %+v, %v", ack, err)
	}
	hosts, err = audit.Hosts()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(hosts, ",") != "new.example.com" {
		t.Fatalf("hosts after commit = %v, want [new.example.com]", hosts)
	}
}
