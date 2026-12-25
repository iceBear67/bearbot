package proto

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"bearbot/daemon/internal/vault"
	"golang.org/x/net/http2"
)

func TestLocalAcceptEncodingConvergence(t *testing.T) {
	var mu sync.Mutex
	var got []string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, strings.Join(r.Header.Values("Accept-Encoding"), " | "))
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{
		Name: "accept", Secret: "accept-secret", Dummy: mustDummy(t),
		Hosts: []string{"accept.example.test"}, ApplyToHTTP: true, CleanResponse: true,
	})

	cases := []struct{ host, extra, want string }{
		{"accept.example.test", "", ""},
		{"accept.example.test", "Accept-Encoding: br\r\n", "identity"},
		{"accept.example.test", "Accept-Encoding: gzip, deflate, br\r\n", "gzip, deflate"},
		{"accept.example.test", "Accept-Encoding: gzip;q=1.0, br;q=2\r\n", "gzip;q=1.0"},
		{"other.example.test", "Accept-Encoding: br\r\n", "br"},
		{"accept.example.test", "Accept-Encoding: gzip;q=0.00, deflate;q=0.000, identity;q=0.00\r\n", "identity"},
		{"accept.example.test", "Accept-Encoding: gzip;foo=bar;q=0, deflate;q=0.5, GZIP;q=1.000\r\n", "deflate;q=0.5, GZIP;q=1.000"},
		{"accept.example.test", "Accept-Encoding: gzip;q=invalid, identity;q=0.25\r\n", "identity;q=0.25"},
	}
	var want []string
	for _, tc := range cases {
		resp, _ := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: "+tc.host+"\r\n"+tc.extra+"Connection: close\r\n\r\n")
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		want = append(want, tc.want)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(got, want) {
		t.Fatalf("Accept-Encoding 列表 = %v，期望 %v", got, want)
	}
}

func TestLocalKeepAliveConnectionUsesNewSnapshotPerRequest(t *testing.T) {
	pki := newTestPKI(t)
	dummy1, dummy2 := mustDummy(t), mustDummy(t)
	snap1 := mustSnapshot(t, 1, vault.Credential{Name: "c", Secret: "secret-one", Dummy: dummy1, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true, CleanResponse: true})
	snap2 := mustSnapshot(t, 2, vault.Credential{Name: "c", Secret: "secret-two", Dummy: dummy2, Hosts: []string{"keep.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	var mu sync.Mutex
	current := snap1
	var seenMu sync.Mutex
	var seenTokens []string
	upstream := startHTTPUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("X-Token")
		seenMu.Lock()
		seenTokens = append(seenTokens, token)
		seenMu.Unlock()
		_, _ = io.WriteString(w, token)
	}))
	srv, _, _ := newProxyWithSnapshotFunc(t, pki, func() *vault.Snapshot {
		mu.Lock()
		defer mu.Unlock()
		return current
	}, nil, Options{})
	proxyAddr := startProxyFront(t, srv, upstream.addr)

	conn := dialProxyPlain(t, proxyAddr)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	br := bufio.NewReader(conn)
	do := func(token string) string {
		t.Helper()
		writeAllTest(t, conn, []byte(fmt.Sprintf("GET /x HTTP/1.1\r\nHost: keep.example.test\r\nX-Token: %s\r\n\r\n", token)))
		resp, body := readHTTPResponseRaw(t, br, "GET")
		if resp.StatusCode != 200 || resp.Close {
			t.Fatalf("keep-alive 响应错误：status=%d close=%v", resp.StatusCode, resp.Close)
		}
		return string(body)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("第一次响应 = %q", got)
	}
	mu.Lock()
	current = snap2
	mu.Unlock()
	if got := do(dummy2); got != dummy2 {
		t.Fatalf("第二次响应 = %q", got)
	}
	if got := do(dummy1); got != dummy1 {
		t.Fatalf("旧占位令牌应原样保留：%q", got)
	}
	_ = conn.Close()

	seenMu.Lock()
	defer seenMu.Unlock()
	if want := []string{"secret-one", "secret-two", dummy1}; !slices.Equal(seenTokens, want) {
		t.Fatalf("上游 tokens = %v，期望 %v", seenTokens, want)
	}
}

func TestLocalAbsoluteFormValidRequest(t *testing.T) {
	secret, dummy := "abs-secret", mustDummy(t)
	var mu sync.Mutex
	var gotURI, gotToken, gotBody string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotURI, gotToken, gotBody = r.RequestURI, r.Header.Get("X-Token"), string(b)
		mu.Unlock()
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "abs", Secret: secret, Dummy: dummy, Hosts: []string{"abs.example.test"}, ApplyToHTTP: true})

	body := "body " + dummy
	target := "http://abs.example.test/v1/" + dummy + "?q=" + dummy + "&x=1"
	resp, respBody := sendPlainReq(t, env.proxyAddr, "POST", fmt.Sprintf(
		"POST %s HTTP/1.1\r\nHost: abs.example.test\r\nX-Token: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		target, dummy, len(body), body))
	if resp.StatusCode != 200 || string(respBody) != "ok" {
		t.Fatalf("响应错误：%d %q", resp.StatusCode, respBody)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotToken != secret || gotBody != "body "+secret || !strings.Contains(gotURI, secret) || strings.Contains(gotURI, dummy) {
		t.Fatalf("absolute-form 请求未替换：uri=%q token=%q body=%q", gotURI, gotToken, gotBody)
	}
}

func TestLocalH2NoReplacementPassesThroughAndKeepsContentLength(t *testing.T) {
	secret, dummy := "passthrough-h2-secret", mustDummy(t)
	var hits int
	env := newTLSProxyEnv(t, []string{"norep.example.test"}, []string{"h2", "http/1.1"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, secret)
	}), vault.Credential{Name: "norep", Secret: secret, Dummy: dummy, Hosts: []string{"norep.example.test"}, PathPrefixes: []string{"/allowed"}})

	client := newProxyHTTPClient(t, env.proxyAddr, "norep.example.test", env.roots, true)
	resp, body := doHTTPReq(t, client, "GET", "https://norep.example.test/other", map[string]string{"X-Token": dummy}, nil)
	if resp.StatusCode != 200 || string(body) != secret || resp.Header.Get("Content-Length") != strconv.Itoa(len(secret)) || hits != 1 {
		t.Fatalf("无替换响应错误：status=%d body=%q cl=%q hits=%d", resp.StatusCode, body, resp.Header.Get("Content-Length"), hits)
	}
}

func TestLocalUnsupportedEncodingWithoutReplacementPassesThrough(t *testing.T) {
	compressed := compressData(t, "gzip", []byte("br-data"))
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "br")
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(compressed)
	}), vault.Credential{Name: "brpass", Secret: "br-pass-secret", Dummy: mustDummy(t), Hosts: []string{"brpass.example.test"}, ApplyToHTTP: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: brpass.example.test\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "br" || !bytes.Equal(body, compressed) || resp.Header.Get("Content-Length") == "" {
		t.Fatalf("未替换时 br 响应应原样透传：status=%d ce=%q cl=%q len=%d", resp.StatusCode, resp.Header.Get("Content-Encoding"), resp.Header.Get("Content-Length"), len(body))
	}
}

func TestLocalLongSecretResponseCleaning(t *testing.T) {
	secret, dummy := strings.Repeat("S", 70000)+"-tail", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "pre-"+secret+"-post")
	}), vault.Credential{Name: "long", Secret: secret, Dummy: dummy, Hosts: []string{"long.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: long.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || string(body) != "pre-"+dummy+"-post" || bytes.Contains(body, []byte(secret)) ||
		resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("超长凭据响应清洗错误：status=%d len=%d cl=%q te=%v", resp.StatusCode, len(body), resp.Header.Get("Content-Length"), resp.TransferEncoding)
	}
}

func TestLocalResponseMD5DigestHeadersRemovedWhenCleaned(t *testing.T) {
	secret, dummy := "digest-secret", mustDummy(t)
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-MD5", "abc")
		w.Header().Set("Content-Digest", "sha-256=:abc:")
		w.Header().Set("Content-Length", "5")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(secret[:5]))
	}), vault.Credential{Name: "dig", Secret: secret, Dummy: dummy, Hosts: []string{"dig.example.test"}, ApplyToHTTP: true, CleanResponse: true})

	resp, _ := sendPlainReq(t, env.proxyAddr, "GET", "GET / HTTP/1.1\r\nHost: dig.example.test\r\nX-Token: "+dummy+"\r\nConnection: close\r\n\r\n")
	if resp.StatusCode != 200 || resp.Header.Get("Content-MD5") != "" || resp.Header.Get("Content-Digest") != "" ||
		resp.Header.Get("Content-Length") != "" || len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Fatalf("清洗后的响应头不符合预期：%v te=%v", resp.Header, resp.TransferEncoding)
	}
}

func TestLocalCleanResponseFalseDefaultEndToEnd(t *testing.T) {
	for _, useH2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("h2=%v", useH2), func(t *testing.T) {
			secret, dummy := "noclean-default-secret", mustDummy(t)
			brPayload := []byte("br-payload-" + secret)
			var mu sync.Mutex
			var gotToken, gotAE string
			var auditEvents []vault.AuditEvent

			nextProtos := []string{"http/1.1"}
			if useH2 {
				nextProtos = []string{"h2"}
			}
			pki := newTestPKI(t)
			upstream := startTLSHTTPUpstream(t, pki, []string{"noclean.example.test"}, nextProtos, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				gotToken = r.Header.Get("X-Token")
				gotAE = r.Header.Get("Accept-Encoding")
				mu.Unlock()
				w.Header().Set("Content-Encoding", "br")
				w.Header().Set("Content-MD5", "md5-intact")
				w.Header().Set("Content-Digest", "sha-256=:intact:")
				w.Header().Set("Content-Length", strconv.Itoa(len(brPayload)))
				w.WriteHeader(200)
				_, _ = w.Write(brPayload)
			}))
			srv, roots := newProxyForTest(t, pki, mustSnapshot(t, 1, vault.Credential{
				Name: "nc", Secret: secret, Dummy: dummy,
				Hosts: []string{"noclean.example.test"}, CleanResponse: false,
			}), func(credName, host string) {
				mu.Lock()
				auditEvents = append(auditEvents, vault.AuditEvent{Credential: credName, Host: host})
				mu.Unlock()
			})
			proxyAddr := startProxyFront(t, srv, upstream.addr)

			var resp *http.Response
			var body []byte
			if useH2 {
				client := newProxyHTTPClient(t, proxyAddr, "noclean.example.test", roots, true)
				resp, body = doHTTPReq(t, client, "GET", "https://noclean.example.test/data",
					map[string]string{"X-Token": dummy, "Accept-Encoding": "br, gzip"}, nil)
			} else {
				resp, body = sendTLSReq(t, proxyAddr, "noclean.example.test", roots, "GET",
					"GET /data HTTP/1.1\r\nHost: noclean.example.test\r\nX-Token: "+dummy+"\r\nAccept-Encoding: br, gzip\r\nConnection: close\r\n\r\n")
			}
			mu.Lock()
			tok, ae, audited := gotToken, gotAE, slices.Clone(auditEvents)
			mu.Unlock()

			if tok != secret {
				t.Fatalf("CleanResponse=false 仍应替换请求凭据：got=%q want=%q", tok, secret)
			}
			if ae != "br, gzip" {
				t.Fatalf("CleanResponse=false 不应收敛 Accept-Encoding：got=%q", ae)
			}
			if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "br" ||
				resp.Header.Get("Content-Length") != strconv.Itoa(len(brPayload)) ||
				resp.Header.Get("Content-MD5") != "md5-intact" ||
				resp.Header.Get("Content-Digest") != "sha-256=:intact:" ||
				!bytes.Equal(body, brPayload) {
				t.Fatalf("CleanResponse=false 响应未原样透传：status=%d hdr=%v body=%q", resp.StatusCode, resp.Header, body)
			}
			if len(audited) == 0 || audited[0] != (vault.AuditEvent{Credential: "nc", Host: "noclean.example.test"}) {
				t.Fatalf("CleanResponse=false 仍应审计替换事件：%v", audited)
			}
		})
	}
}

func TestLocalRedirectsPassthroughAndLocationCleaning(t *testing.T) {
	secret, dummy := "redir-s3cr/et", mustDummy(t)
	var hits atomic.Int32
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		code, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/"))
		w.Header().Set("Location", "https://other.example.test/next?raw="+secret+"&esc="+url.QueryEscape(secret))
		w.WriteHeader(code)
		_, _ = io.WriteString(w, "redirect "+secret)
	}), vault.Credential{
		Name: "redir", Secret: secret, Dummy: dummy,
		Hosts: []string{"redir.example.test"}, ApplyToHTTP: true, CleanResponse: true,
	})

	for i, code := range []int{301, 302, 307, 308} {
		resp, body := sendPlainReq(t, env.proxyAddr, "GET", fmt.Sprintf(
			"GET /%d HTTP/1.1\r\nHost: redir.example.test\r\nX-Token: %s\r\nConnection: close\r\n\r\n", code, dummy))
		loc := resp.Header.Get("Location")
		wantLoc := "https://other.example.test/next?raw=" + dummy + "&esc=" + dummy
		if resp.StatusCode != code || loc != wantLoc || string(body) != "redirect "+dummy ||
			strings.Contains(loc, secret) || bytes.Contains(body, []byte(secret)) {
			t.Fatalf("redirect %d mismatch: status=%d loc=%q body=%q", code, resp.StatusCode, loc, body)
		}
		if hits.Load() != int32(i+1) {
			t.Fatalf("proxy followed redirect %d: hits=%d want=%d", code, hits.Load(), i+1)
		}
	}
}

func TestLocalConnectionHopByHopCustomHeaderStripping(t *testing.T) {
	var mu sync.Mutex
	var sawCustomReq, sawNormalReq string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		sawCustomReq = r.Header.Get("X-Custom-Hop")
		sawNormalReq = r.Header.Get("X-Normal")
		mu.Unlock()
		w.Header().Add("Connection", "X-Resp-Hop")
		w.Header().Set("X-Resp-Hop", "should-strip")
		w.Header().Set("X-Resp-Keep", "keep-me")
		_, _ = io.WriteString(w, "ok")
	}), vault.Credential{Name: "hop", Secret: "hop-secret", Dummy: mustDummy(t), Hosts: []string{"hop.example.test"}, ApplyToHTTP: true})

	resp, body := sendPlainReq(t, env.proxyAddr, "GET",
		"GET / HTTP/1.1\r\nHost: hop.example.test\r\nConnection: close, X-Custom-Hop\r\nX-Custom-Hop: drop-me\r\nX-Normal: pass-me\r\n\r\n")
	mu.Lock()
	customReq, normalReq := sawCustomReq, sawNormalReq
	mu.Unlock()
	if resp.StatusCode != 200 || string(body) != "ok" || customReq != "" || normalReq != "pass-me" ||
		resp.Header.Get("X-Resp-Hop") != "" || resp.Header.Get("X-Resp-Keep") != "keep-me" {
		t.Fatalf("hop-by-hop stripping mismatch: reqCustom=%q reqNormal=%q respHdr=%v", customReq, normalReq, resp.Header)
	}
}

func TestDrainResponseTailOverflowRejected(t *testing.T) {
	if err := drainResponseTail(bytes.NewReader(bytes.Repeat([]byte("a"), 100<<10)), codingIdentity); err != nil {
		t.Fatalf("codingIdentity drainResponseTail = %v, want nil", err)
	}
	if err := drainResponseTail(bytes.NewReader(bytes.Repeat([]byte("a"), (64<<10)-1)), codingDeflate); err != nil {
		t.Fatalf("drainResponseTail under 64 KiB = %v, want nil", err)
	}
	if err := drainResponseTail(bytes.NewReader(bytes.Repeat([]byte("a"), 64<<10)), codingDeflate); err == nil || !strings.Contains(err.Error(), "过多未消费数据") {
		t.Fatalf("drainResponseTail at 64 KiB = %v, want overflow error", err)
	}

	// End-to-end HTTP/2 deflated response with >64 KiB unconsumed tail (beyond bufio's 4 KiB buffer) aborts the cleaned stream.
	secret, dummy := "tail-overflow-secret", mustDummy(t)
	validZlib := compressData(t, "zlib", []byte("body "+secret))
	withOverflowTail := append(append([]byte(nil), validZlib...), bytes.Repeat([]byte{0x42}, 72<<10)...)
	env := newTLSProxyEnv(t, []string{"tail.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "deflate")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		_, _ = w.Write(withOverflowTail)
	}), vault.Credential{Name: "tail", Secret: secret, Dummy: dummy, Hosts: []string{"tail.example.test"}, CleanResponse: true})

	client := newProxyHTTPClient(t, env.proxyAddr, "tail.example.test", env.roots, true)
	req, err := http.NewRequest("GET", "https://tail.example.test/", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Token", dummy)
	req.Header.Set("Accept-Encoding", "deflate")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("H2 request failed before body: %v", err)
	}
	defer resp.Body.Close()
	body, rerr := io.ReadAll(resp.Body)
	var streamErr http2.StreamError
	if !errors.As(rerr, &streamErr) {
		t.Fatalf("overflow tail should abort H2 stream with StreamError, got err=%v bodyLen=%d", rerr, len(body))
	}
	if bytes.Contains(body, []byte(secret)) {
		t.Fatalf("overflow tail stream leaked secret: %q", body)
	}
}
