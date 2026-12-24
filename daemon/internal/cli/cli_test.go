package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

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

func startUnixTestServer(t *testing.T, h http.Handler) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "bb-cli-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		<-done
	})
	return sock
}

func TestClientDoStreamsAndErrorHandling(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ok", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"line":"first"}`+"\n"+`{"line":"second"}`+"\n"+`{"done":true,"ok":true}`+"\n")
	})
	mux.HandleFunc("POST /fail", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"line":"starting"}`+"\n"+`{"done":true,"ok":false,"error":"操作被拒绝"}`+"\n")
	})
	mux.HandleFunc("GET /eof", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"line":"partial"}`+"\n")
	})
	mux.HandleFunc("GET /badjson", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, "not-json\n")
	})

	sock := startUnixTestServer(t, mux)

	var out bytes.Buffer
	c := &Client{Socket: sock, Out: &out}

	// Successful multi-line stream.
	if err := c.Do(context.Background(), http.MethodGet, "/ok", nil); err != nil {
		t.Fatalf("/ok err = %v", err)
	}
	if out.String() != "first\nsecond\n" {
		t.Fatalf("/ok out = %q", out.String())
	}

	// done:true, ok:false returns error string while preserving earlier output lines.
	out.Reset()
	if err := c.Do(context.Background(), http.MethodPost, "/fail", map[string]string{"x": "1"}); err == nil || err.Error() != "操作被拒绝" {
		t.Fatalf("/fail err = %v, want 操作被拒绝", err)
	}
	if out.String() != "starting\n" {
		t.Fatalf("/fail out = %q", out.String())
	}

	// EOF without done record returns truncated connection error.
	out.Reset()
	if err := c.Do(context.Background(), http.MethodGet, "/eof", nil); err == nil || !strings.Contains(err.Error(), "没有结束记录") {
		t.Fatalf("/eof err = %v", err)
	}

	// Malformed NDJSON returns parse error.
	if err := c.Do(context.Background(), http.MethodGet, "/badjson", nil); err == nil || !strings.Contains(err.Error(), "无法解析") {
		t.Fatalf("/badjson err = %v", err)
	}

	// Unreachable socket returns connection error.
	badClient := &Client{Socket: filepath.Join(t.TempDir(), "missing.sock"), Out: &out}
	if err := badClient.Do(context.Background(), http.MethodGet, "/ok", nil); err == nil || !strings.Contains(err.Error(), "无法连接") {
		t.Fatalf("missing sock err = %v", err)
	}
}

func TestCommandFlagParsingAndRequests(t *testing.T) {
	type captured struct {
		method string
		uri    string
		body   map[string]any
	}
	var got captured
	sock := startUnixTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		if len(bytes.TrimSpace(raw)) > 0 {
			_ = json.Unmarshal(raw, &m)
		}
		got = captured{method: r.Method, uri: r.URL.RequestURI(), body: m}
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"line":"ok"}`+"\n"+`{"done":true,"ok":true}`+"\n")
	}))

	runCLI := func(args ...string) {
		t.Helper()
		var out bytes.Buffer
		root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
		root.AddCommand(Commands(func() (*Client, error) {
			return &Client{Socket: sock, Out: &out}, nil
		})...)
		root.SetArgs(args)
		if err := root.Execute(); err != nil {
			t.Fatalf("cli %v failed: %v", args, err)
		}
	}

	runCLI("logs", "daemon", "-n", "25", "-f")
	if got.method != http.MethodGet || got.uri != "/admin/v1/logs?follow=1&n=25&target=daemon" {
		t.Fatalf("logs -n -f got %+v", got)
	}

	runCLI("repair", "--force", "check", "extension")
	if got.method != http.MethodPost || got.uri != "/admin/v1/repair" || got.body["force"] != true || got.body["note"] != "check extension" {
		t.Fatalf("repair --force got %+v", got)
	}

	runCLI("admin", "token", "--ttl", "15m")
	if got.method != http.MethodPost || got.uri != "/admin/v1/admin/token" || got.body["ttl"] != "15m" {
		t.Fatalf("admin token --ttl got %+v", got)
	}

	runCLI("snapshot", "diff", "init", "apply/1")
	if got.method != http.MethodPost || got.uri != "/admin/v1/snapshot/diff" || got.body["ref"] != "init" || got.body["ref2"] != "apply/1" {
		t.Fatalf("snapshot diff got %+v", got)
	}

	runCLI("rollback", "apply/1")
	if got.method != http.MethodPost || got.uri != "/admin/v1/rollback" || got.body["snapshot"] != "apply/1" {
		t.Fatalf("rollback got %+v", got)
	}
}
