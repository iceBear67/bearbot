package proto

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"bearbot/daemon/internal/vault"
)

func TestLocalAuthorizationBearerReplacement(t *testing.T) {
	secret, dummy := "bearer-secret", mustDummy(t)
	var mu sync.Mutex
	var seen []string
	env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		seen = append(seen, auth, r.Header.Get("X-Token"))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "echo "+auth)
	}), vault.Credential{
		Name: "bearer", Secret: secret, Dummy: dummy,
		Hosts: []string{"bearer.example.test"}, Placements: []string{"authorization:bearer"},
		ApplyToHTTP: true, CleanResponse: true,
	})

	send := func(auth string) string {
		t.Helper()
		resp, body := sendPlainReq(t, env.proxyAddr, "GET", fmt.Sprintf(
			"GET / HTTP/1.1\r\nHost: bearer.example.test\r\nAuthorization: %s\r\nX-Token: %s\r\nConnection: close\r\n\r\n", auth, dummy))
		if resp.StatusCode != 200 {
			t.Fatalf("状态码 = %d", resp.StatusCode)
		}
		return string(body)
	}
	basicPayload := base64.StdEncoding.EncodeToString([]byte(dummy + ":pw"))
	if body := send("bearer " + dummy); body != "echo bearer "+dummy {
		t.Fatalf("Bearer 响应正文 = %q", body)
	}
	if body := send("Basic " + basicPayload); body != "echo Basic "+basicPayload {
		t.Fatalf("非 Bearer Authorization 被修改：%q", body)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"bearer " + secret, dummy, "Basic " + basicPayload, dummy}
	if !slices.Equal(seen, want) {
		t.Fatalf("上游记录 = %v，期望 %v", seen, want)
	}
}

func TestLocalAuthorizationBearerInTrailersAndH2AndMultipleHeaders(t *testing.T) {
	t.Run("h1-chunked-trailer-early-response-cleaning", func(t *testing.T) {
		secret, dummy := "bearer-trailer-h1-secret-98765", mustDummy(t)
		var mu sync.Mutex
		var gotTrailer string
		env := newHTTPProxyEnv(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.ReadAll(r.Body)
			tr := r.Trailer.Get("Authorization")
			mu.Lock()
			gotTrailer = tr
			mu.Unlock()
			_, _ = io.WriteString(w, "echo:"+tr+"|raw:"+secret)
		}), vault.Credential{
			Name: "bt1", Secret: secret, Dummy: dummy,
			Hosts: []string{"bt.example.test"}, Placements: []string{"authorization:bearer"},
			ApplyToHTTP: true, CleanResponse: true,
		})

		conn := dialProxyPlain(t, env.proxyAddr)
		writeAllTest(t, conn, []byte("POST /tr HTTP/1.1\r\nHost: bt.example.test\r\nTransfer-Encoding: chunked\r\nTrailer: Authorization\r\nConnection: close\r\n\r\n4\r\npart\r\n"))
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "POST"})
		if err != nil {
			t.Fatalf("读取提前响应头失败：%v", err)
		}
		writeAllTest(t, conn, []byte("0\r\nAuthorization: Bearer "+dummy+"\r\n\r\n"))
		respBody, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		mu.Lock()
		tr := gotTrailer
		mu.Unlock()
		if err != nil || resp.StatusCode != 200 || tr != "Bearer "+secret ||
			string(respBody) != "echo:Bearer "+dummy+"|raw:"+dummy || bytes.Contains(respBody, []byte(secret)) {
			t.Fatalf("H1 Bearer trailer 清洗失败：err=%v status=%d tr=%q body=%q", err, resp.StatusCode, tr, respBody)
		}
	})

	t.Run("h2-trailer-early-response-cleaning-and-authorization-trailer-rejected", func(t *testing.T) {
		secret, dummy := "bearer-trailer-h2-secret-54321", mustDummy(t)
		// Verify buildStreamingPotential includes authorization:bearer for case-insensitive Authorization trailers.
		snap := mustSnapshot(t, 1, vault.Credential{
			Name: "bt-unit", Secret: secret, Dummy: dummy,
			Hosts: []string{"bth2.example.test"}, Placements: []string{"authorization:bearer"},
			CleanResponse: true,
		})
		matcher, err := snap.Matcher("bth2.example.test", vault.SchemeHTTPS)
		if err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"Authorization", "authorization", "AUTHORIZATION"} {
			pot, err := buildStreamingPotential(matcher, matcher.Candidates("/"), nil, http.Header{key: nil})
			if err != nil {
				t.Fatalf("buildStreamingPotential(%q): %v", key, err)
			}
			if !pot.HasCleanable() {
				t.Fatalf("buildStreamingPotential(%q) omitted authorization:bearer candidate", key)
			}
		}

		// Per RFC 7230 §4.1.2 / httpguts.ValidTrailerHeader, HTTP/2 rejects Authorization in trailers with PROTOCOL_ERROR.
		var authHits int
		authEnv := newTLSProxyEnv(t, []string{"bth2auth.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			authHits++
			_, _ = io.ReadAll(r.Body)
			_, _ = io.WriteString(w, "ok")
		}), vault.Credential{
			Name: "bt-auth", Secret: secret, Dummy: dummy,
			Hosts: []string{"bth2auth.example.test"}, Placements: []string{"authorization:bearer"},
			CleanResponse: true,
		})
		authClient := newProxyHTTPClient(t, authEnv.proxyAddr, "bth2auth.example.test", authEnv.roots, true)
		prAuth, pwAuth := io.Pipe()
		reqAuth, err := http.NewRequest("POST", "https://bth2auth.example.test/tr", prAuth)
		if err != nil {
			t.Fatal(err)
		}
		reqAuth.Trailer = http.Header{"Authorization": nil}
		go func() {
			_, _ = io.WriteString(pwAuth, "chunk1")
			reqAuth.Trailer.Set("Authorization", "Bearer "+dummy)
			_ = pwAuth.Close()
		}()
		if resp, err := authClient.Do(reqAuth); err == nil {
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			t.Fatalf("HTTP/2 Authorization trailer unexpectedly succeeded: status=%d", resp.StatusCode)
		} else if !strings.Contains(err.Error(), "PROTOCOL_ERROR") {
			t.Fatalf("HTTP/2 Authorization trailer error = %v, want PROTOCOL_ERROR", err)
		}

		// Valid HTTP/2 trailer (X-Auth) with early upstream response headers cleans response via buildStreamingPotential.
		headSent := make(chan struct{})
		var headOnce sync.Once
		var mu sync.Mutex
		var gotTrailer string
		env := newTLSProxyEnv(t, []string{"bth2.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			headOnce.Do(func() { close(headSent) })
			_, _ = io.ReadAll(r.Body)
			tr := r.Trailer.Get("X-Auth")
			mu.Lock()
			gotTrailer = tr
			mu.Unlock()
			_, _ = io.WriteString(w, "h2echo:"+tr+"|raw:"+secret)
		}), vault.Credential{
			Name: "bt2", Secret: secret, Dummy: dummy,
			Hosts: []string{"bth2.example.test"}, Placements: []string{"header:X-Auth"},
			CleanResponse: true,
		})

		client := newProxyHTTPClient(t, env.proxyAddr, "bth2.example.test", env.roots, true)
		pr, pw := io.Pipe()
		req, err := http.NewRequest("POST", "https://bth2.example.test/tr", pr)
		if err != nil {
			t.Fatal(err)
		}
		req.Trailer = http.Header{"X-Auth": nil}
		writeErrCh := make(chan error, 1)
		go func() {
			if _, err := io.WriteString(pw, "chunk1"); err != nil {
				writeErrCh <- err
				_ = pw.CloseWithError(err)
				return
			}
			<-headSent
			req.Trailer.Set("X-Auth", "Bearer "+dummy)
			writeErrCh <- pw.Close()
		}()
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("H2 trailer 请求失败：%v", err)
		}
		respBody, rerr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if werr := <-writeErrCh; werr != nil {
			t.Fatalf("H2 请求体写入失败：%v", werr)
		}
		mu.Lock()
		tr := gotTrailer
		mu.Unlock()
		if rerr != nil || resp.ProtoMajor != 2 || resp.StatusCode != 200 || tr != "Bearer "+secret ||
			string(respBody) != "h2echo:Bearer "+dummy+"|raw:"+dummy || bytes.Contains(respBody, []byte(secret)) {
			t.Fatalf("H2 trailer 清洗失败：rerr=%v proto=%d status=%d tr=%q body=%q", rerr, resp.ProtoMajor, resp.StatusCode, tr, respBody)
		}
	})

	t.Run("h2-bearer-and-multiple-authorization-headers", func(t *testing.T) {
		secBearer, dumBearer := "h2-bearer-sec", mustDummy(t)
		secBasic, dumBasic := "h2-basic-sec", mustDummy(t)
		var mu sync.Mutex
		var gotAuthVals []string
		env := newTLSProxyEnv(t, []string{"mb.example.test"}, []string{"h2"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			vals := slices.Clone(r.Header.Values("Authorization"))
			mu.Lock()
			gotAuthVals = vals
			mu.Unlock()
			_, _ = io.WriteString(w, strings.Join(vals, " | "))
		}),
			vault.Credential{
				Name: "bearer", Secret: secBearer, Dummy: dumBearer,
				Hosts: []string{"mb.example.test"}, Placements: []string{"authorization:bearer"}, CleanResponse: true,
			},
			vault.Credential{
				Name: "basic", Secret: secBasic, Dummy: dumBasic,
				Hosts: []string{"mb.example.test"}, Placements: []string{"authorization:basic"}, CleanResponse: true,
			},
		)

		client := newProxyHTTPClient(t, env.proxyAddr, "mb.example.test", env.roots, true)
		// Single Bearer over HTTP/2.
		resp, body := doHTTPReq(t, client, "GET", "https://mb.example.test/one", map[string]string{"Authorization": "Bearer " + dumBearer}, nil)
		if resp.ProtoMajor != 2 || resp.StatusCode != 200 || string(body) != "Bearer "+dumBearer {
			t.Fatalf("H2 single Bearer 失败：proto=%d status=%d body=%q", resp.ProtoMajor, resp.StatusCode, body)
		}
		mu.Lock()
		if !slices.Equal(gotAuthVals, []string{"Bearer " + secBearer}) {
			mu.Unlock()
			t.Fatalf("H2 single Bearer 上游值 = %v", gotAuthVals)
		}
		mu.Unlock()

		// Multiple Authorization headers (one Bearer, one Basic) in same request.
		req, err := http.NewRequest("GET", "https://mb.example.test/multi", nil)
		if err != nil {
			t.Fatal(err)
		}
		basicDummy := base64.StdEncoding.EncodeToString([]byte("u:" + dumBasic))
		basicReal := base64.StdEncoding.EncodeToString([]byte("u:" + secBasic))
		req.Header.Add("Authorization", "Bearer "+dumBearer)
		req.Header.Add("Authorization", "Basic "+basicDummy)
		resp, err = client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, rerr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if rerr != nil || resp.StatusCode != 200 {
			t.Fatalf("multi Authorization 请求失败：status=%d err=%v", resp.StatusCode, rerr)
		}
		mu.Lock()
		if !slices.Equal(gotAuthVals, []string{"Bearer " + secBearer, "Basic " + basicReal}) {
			mu.Unlock()
			t.Fatalf("multi Authorization 上游值 = %v", gotAuthVals)
		}
		mu.Unlock()
		if bytes.Contains(body, []byte(secBearer)) || bytes.Contains(body, []byte(secBasic)) || bytes.Contains(body, []byte(basicReal)) {
			t.Fatalf("multi Authorization 响应泄露凭据：%q", body)
		}
	})
}
