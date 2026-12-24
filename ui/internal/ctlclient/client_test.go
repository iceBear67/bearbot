package ctlclient

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func startUnixHTTPServer(t *testing.T, handler http.Handler) string {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "ctl.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(ln)
	t.Cleanup(func() {
		srv.Close()
		ln.Close()
	})
	return sock
}

func TestDoRawDoRawLongAndDoJSON(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/echo", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"query":%q,"ct":%q}`, r.URL.RawQuery, r.Header.Get("Content-Type"))
	})
	mux.HandleFunc("POST /ctl/v1/submit", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"ct":%q,"body":%s}`, r.Header.Get("Content-Type"), string(body))
	})
	mux.HandleFunc("GET /ctl/v1/badjson", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{not-json`))
	})
	mux.HandleFunc("GET /ctl/v1/empty", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /ctl/v1/fail", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"conflict"}`))
	})

	sock := startUnixHTTPServer(t, mux)
	client := New(sock)
	ctx := context.Background()

	// DoRaw GET without body omits Content-Type
	status, raw, err := client.DoRaw(ctx, http.MethodGet, "/ctl/v1/echo?limit=10", nil)
	if err != nil || status != http.StatusOK {
		t.Fatalf("DoRaw GET = (%d, %q, %v)", status, raw, err)
	}
	var echoRes struct {
		Query string `json:"query"`
		CT    string `json:"ct"`
	}
	if err := json.Unmarshal(raw, &echoRes); err != nil {
		t.Fatalf("unmarshal echo: %v", err)
	}
	if echoRes.Query != "limit=10" || echoRes.CT != "" {
		t.Fatalf("echo = %+v, want query=limit=10 ct=''", echoRes)
	}

	// DoRawLong POST sets Content-Type and forwards body
	status, raw, err = client.DoRawLong(ctx, http.MethodPost, "/ctl/v1/submit", strings.NewReader(`{"x":42}`))
	if err != nil || status != http.StatusOK {
		t.Fatalf("DoRawLong POST = (%d, %q, %v)", status, raw, err)
	}
	if !strings.Contains(string(raw), `"ct":"application/json"`) || !strings.Contains(string(raw), `"x":42`) {
		t.Fatalf("unexpected DoRawLong response: %s", raw)
	}

	// DoJSON 2xx decode
	var submitOut struct {
		CT   string         `json:"ct"`
		Body map[string]int `json:"body"`
	}
	status, _, err = client.DoJSON(ctx, http.MethodPost, "/ctl/v1/submit", map[string]int{"a": 7}, &submitOut)
	if err != nil || status != http.StatusOK || submitOut.CT != "application/json" || submitOut.Body["a"] != 7 {
		t.Fatalf("DoJSON 2xx = (%d, %+v, %v)", status, submitOut, err)
	}

	// DoJSON 2xx with invalid JSON returns decode error
	var badOut map[string]any
	status, raw, err = client.DoJSON(ctx, http.MethodGet, "/ctl/v1/badjson", nil, &badOut)
	if err == nil || status != http.StatusOK || string(raw) != "{not-json" {
		t.Fatalf("DoJSON invalid JSON = (%d, %q, %v), want decode error", status, raw, err)
	}

	// DoJSON 204 empty body does not error
	var emptyOut map[string]any
	status, _, err = client.DoJSON(ctx, http.MethodGet, "/ctl/v1/empty", nil, &emptyOut)
	if err != nil || status != http.StatusNoContent {
		t.Fatalf("DoJSON 204 = (%d, %v)", status, err)
	}

	// DoJSON non-2xx passthrough without decoding into out
	var conflictOut struct {
		Error string `json:"error"`
	}
	status, raw, err = client.DoJSON(ctx, http.MethodPost, "/ctl/v1/fail", map[string]string{"k": "v"}, &conflictOut)
	if err != nil || status != http.StatusConflict || string(raw) != `{"error":"conflict"}` || conflictOut.Error != "" {
		t.Fatalf("DoJSON non-2xx = (%d, %q, out=%+v, err=%v)", status, raw, conflictOut, err)
	}

	// Unmarshalable request body fails locally
	if _, _, err := client.DoJSON(ctx, http.MethodPost, "/ctl/v1/submit", make(chan int), nil); err == nil {
		t.Fatal("expected marshal error for chan request body")
	}

	// Unreachable socket returns dial error
	dead := New(filepath.Join(t.TempDir(), "missing.sock"))
	if _, _, err := dead.DoJSON(ctx, http.MethodGet, "/ctl/v1/echo", nil, nil); err == nil {
		t.Fatal("expected error for unreachable unix socket")
	}
}

func TestStreamEvents(t *testing.T) {
	t.Run("delivers events skips blank and malformed lines and calls onOpen once", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "\n")
			_, _ = io.WriteString(w, "   \n")
			_, _ = io.WriteString(w, "{malformed\n")
			_, _ = io.WriteString(w, `{"topic":"overview","ts":1001,"data":{"ok":true}}`+"\n")
			_, _ = io.WriteString(w, `{"topic":"auth","ts":1002,"data":{"kind":"auth_revoked","keyId":"pk-1"}}`+"\n")
		})
		sock := startUnixHTTPServer(t, mux)
		client := New(sock)

		var opened atomic.Int32
		var events []Event
		err := client.StreamEvents(context.Background(), func(ev Event) {
			if opened.Load() != 1 {
				t.Errorf("onEvent called before onOpen")
			}
			events = append(events, ev)
		}, func() {
			opened.Add(1)
		})
		if err != nil {
			t.Fatalf("StreamEvents err = %v", err)
		}
		if opened.Load() != 1 {
			t.Fatalf("onOpen calls = %d, want 1", opened.Load())
		}
		if len(events) != 2 || events[0].Topic != "overview" || events[1].Topic != "auth" {
			t.Fatalf("events = %+v", events)
		}
	})

	t.Run("non-200 returns APIError and skips onOpen", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":"draining"}`)
		})
		sock := startUnixHTTPServer(t, mux)
		client := New(sock)

		opened := false
		err := client.StreamEvents(context.Background(), func(Event) {}, func() { opened = true })
		if opened {
			t.Fatal("onOpen should not run on non-200")
		}
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusServiceUnavailable || string(apiErr.Body) != `{"error":"draining"}` {
			t.Fatalf("err = %v, want 503 APIError", err)
		}
		if !strings.Contains(apiErr.Error(), "503") || !strings.Contains(apiErr.Error(), "draining") {
			t.Fatalf("APIError.Error() = %q", apiErr.Error())
		}
	})

	t.Run("oversized event line returns bufio.ErrTooLong", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(strings.Repeat("a", 4*1024*1024+16)))
			_, _ = w.Write([]byte("\n"))
		})
		sock := startUnixHTTPServer(t, mux)
		client := New(sock)

		err := client.StreamEvents(context.Background(), func(Event) {})
		if !errors.Is(err, bufio.ErrTooLong) {
			t.Fatalf("err = %v, want bufio.ErrTooLong", err)
		}
	})

	t.Run("abrupt EOF returns cleanly after delivering complete lines", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /ctl/v1/events", func(w http.ResponseWriter, r *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Fatal("response writer not hijackable")
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				t.Fatal(err)
			}
			_, _ = rw.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n")
			_, _ = rw.WriteString(`{"topic":"session","ts":1,"data":{}}` + "\n")
			_, _ = rw.WriteString(`{"topic":"truncated`)
			_ = rw.Flush()
			_ = conn.Close()
		})
		sock := startUnixHTTPServer(t, mux)
		client := New(sock)

		var got []Event
		err := client.StreamEvents(context.Background(), func(ev Event) {
			got = append(got, ev)
		})
		if err != nil {
			t.Fatalf("abrupt EOF returned err = %v", err)
		}
		if len(got) != 1 || got[0].Topic != "session" {
			t.Fatalf("got = %+v, want 1 session event", got)
		}
	})
}

func TestStreamLog(t *testing.T) {
	var seenQueries []string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ctl/v1/logs/stream", func(w http.ResponseWriter, r *http.Request) {
		seenQueries = append(seenQueries, r.URL.RawQuery)
		target := r.URL.Query().Get("target")
		if target == "missing" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"unknown log target"}`)
			return
		}
		if target == "huge" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(strings.Repeat("x", 2*1024*1024+16)))
			_, _ = w.Write([]byte("\n"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "\n")
		_, _ = io.WriteString(w, "not-json\n")
		_, _ = io.WriteString(w, `{"other":"ignored"}`+"\n")
		_, _ = io.WriteString(w, fmt.Sprintf(`{"line":"target=%s"}`+"\n", target))
		_, _ = io.WriteString(w, `{"line":""}`+"\n")
	})

	sock := startUnixHTTPServer(t, mux)
	client := New(sock)

	// n == 0 sends tail=0 and URL-encodes special characters in target
	var lines []string
	specialTarget := "qq/group:1&2"
	if err := client.StreamLog(context.Background(), specialTarget, 0, func(line string) {
		lines = append(lines, line)
	}); err != nil {
		t.Fatalf("StreamLog tail=0 err = %v", err)
	}
	if len(lines) != 2 || lines[0] != "target="+specialTarget || lines[1] != "" {
		t.Fatalf("lines = %#v", lines)
	}
	if !strings.Contains(seenQueries[0], "tail=0") || strings.Contains(seenQueries[0], "&n=") {
		t.Fatalf("query for n=0 = %q", seenQueries[0])
	}

	// n > 0 sends n=25 without tail=0
	lines = nil
	if err := client.StreamLog(context.Background(), "daemon", 25, func(line string) {
		lines = append(lines, line)
	}); err != nil {
		t.Fatalf("StreamLog n=25 err = %v", err)
	}
	if len(lines) != 2 || lines[0] != "target=daemon" {
		t.Fatalf("lines = %#v", lines)
	}
	if !strings.Contains(seenQueries[1], "n=25") || strings.Contains(seenQueries[1], "tail=0") {
		t.Fatalf("query for n=25 = %q", seenQueries[1])
	}

	// Non-200 returns APIError
	err := client.StreamLog(context.Background(), "missing", 0, func(string) {})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusNotFound || !strings.Contains(string(apiErr.Body), "unknown log target") {
		t.Fatalf("missing target err = %v, want 404 APIError", err)
	}

	// Oversized log line returns bufio.ErrTooLong
	err = client.StreamLog(context.Background(), "huge", 0, func(string) {})
	if !errors.Is(err, bufio.ErrTooLong) {
		t.Fatalf("huge line err = %v, want bufio.ErrTooLong", err)
	}
}

func TestReconnectLoop(t *testing.T) {
	t.Run("cancelled context exits before calling run", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		called := false
		ReconnectLoop(ctx, time.Second, func() error {
			called = true
			return nil
		}, func(time.Duration, error) bool {
			called = true
			return true
		})
		if called {
			t.Fatal("run or onRetry called with already-cancelled context")
		}
	})

	t.Run("onRetry returning false stops immediately", func(t *testing.T) {
		sentinel := errors.New("fatal")
		runs := 0
		var seenErr error
		ReconnectLoop(context.Background(), time.Second, func() error {
			runs++
			return sentinel
		}, func(backoff time.Duration, err error) bool {
			seenErr = err
			if backoff != 500*time.Millisecond {
				t.Errorf("initial backoff = %v, want 500ms", backoff)
			}
			return false
		})
		if runs != 1 || !errors.Is(seenErr, sentinel) {
			t.Fatalf("runs=%d seenErr=%v", runs, seenErr)
		}
	})

	t.Run("context cancel during backoff exits promptly", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		start := time.Now()
		ReconnectLoop(ctx, time.Second, func() error {
			return errors.New("disconnect")
		}, func(time.Duration, error) bool {
			go func() {
				time.Sleep(30 * time.Millisecond)
				cancel()
			}()
			return true
		})
		if elapsed := time.Since(start); elapsed >= 350*time.Millisecond {
			t.Fatalf("ReconnectLoop waited %v after cancel during backoff", elapsed)
		}
	})

	t.Run("backoff doubles and resets after resetAfter", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var backoffs []time.Duration
		attempt := 0
		ReconnectLoop(ctx, 40*time.Millisecond, func() error {
			attempt++
			if attempt == 3 {
				time.Sleep(55 * time.Millisecond)
			}
			return errors.New("drop")
		}, func(backoff time.Duration, err error) bool {
			backoffs = append(backoffs, backoff)
			return len(backoffs) < 3
		})
		want := []time.Duration{500 * time.Millisecond, time.Second, 500 * time.Millisecond}
		if len(backoffs) != len(want) {
			t.Fatalf("backoffs = %v, want %v", backoffs, want)
		}
		for i := range want {
			if backoffs[i] != want[i] {
				t.Fatalf("backoffs[%d] = %v, want %v (all=%v)", i, backoffs[i], want[i], backoffs)
			}
		}
	})
}
