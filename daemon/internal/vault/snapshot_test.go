package vault

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

func testCredential(t *testing.T, name, secret string, hosts, paths, placements []string, applyHTTP bool) Credential {
	t.Helper()
	dummy, err := NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	return Credential{
		Name:         name,
		Secret:       secret,
		Dummy:        dummy,
		Hosts:        hosts,
		PathPrefixes: paths,
		Placements:   placements,
		ApplyToHTTP:  applyHTTP,
		UpdatedAt:    time.Unix(1700000000, 0).UTC(),
	}
}

func mustSnapshot(t *testing.T, version int64, creds ...Credential) *Snapshot {
	t.Helper()
	snap, err := NewSnapshot(version, creds)
	if err != nil {
		t.Fatalf("NewSnapshot: %v", err)
	}
	return snap
}

func mustMatcher(t *testing.T, snap *Snapshot, host string, scheme Scheme) *Matcher {
	t.Helper()
	m, err := snap.Matcher(host, scheme)
	if err != nil {
		t.Fatalf("Matcher(%q, %v): %v", host, scheme, err)
	}
	return m
}

func candidateNames(candidates []Candidate) []string {
	names := make([]string, 0, len(candidates))
	for _, c := range candidates {
		names = append(names, c.Name())
	}
	sort.Strings(names)
	return names
}

func candidateByName(t *testing.T, candidates []Candidate, name string) Candidate {
	t.Helper()
	for _, c := range candidates {
		if c.Name() == name {
			return c
		}
	}
	t.Fatalf("candidate %q not found in %v", name, candidateNames(candidates))
	return Candidate{}
}

func TestNewSnapshotValidation(t *testing.T) {
	base := testCredential(t, "base", "secret", []string{"Example.COM."}, []string{"/api/"}, []string{"header:Authorization"}, false)
	if _, err := NewSnapshot(-1, []Credential{base}); err == nil {
		t.Fatal("negative version accepted")
	}
	snap := mustSnapshot(t, 0, base)
	cred, ok := snap.Lookup("base")
	if !ok {
		t.Fatal("Lookup missing base")
	}
	if cred.Name != "base" || cred.Secret != "secret" || cred.Dummy != base.Dummy {
		t.Fatalf("compiled credential = %+v", cred)
	}
	if !reflect.DeepEqual(cred.Hosts, []string{"example.com"}) || !reflect.DeepEqual(cred.PathPrefixes, []string{"/api"}) || !reflect.DeepEqual(cred.Placements, []string{"header:authorization"}) {
		t.Fatalf("normalized credential = %+v", cred)
	}
	all := snap.Credentials()
	all[0].Secret = "mutated"
	all[0].Hosts[0] = "changed.example"
	again, _ := snap.Lookup("base")
	if again.Secret != "secret" || again.Hosts[0] != "example.com" {
		t.Fatal("snapshot exposed mutable slices")
	}

	dupName := testCredential(t, "base", "other", nil, nil, nil, false)
	if _, err := NewSnapshot(1, []Credential{base, dupName}); err == nil {
		t.Fatal("duplicate name accepted")
	}
	dupDummy := testCredential(t, "other", "secret", nil, nil, nil, false)
	dupDummy.Dummy = base.Dummy
	if _, err := NewSnapshot(1, []Credential{base, dupDummy}); err == nil {
		t.Fatal("duplicate dummy accepted")
	}
	invalidCases := []Credential{
		testCredential(t, "baddummy", "s", nil, nil, nil, false),
		testCredential(t, "badhost", "s", []string{"bad host"}, nil, nil, false),
		testCredential(t, "badpath", "s", nil, []string{"api"}, nil, false),
		testCredential(t, "badplacement", "s", nil, nil, []string{"cookie"}, false),
		testCredential(t, "nlheader", "line1\nline2", nil, nil, nil, false),
		testCredential(t, "nlheader2", "line1\rline2", nil, nil, []string{"header:X-Test"}, false),
		testCredential(t, "", "s", nil, nil, nil, false),
	}
	invalidCases[0].Dummy = "bbv1_invalid"
	for _, c := range invalidCases {
		if _, err := NewSnapshot(1, []Credential{c}); err == nil {
			t.Fatalf("NewSnapshot accepted invalid credential %+v", c)
		}
	}
	bodyNewline := testCredential(t, "nlbody", "line1\nline2", nil, nil, []string{"body"}, false)
	if _, err := NewSnapshot(1, []Credential{bodyNewline}); err != nil {
		t.Fatalf("body placement rejected newline secret: %v", err)
	}
}

func TestMatcherHostSuffixSchemeAndCache(t *testing.T) {
	base := testCredential(t, "base", "s1", []string{"example.com"}, nil, nil, false)
	sub := testCredential(t, "sub", "s2", []string{"sub.example.com"}, nil, nil, false)
	wild := testCredential(t, "wild", "s3", nil, nil, nil, false)
	httpCred := testCredential(t, "http", "s4", []string{"example.com"}, nil, nil, true)
	wildHTTP := testCredential(t, "wildhttp", "s5", nil, nil, nil, true)
	snap := mustSnapshot(t, 3, base, sub, wild, httpCred, wildHTTP)

	cases := []struct {
		host   string
		scheme Scheme
		want   []string
	}{
		{"EXAMPLE.com.", SchemeHTTPS, []string{"base", "http", "wild", "wildhttp"}},
		{"a.example.com", SchemeHTTPS, []string{"base", "http", "wild", "wildhttp"}},
		{"sub.example.com", SchemeHTTPS, []string{"base", "http", "sub", "wild", "wildhttp"}},
		{"deep.sub.example.com", SchemeHTTPS, []string{"base", "http", "sub", "wild", "wildhttp"}},
		{"badexample.com", SchemeHTTPS, []string{"wild", "wildhttp"}},
		{"example.com", SchemeHTTP, []string{"http", "wildhttp"}},
		{"sub.example.com", SchemeHTTP, []string{"http", "wildhttp"}},
		{"other.example.org", SchemeHTTP, []string{"wildhttp"}},
	}
	for _, tc := range cases {
		m := mustMatcher(t, snap, tc.host, tc.scheme)
		got := candidateNames(m.Candidates("/"))
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("Matcher(%q, %d) = %v, want %v", tc.host, tc.scheme, got, tc.want)
		}
	}
	if _, err := snap.Matcher("example.com", Scheme(99)); err == nil {
		t.Fatal("invalid scheme accepted")
	}
	if _, err := snap.Matcher("bad host", SchemeHTTPS); err == nil {
		t.Fatal("invalid host accepted")
	}

	multi := testCredential(t, "multi", "s6", []string{"sub.example.com", "example.com", "com"}, nil, nil, false)
	multiSnap := mustSnapshot(t, 1, multi)
	got := candidateNames(mustMatcher(t, multiSnap, "a.sub.example.com", SchemeHTTPS).Candidates("/"))
	if !reflect.DeepEqual(got, []string{"multi"}) {
		t.Fatalf("multi suffix candidates = %v, want single entry", got)
	}

	only := mustSnapshot(t, 1, base)
	if mustMatcher(t, only, "other.example", SchemeHTTPS).HasCandidates() {
		t.Fatal("HasCandidates true without matching credential")
	}
	if !mustMatcher(t, only, "api.example.com", SchemeHTTPS).HasCandidates() {
		t.Fatal("HasCandidates false for matching host")
	}
	if mustMatcher(t, only, "api.example.com", SchemeHTTP).HasCandidates() {
		t.Fatal("HasCandidates true for HTTP with apply_to_http false")
	}

	first := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	again := mustMatcher(t, snap, "EXAMPLE.COM.", SchemeHTTPS)
	if first != again {
		t.Fatal("matcher cache did not return the same matcher")
	}
	for i := 0; i < 1100; i++ {
		host := fmt.Sprintf("h%d.cache.example.com", i)
		if _, err := snap.Matcher(host, SchemeHTTPS); err != nil {
			t.Fatal(err)
		}
	}
	snap.cache.mu.Lock()
	entries := len(snap.cache.entries)
	orderLen := snap.cache.order.Len()
	snap.cache.mu.Unlock()
	if entries != matcherCacheCapacity || orderLen != matcherCacheCapacity {
		t.Fatalf("cache grew to entries=%d order=%d, cap=%d", entries, orderLen, matcherCacheCapacity)
	}
	if refreshed := mustMatcher(t, snap, "h1099.cache.example.com", SchemeHTTPS); refreshed == nil {
		t.Fatal("cached matcher missing")
	}
	fresh := mustSnapshot(t, 4, base)
	fresh.cache.mu.Lock()
	freshEntries := len(fresh.cache.entries)
	fresh.cache.mu.Unlock()
	if freshEntries != 0 {
		t.Fatalf("new snapshot inherited %d cache entries", freshEntries)
	}
}

func TestMatcherPathAndPlacements(t *testing.T) {
	all := testCredential(t, "all", "s-all", nil, nil, nil, false)
	api := testCredential(t, "api", "s-api", nil, []string{"/api"}, []string{"header:Authorization", "query:Token", "authorization:basic", "path", "body"}, false)
	v1 := testCredential(t, "v1", "s-v1", nil, []string{"/v1/"}, []string{"header:*"}, false)
	queryAll := testCredential(t, "queryall", "s-q", nil, nil, []string{"query:*"}, false)
	snap := mustSnapshot(t, 2, all, api, v1, queryAll)

	cases := []struct {
		path string
		want []string
	}{
		{"/api", []string{"all", "api", "queryall"}},
		{"/api/v1", []string{"all", "api", "queryall"}},
		{"/api/", []string{"all", "api", "queryall"}},
		{"/apiv2", []string{"all", "queryall"}},
		{"/v1", []string{"all", "queryall", "v1"}},
		{"/v1/items", []string{"all", "queryall", "v1"}},
		{"/v2", []string{"all", "queryall"}},
		{"/", []string{"all", "queryall"}},
		{"/API", []string{"all", "queryall"}},
	}
	for _, tc := range cases {
		m := mustMatcher(t, snap, "service.example", SchemeHTTPS)
		got := candidateNames(m.Candidates(tc.path))
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("Candidates(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}

	cands := mustMatcher(t, snap, "service.example", SchemeHTTPS).Candidates("/api")
	apiCand := candidateByName(t, cands, "api")
	if !apiCand.AllowsPath("/api") || !apiCand.AllowsPath("/api/v1") || apiCand.AllowsPath("/apiv2") || apiCand.AllowsPath("/") {
		t.Fatal("api AllowsPath is wrong")
	}
	if !apiCand.AllowsHeader("authorization") || !apiCand.AllowsHeader("AUTHORIZATION") || apiCand.AllowsHeader("X-Test") {
		t.Fatal("api AllowsHeader is wrong")
	}
	if !apiCand.AllowsQuery("Token") || apiCand.AllowsQuery("token") || apiCand.AllowsQuery("other") {
		t.Fatal("api AllowsQuery is wrong")
	}
	if !apiCand.AllowsBasicAuth() || !apiCand.AllowsPathPlacement() || !apiCand.AllowsBody() {
		t.Fatal("api placements should all be allowed")
	}
	v1Cand := candidateByName(t, mustMatcher(t, snap, "service.example", SchemeHTTPS).Candidates("/v1"), "v1")
	if !v1Cand.AllowsHeader("any") || v1Cand.AllowsBasicAuth() || v1Cand.AllowsQuery("x") || v1Cand.AllowsPathPlacement() || v1Cand.AllowsBody() {
		t.Fatal("v1 header:* placements are wrong")
	}
	allCand := candidateByName(t, cands, "all")
	if !allCand.AllowsHeader("x") || !allCand.AllowsQuery("x") || !allCand.AllowsBasicAuth() || !allCand.AllowsPathPlacement() || !allCand.AllowsBody() {
		t.Fatal("empty placements must allow every location")
	}
	qCand := candidateByName(t, cands, "queryall")
	if !qCand.AllowsQuery("anything") || qCand.AllowsHeader("x") || qCand.AllowsBasicAuth() || qCand.AllowsPathPlacement() || qCand.AllowsBody() {
		t.Fatal("query:* placements are wrong")
	}
}

func TestStreamReplacementCrossChunkAndNonRecursive(t *testing.T) {
	dummyA, err := NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	dummyB, err := NewDummy()
	if err != nil {
		t.Fatal(err)
	}
	credA := Credential{Name: "a", Secret: "real-A", Dummy: dummyA}
	credB := Credential{Name: "b", Secret: "hidden-" + dummyB + "-bbv1_literal", Dummy: dummyB}
	snap := mustSnapshot(t, 5, credA, credB)
	catcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	cands := catcher.Candidates("/")
	candA := candidateByName(t, cands, "a")
	candB := candidateByName(t, cands, "b")
	if candA.Dummy() != dummyA || candB.Dummy() != dummyB {
		t.Fatal("candidate dummies mismatch")
	}
	pairs := []ReplacePair{candA.HeaderPair(), candB.HeaderPair()}
	input := "pre-" + dummyA + "-mid-" + dummyB + "-post"
	expected := "pre-real-A-mid-hidden-" + dummyB + "-bbv1_literal-post"

	for _, chunk := range []int{1, 2, 3, 5, 17, 36, 37, 38, 64, len(input) + 10} {
		set := catcher.NewReplacedSet()
		var out bytes.Buffer
		r, err := NewStreamReplacer(&out, pairs, set)
		if err != nil {
			t.Fatalf("chunk %d: NewStreamReplacer: %v", chunk, err)
		}
		for pos := 0; pos < len(input); pos += chunk {
			end := pos + chunk
			if end > len(input) {
				end = len(input)
			}
			if _, err := r.Write([]byte(input[pos:end])); err != nil {
				t.Fatalf("chunk %d: Write: %v", chunk, err)
			}
		}
		if err := r.Flush(); err != nil {
			t.Fatalf("chunk %d: Flush: %v", chunk, err)
		}
		if r.Replaced() != set {
			t.Fatalf("chunk %d: Replaced() did not return the replacement record", chunk)
		}
		if out.String() != expected {
			t.Fatalf("chunk %d: output = %q, want %q", chunk, out.String(), expected)
		}
		if names := set.Names(); !reflect.DeepEqual(names, []string{"a", "b"}) {
			t.Fatalf("chunk %d: names = %v", chunk, names)
		}
		if set.Empty() {
			t.Fatalf("chunk %d: set is empty", chunk)
		}
	}

	set := catcher.NewReplacedSet()
	var streamed bytes.Buffer
	if err := ReplaceStream(&streamed, strings.NewReader(input), pairs, set); err != nil {
		t.Fatalf("ReplaceStream: %v", err)
	}
	if streamed.String() != expected {
		t.Fatalf("ReplaceStream = %q", streamed.String())
	}
	outBytes, err := ReplaceBytes([]byte(input), pairs, set)
	if err != nil || string(outBytes) != expected {
		t.Fatalf("ReplaceBytes = %q, %v", outBytes, err)
	}

	partial := "abc " + dummyA[:len(dummyA)-1]
	set = catcher.NewReplacedSet()
	outBytes, err = ReplaceBytes([]byte(partial), []ReplacePair{candA.HeaderPair()}, set)
	if err != nil || string(outBytes) != partial {
		t.Fatalf("partial token replaced: %q, %v", outBytes, err)
	}
	if !set.Empty() {
		t.Fatal("partial token recorded as replaced")
	}

	set = catcher.NewReplacedSet()
	outBytes, err = ReplaceBytes([]byte("keep "+dummyB), []ReplacePair{candA.HeaderPair()}, set)
	if err != nil || string(outBytes) != "keep "+dummyB {
		t.Fatalf("unauthorized dummy changed: %q, %v", outBytes, err)
	}
	if !set.Empty() {
		t.Fatal("unmatched pair recorded")
	}

	set = catcher.NewReplacedSet()
	outBytes, err = ReplaceBytes([]byte(input), nil, set)
	if err != nil || string(outBytes) != input {
		t.Fatalf("empty pairs changed input: %q, %v", outBytes, err)
	}
	if !set.Empty() {
		t.Fatal("empty pairs recorded credentials")
	}

	// A real secret containing a placeholder token is written verbatim and not scanned again.
	secretContainsDummy := "secret-" + dummyB + "-bbv1_"
	credX := Credential{Name: "x", Secret: secretContainsDummy, Dummy: dummyA}
	credY := Credential{Name: "y", Secret: "yyy", Dummy: dummyB}
	second := mustSnapshot(t, 1, credX, credY)
	secondCand := candidateByName(t, mustMatcher(t, second, "h.example", SchemeHTTPS).Candidates("/"), "x")
	secondSet := second.NewReplacedSet()
	outBytes, err = ReplaceBytes([]byte("["+dummyA+"]"), []ReplacePair{secondCand.HeaderPair()}, secondSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(outBytes) != "[secret-"+dummyB+"-bbv1_]" {
		t.Fatalf("recursive replacement occurred: %q", outBytes)
	}
	if !reflect.DeepEqual(secondSet.Names(), []string{"x"}) {
		t.Fatalf("names = %v", secondSet.Names())
	}
}

func TestStreamReplacerErrors(t *testing.T) {
	cred := testCredential(t, "a", "secret", nil, nil, nil, false)
	snap := mustSnapshot(t, 1, cred)
	otherSnap := mustSnapshot(t, 2, testCredential(t, "b", "secret", nil, nil, nil, false))
	cand := candidateByName(t, mustMatcher(t, snap, "x.example", SchemeHTTPS).Candidates("/"), "a")
	otherCand := candidateByName(t, mustMatcher(t, otherSnap, "x.example", SchemeHTTPS).Candidates("/"), "b")
	set := snap.NewReplacedSet()
	var out bytes.Buffer
	if _, err := NewStreamReplacer(&out, []ReplacePair{cand.HeaderPair()}, nil); err == nil {
		t.Fatal("nil replaced set accepted")
	}
	if _, err := NewStreamReplacer(&out, []ReplacePair{{Dummy: "bbv1_" + strings.Repeat("a", 32), Value: []byte("x")}}, set); err == nil {
		t.Fatal("unknown dummy accepted")
	}
	if _, err := NewStreamReplacer(&out, []ReplacePair{cand.HeaderPair(), cand.QueryPair()}, set); err == nil {
		t.Fatal("duplicate dummy accepted")
	}
	if _, err := NewStreamReplacer(&out, []ReplacePair{otherCand.HeaderPair()}, set); err == nil {
		t.Fatal("pair from another snapshot accepted")
	}
	if _, err := NewStreamReplacer(nil, []ReplacePair{cand.HeaderPair()}, set); err == nil {
		t.Fatal("nil writer accepted")
	}
	if _, err := ReplaceBytes([]byte("x"), []ReplacePair{cand.HeaderPair()}, nil); err == nil {
		t.Fatal("nil replaced set accepted by ReplaceBytes")
	}
}

func TestEncodingTools(t *testing.T) {
	secret := "a b/+&?=%"
	cred := testCredential(t, "enc", secret, nil, nil, nil, false)
	snap := mustSnapshot(t, 1, cred)
	cand := candidateByName(t, mustMatcher(t, snap, "x.example", SchemeHTTPS).Candidates("/"), "enc")

	if string(cand.HeaderValue()) != secret {
		t.Fatalf("HeaderValue = %q", cand.HeaderValue())
	}
	if string(cand.QueryValue()) != url.QueryEscape(secret) {
		t.Fatalf("QueryValue = %q, want %q", cand.QueryValue(), url.QueryEscape(secret))
	}
	if string(cand.PathValue()) != url.PathEscape(secret) {
		t.Fatalf("PathValue = %q, want %q", cand.PathValue(), url.PathEscape(secret))
	}
	headerPair := cand.HeaderPair()
	if headerPair.Dummy != cand.Dummy() || string(headerPair.Value) != secret {
		t.Fatalf("HeaderPair = %+v", headerPair)
	}
	queryPair := cand.QueryPair()
	if queryPair.Dummy != cand.Dummy() || string(queryPair.Value) != url.QueryEscape(secret) {
		t.Fatalf("QueryPair = %+v", queryPair)
	}
	pathPair := cand.PathPair()
	if pathPair.Dummy != cand.Dummy() || string(pathPair.Value) != url.PathEscape(secret) {
		t.Fatalf("PathPair = %+v", pathPair)
	}
	pairValue := []byte("value")
	custom := cand.Pair(pairValue)
	pairValue[0] = 'X'
	if string(custom.Value) != "value" {
		t.Fatal("Pair did not copy the value")
	}

	jsonTypes := []string{"application/json", "application/json; charset=utf-8", "application/ld+json"}
	for _, ct := range jsonTypes {
		got, ok := cand.BodyValue(ct)
		if !ok {
			t.Fatalf("BodyValue(%q) unsupported", ct)
		}
		if !BodyContentTypeSupported(ct) {
			t.Fatalf("BodyContentTypeSupported(%q) = false", ct)
		}
		var decoded string
		if err := json.Unmarshal([]byte(`"`+string(got)+`"`), &decoded); err != nil {
			t.Fatalf("BodyValue(%q) = %q is not a JSON string: %v", ct, got, err)
		}
		if decoded != secret {
			t.Fatalf("BodyValue(%q) decoded %q", ct, decoded)
		}
		pair, ok := cand.BodyPair(ct)
		if !ok || pair.Dummy != cand.Dummy() || string(pair.Value) != string(got) {
			t.Fatalf("BodyPair(%q) = %+v, %v", ct, pair, ok)
		}
	}
	form, ok := cand.BodyValue("application/x-www-form-urlencoded")
	if !ok || string(form) != url.QueryEscape(secret) {
		t.Fatalf("form BodyValue = %q, %v", form, ok)
	}
	for _, ct := range []string{"text/plain", "text/html; charset=utf-8", "application/xml", "application/atom+xml", "application/graphql"} {
		got, ok := cand.BodyValue(ct)
		if !ok || string(got) != secret {
			t.Fatalf("raw BodyValue(%q) = %q, %v", ct, got, ok)
		}
	}
	for _, ct := range []string{"", "application/octet-stream", "image/png", "application/jsonx", "not a media type"} {
		if got, ok := cand.BodyValue(ct); ok {
			t.Fatalf("BodyValue(%q) = %q, %v; want unsupported", ct, got, ok)
		}
		if BodyContentTypeSupported(ct) {
			t.Fatalf("BodyContentTypeSupported(%q) = true", ct)
		}
		if _, ok := cand.BodyPair(ct); ok {
			t.Fatalf("BodyPair(%q) supported an unsupported type", ct)
		}
	}

	weird := "line1\n\"q\"\\\t\x01end"
	weirdCred := testCredential(t, "weird", weird, nil, nil, []string{"body"}, false)
	weirdSnap := mustSnapshot(t, 1, weirdCred)
	weirdCand := candidateByName(t, mustMatcher(t, weirdSnap, "x.example", SchemeHTTPS).Candidates("/"), "weird")
	jsonBody, ok := weirdCand.BodyValue("application/json")
	if !ok {
		t.Fatal("weird JSON body unsupported")
	}
	var decoded string
	if err := json.Unmarshal([]byte(`"`+string(jsonBody)+`"`), &decoded); err != nil {
		t.Fatalf("weird JSON escape %q invalid: %v", jsonBody, err)
	}
	if decoded != weird {
		t.Fatalf("weird JSON decoded %q, want %q", decoded, weird)
	}
	rawBody, ok := weirdCand.BodyValue("text/plain")
	if !ok || string(rawBody) != weird {
		t.Fatalf("weird raw body = %q, %v", rawBody, ok)
	}
}

func TestReplaceBasicAuthorization(t *testing.T) {
	basic1 := testCredential(t, "basic1", "userpass", nil, []string{"/api"}, []string{"authorization:basic"}, false)
	basic2 := testCredential(t, "basic2", "second", nil, []string{"/api"}, []string{"authorization:basic"}, false)
	headerOnly := testCredential(t, "headeronly", "headersecret", nil, []string{"/api"}, []string{"header:Authorization"}, false)
	bodyOnly := testCredential(t, "bodyonly", "bodysecret", nil, []string{"/api"}, []string{"body"}, false)
	allPaths := testCredential(t, "allpaths", "everywhere", nil, nil, []string{"authorization:basic"}, false)
	snap := mustSnapshot(t, 1, basic1, basic2, headerOnly, bodyOnly, allPaths)
	matcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)

	set := matcher.NewReplacedSet()
	payload := base64.StdEncoding.EncodeToString([]byte("alice:" + basic1.Dummy))
	out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+payload, "/api", set)
	if err != nil {
		t.Fatalf("ReplaceBasicAuthorization: %v", err)
	}
	if !changed {
		t.Fatal("Basic placeholder not replaced")
	}
	if !strings.HasPrefix(out, "Basic ") {
		t.Fatalf("output = %q", out)
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(out, "Basic "))
	if err != nil {
		t.Fatalf("decode output: %v", err)
	}
	if string(decoded) != "alice:userpass" {
		t.Fatalf("decoded output = %q", decoded)
	}
	if !reflect.DeepEqual(set.Names(), []string{"basic1"}) {
		t.Fatalf("names = %v", set.Names())
	}
	sentPayload := base64.StdEncoding.EncodeToString([]byte("alice:userpass"))
	cleaned, err := CleanBytes([]byte("echo "+sentPayload+" raw userpass"), set)
	if err != nil {
		t.Fatal(err)
	}
	if string(cleaned) != "echo "+basic1.Dummy+" raw "+basic1.Dummy {
		t.Fatalf("cleaned basic response = %q", cleaned)
	}

	// Lowercase scheme is accepted and normalized when a replacement occurs.
	set = matcher.NewReplacedSet()
	lowerPayload := base64.StdEncoding.EncodeToString([]byte(basic1.Dummy + ":" + basic2.Dummy))
	out, changed, err = matcher.ReplaceBasicAuthorization("basic "+lowerPayload, "/api", set)
	if err != nil || !changed {
		t.Fatalf("lowercase basic: %q, %v, %v", out, changed, err)
	}
	decoded, _ = base64.StdEncoding.DecodeString(strings.TrimPrefix(out, "Basic "))
	if string(decoded) != "userpass:second" {
		t.Fatalf("multi basic decoded = %q", decoded)
	}
	if !reflect.DeepEqual(set.Names(), []string{"basic1", "basic2"}) {
		t.Fatalf("multi basic names = %v", set.Names())
	}
	multiEcho := base64.StdEncoding.EncodeToString([]byte("userpass:second"))
	cleanedMulti, err := CleanBytes([]byte("echo "+multiEcho), set)
	if err != nil {
		t.Fatal(err)
	}
	if string(cleanedMulti) != "echo "+lowerPayload {
		t.Fatalf("cleaned multi basic = %q, want %q", cleanedMulti, "echo "+lowerPayload)
	}

	// A credential with only header placement is not used for authorization:basic.
	set = matcher.NewReplacedSet()
	onlyHeader := base64.StdEncoding.EncodeToString([]byte(headerOnly.Dummy + ":" + bodyOnly.Dummy))
	if out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+onlyHeader, "/api", set); err != nil || changed || out != "Basic "+onlyHeader {
		t.Fatalf("non-basic placements changed header: %q, %v, %v", out, changed, err)
	}
	if !set.Empty() {
		t.Fatal("set recorded unmodified credential")
	}

	// Path restriction blocks replacement.
	set = matcher.NewReplacedSet()
	if out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+payload, "/other", set); err != nil || changed || out != "Basic "+payload {
		t.Fatalf("path restriction ignored: %q, %v, %v", out, changed, err)
	}

	for _, value := range []string{
		"Bearer " + payload,
		"Basic !!!notbase64",
		"Basic " + base64.StdEncoding.EncodeToString([]byte("nocolon"+"x")),
		"Basic ",
		"Basic",
		"",
	} {
		set = matcher.NewReplacedSet()
		out, changed, err = matcher.ReplaceBasicAuthorization(value, "/api", set)
		if err != nil || changed || out != value {
			t.Fatalf("invalid basic value %q changed: %q, %v, %v", value, out, changed, err)
		}
	}

	if _, _, err := matcher.ReplaceBasicAuthorization("Basic "+payload, "/api", nil); err == nil {
		t.Fatal("nil replaced set accepted")
	}
	otherSnap := mustSnapshot(t, 1, basic1)
	otherMatcher := mustMatcher(t, otherSnap, "example.com", SchemeHTTPS)
	otherSet := snap.NewReplacedSet()
	if _, _, err := otherMatcher.ReplaceBasicAuthorization("Basic "+payload, "/api", otherSet); err == nil {
		t.Fatal("mismatched replaced set accepted")
	}

	newlineCred := testCredential(t, "nlbasic", "line1\nline2", nil, nil, []string{"authorization:basic"}, false)
	nlSnap := mustSnapshot(t, 1, newlineCred)
	nlMatcher := mustMatcher(t, nlSnap, "example.com", SchemeHTTPS)
	nlSet := nlMatcher.NewReplacedSet()
	nlPayload := base64.StdEncoding.EncodeToString([]byte("u:" + newlineCred.Dummy))
	out, changed, err = nlMatcher.ReplaceBasicAuthorization("Basic "+nlPayload, "/", nlSet)
	if err != nil || !changed {
		t.Fatalf("newline basic = %q, %v, %v", out, changed, err)
	}
	decoded, _ = base64.StdEncoding.DecodeString(strings.TrimPrefix(out, "Basic "))
	if string(decoded) != "u:line1\nline2" {
		t.Fatalf("newline basic decoded = %q", decoded)
	}
}

func testCleanSet(t *testing.T, snap *Snapshot, candidates ...Candidate) *ReplacedSet {
	t.Helper()
	set := snap.NewReplacedSet()
	for _, c := range candidates {
		if _, err := ReplaceBytes([]byte(c.Dummy()), []ReplacePair{c.HeaderPair()}, set); err != nil {
			t.Fatal(err)
		}
	}
	return set
}

func TestResponseCleaningEncodingsOverlapAndStreaming(t *testing.T) {
	secretA := "s3cr\"et /+\t\n?é"
	credA := testCredential(t, "a", secretA, nil, nil, []string{"body"}, false)
	credB := testCredential(t, "b", "unselected-secret", nil, nil, []string{"body"}, false)
	snap := mustSnapshot(t, 1, credA, credB)
	candA := candidateByName(t, mustMatcher(t, snap, "x.example", SchemeHTTPS).Candidates("/"), "a")
	set := testCleanSet(t, snap, candA)

	raw := []byte(secretA)
	forms := [][]byte{
		raw,
		[]byte(url.QueryEscape(secretA)),
		[]byte(url.PathEscape(secretA)),
		[]byte(jsonEscapeString(secretA)),
		[]byte(base64.StdEncoding.EncodeToString(raw)),
		[]byte(base64.RawStdEncoding.EncodeToString(raw)),
		[]byte(base64.URLEncoding.EncodeToString(raw)),
		[]byte(base64.RawURLEncoding.EncodeToString(raw)),
	}
	for _, form := range forms {
		if len(form) == 0 {
			t.Fatal("empty encoding form")
		}
		got, err := CleanBytes([]byte("before|"+string(form)+"|after"), set)
		if err != nil {
			t.Fatal(err)
		}
		want := "before|" + credA.Dummy + "|after"
		if string(got) != want {
			t.Fatalf("cleaning form %q = %q, want %q", form, got, want)
		}
	}

	response := "raw:" + secretA + ";q:" + url.QueryEscape(secretA) + ";b64:" + base64.StdEncoding.EncodeToString(raw) + ";dummy:" + credA.Dummy + ";other:" + credB.Secret
	got, err := CleanBytes([]byte(response), set)
	if err != nil {
		t.Fatal(err)
	}
	want := "raw:" + credA.Dummy + ";q:" + credA.Dummy + ";b64:" + credA.Dummy + ";dummy:" + credA.Dummy + ";other:" + credB.Secret
	if string(got) != want {
		t.Fatalf("combined cleaning = %q, want %q", got, want)
	}

	empty := snap.NewReplacedSet()
	unchanged, err := CleanBytes([]byte(response), empty)
	if err != nil || string(unchanged) != response {
		t.Fatalf("empty set changed response: %q, %v", unchanged, err)
	}
	unchanged, err = CleanBytes([]byte(response), nil)
	if err != nil || string(unchanged) != response {
		t.Fatalf("nil set changed response: %q, %v", unchanged, err)
	}

	// Cross-chunk streaming with every chunk size.
	pattern := "pre" + secretA + "mid" + base64.StdEncoding.EncodeToString(raw) + "post"
	expectedStream := "pre" + credA.Dummy + "mid" + credA.Dummy + "post"
	for _, chunk := range []int{1, 2, 3, 5, 17, len(pattern)} {
		var out bytes.Buffer
		cleaner, err := NewCleaner(&out, set)
		if err != nil {
			t.Fatal(err)
		}
		for pos := 0; pos < len(pattern); pos += chunk {
			end := pos + chunk
			if end > len(pattern) {
				end = len(pattern)
			}
			if _, err := cleaner.Write([]byte(pattern[pos:end])); err != nil {
				t.Fatalf("chunk %d: %v", chunk, err)
			}
		}
		if err := cleaner.Flush(); err != nil {
			t.Fatalf("chunk %d Flush: %v", chunk, err)
		}
		if out.String() != expectedStream {
			t.Fatalf("chunk %d cleaned = %q, want %q", chunk, out.String(), expectedStream)
		}
	}
	var streamOut bytes.Buffer
	if err := CleanStream(&streamOut, strings.NewReader(pattern), set); err != nil {
		t.Fatal(err)
	}
	if streamOut.String() != expectedStream {
		t.Fatalf("CleanStream = %q", streamOut.String())
	}

	// The longest pattern at the same position wins.
	short := testCredential(t, "short", "abcdef", nil, nil, []string{"body"}, false)
	long := testCredential(t, "long", "abcdefgh", nil, nil, []string{"body"}, false)
	overlapSnap := mustSnapshot(t, 1, short, long)
	cands := mustMatcher(t, overlapSnap, "x.example", SchemeHTTPS).Candidates("/")
	overlapSet := overlapSnap.NewReplacedSet()
	for _, c := range cands {
		if _, err := ReplaceBytes([]byte(c.Dummy()), []ReplacePair{c.HeaderPair()}, overlapSet); err != nil {
			t.Fatal(err)
		}
	}
	got, err = CleanBytes([]byte("xxabcdefghyy"), overlapSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "xx"+long.Dummy+"yy" {
		t.Fatalf("longest overlap = %q", got)
	}
	got, err = CleanBytes([]byte("abcdefghabcdef"), overlapSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != long.Dummy+short.Dummy {
		t.Fatalf("overlap sequence = %q", got)
	}

	// A response only containing placeholders is not changed.
	got, err = CleanBytes([]byte(credA.Dummy+short.Dummy), overlapSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != credA.Dummy+short.Dummy {
		t.Fatalf("placeholders re-replaced: %q", got)
	}

	// A credential secret containing the placeholder prefix is cleaned once.
	prefixCred := testCredential(t, "prefix", "bbv1_qwe-secret", nil, nil, []string{"body"}, false)
	prefixSnap := mustSnapshot(t, 1, prefixCred)
	prefixCand := candidateByName(t, mustMatcher(t, prefixSnap, "x.example", SchemeHTTPS).Candidates("/"), "prefix")
	prefixSet := testCleanSet(t, prefixSnap, prefixCand)
	got, err = CleanBytes([]byte("v="+prefixCred.Secret+" d="+prefixCred.Dummy), prefixSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "v="+prefixCred.Dummy+" d="+prefixCred.Dummy {
		t.Fatalf("prefix cleaning = %q", got)
	}
}

func TestResponseCleaningHugeSecret(t *testing.T) {
	secret := strings.Repeat("Ab3/", 37500)
	cred := testCredential(t, "huge", secret, nil, nil, []string{"body"}, false)
	snap := mustSnapshot(t, 1, cred)
	cand := candidateByName(t, mustMatcher(t, snap, "x.example", SchemeHTTPS).Candidates("/"), "huge")
	set := testCleanSet(t, snap, cand)
	encoded := base64.StdEncoding.EncodeToString([]byte(secret))

	forms := [][]byte{
		[]byte(secret),
		[]byte(url.QueryEscape(secret)),
		[]byte(url.PathEscape(secret)),
		[]byte(jsonEscapeString(secret)),
		[]byte(encoded),
		[]byte(base64.RawStdEncoding.EncodeToString([]byte(secret))),
		[]byte(base64.URLEncoding.EncodeToString([]byte(secret))),
		[]byte(base64.RawURLEncoding.EncodeToString([]byte(secret))),
	}
	maxForm := 0
	for _, form := range forms {
		if len(form) > maxForm {
			maxForm = len(form)
		}
	}
	cleaner, err := NewCleaner(io.Discard, set)
	if err != nil {
		t.Fatal(err)
	}
	if cleaner.BufferSize() < 2*maxForm || cleaner.BufferSize() < 2*len(secret) {
		t.Fatalf("BufferSize = %d, want at least %d", cleaner.BufferSize(), 2*maxForm)
	}

	if strings.Contains(encoded, secret) {
		t.Fatal("test setup: raw secret appears inside its base64 form")
	}
	var out bytes.Buffer
	if err := CleanStream(&out, strings.NewReader("HEAD"+secret+"TAIL"), set); err != nil {
		t.Fatal(err)
	}
	if out.String() != "HEAD"+cred.Dummy+"TAIL" {
		t.Fatalf("huge secret cleaning failed; output length %d", out.Len())
	}
	out.Reset()
	if err := CleanStream(&out, strings.NewReader("HEAD"+encoded+"TAIL"), set); err != nil {
		t.Fatal(err)
	}
	if out.String() != "HEAD"+cred.Dummy+"TAIL" {
		t.Fatalf("huge base64 cleaning failed; output length %d", out.Len())
	}

	partial := secret[:len(secret)-1] + "X"
	out.Reset()
	if err := CleanStream(&out, strings.NewReader(partial), set); err != nil {
		t.Fatal(err)
	}
	if out.String() != partial {
		t.Fatal("near-match huge secret was modified")
	}

	var chunked bytes.Buffer
	cleaner, err = NewCleaner(&chunked, set)
	if err != nil {
		t.Fatal(err)
	}
	for pos := 0; pos < len(secret); pos += 4096 {
		end := pos + 4096
		if end > len(secret) {
			end = len(secret)
		}
		if _, err := cleaner.Write([]byte(secret[pos:end])); err != nil {
			t.Fatal(err)
		}
	}
	if err := cleaner.Flush(); err != nil {
		t.Fatal(err)
	}
	if chunked.String() != cred.Dummy {
		t.Fatalf("chunked huge secret = %q", chunked.String())
	}
}

func TestResponseCleaningBasicPayload(t *testing.T) {
	cred := testCredential(t, "basic", "pw", nil, nil, []string{"authorization:basic"}, false)
	snap := mustSnapshot(t, 1, cred)
	matcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	set := matcher.NewReplacedSet()
	payload := base64.StdEncoding.EncodeToString([]byte("u:" + cred.Dummy))
	out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+payload, "/", set)
	if err != nil || !changed {
		t.Fatalf("basic replacement: %q, %v, %v", out, changed, err)
	}
	sent := base64.StdEncoding.EncodeToString([]byte("u:pw"))
	if sent == payload {
		t.Fatal("test setup: payload unchanged")
	}
	got, err := CleanBytes([]byte("header=Basic "+sent+" end"), set)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "header=Basic "+cred.Dummy+" end" {
		t.Fatalf("basic payload cleaning = %q", got)
	}
	if !strings.Contains(out, sent) {
		t.Fatalf("output %q does not contain sent payload %q", out, sent)
	}
}

func TestMatcherNewStreamReplacerRestrictsCandidates(t *testing.T) {
	base := testCredential(t, "base", "base-secret", []string{"example.com"}, nil, nil, false)
	other := testCredential(t, "other", "other-secret", []string{"other.example"}, nil, nil, false)
	snap := mustSnapshot(t, 1, base, other)
	baseMatcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	otherMatcher := mustMatcher(t, snap, "other.example", SchemeHTTPS)
	baseCand := candidateByName(t, baseMatcher.Candidates("/"), "base")
	otherCand := candidateByName(t, otherMatcher.Candidates("/"), "other")
	freshSnap := mustSnapshot(t, 2, base)

	var out bytes.Buffer
	set := baseMatcher.NewReplacedSet()
	if _, err := baseMatcher.NewStreamReplacer(&out, []ReplacePair{otherCand.HeaderPair()}, set); err == nil {
		t.Fatal("matcher accepted a token of another host")
	}
	if _, err := baseMatcher.NewStreamReplacer(&out, []ReplacePair{baseCand.HeaderPair()}, freshSnap.NewReplacedSet()); err == nil {
		t.Fatal("matcher accepted a replaced set of another snapshot")
	}
	set = baseMatcher.NewReplacedSet()
	r, err := baseMatcher.NewStreamReplacer(&out, []ReplacePair{baseCand.HeaderPair()}, set)
	if err != nil {
		t.Fatalf("valid matcher replacer: %v", err)
	}
	if _, err := r.Write([]byte(base.Dummy)); err != nil {
		t.Fatal(err)
	}
	if err := r.Flush(); err != nil {
		t.Fatal(err)
	}
	if out.String() != "base-secret" || !reflect.DeepEqual(set.Names(), []string{"base"}) {
		t.Fatalf("output = %q, names = %v", out.String(), set.Names())
	}
	set = baseMatcher.NewReplacedSet()
	outBytes, err := baseMatcher.ReplaceBytes([]byte("x "+base.Dummy), []ReplacePair{baseCand.HeaderPair()}, set)
	if err != nil || string(outBytes) != "x base-secret" {
		t.Fatalf("matcher ReplaceBytes = %q, %v", outBytes, err)
	}
}

func TestSnapshotCopyOfScheme(t *testing.T) {
	cred := testCredential(t, "a", "secret", nil, nil, nil, false)
	snap := mustSnapshot(t, 9, cred)
	if snap.Version() != 9 {
		t.Fatalf("Version = %d", snap.Version())
	}
	if _, ok := snap.Lookup("missing"); ok {
		t.Fatal("Lookup returned missing credential")
	}
	if got := candidateNames(mustMatcher(t, snap, "example.com", SchemeHTTPS).Candidates("/")); !reflect.DeepEqual(got, []string{"a"}) {
		t.Fatalf("candidates = %v", got)
	}
}
