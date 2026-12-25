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
		Name:          name,
		Secret:        secret,
		Dummy:         dummy,
		Hosts:         hosts,
		PathPrefixes:  paths,
		Placements:    placements,
		ApplyToHTTP:   applyHTTP,
		CleanResponse: true,
		UpdatedAt:     time.Unix(1700000000, 0).UTC(),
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
		names = append(names, c.cc.info.Name)
	}
	sort.Strings(names)
	return names
}

func candidateByName(t *testing.T, candidates []Candidate, name string) Candidate {
	t.Helper()
	for _, c := range candidates {
		if c.cc.info.Name == name {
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
		testCredential(t, "nlbearer", "line1\nline2", nil, nil, []string{"authorization:bearer"}, false),
		testCredential(t, "crbearer", "line1\rline2", nil, nil, []string{"authorization:bearer"}, false),
		testCredential(t, "nulbearer", "line1\x00line2", nil, nil, []string{"authorization:bearer"}, false),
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
	if entries := snap.cache.Len(); entries != matcherCacheCapacity {
		t.Fatalf("cache grew to entries=%d, cap=%d", entries, matcherCacheCapacity)
	}
	if refreshed := mustMatcher(t, snap, "h1099.cache.example.com", SchemeHTTPS); refreshed == nil {
		t.Fatal("cached matcher missing")
	}
	fresh := mustSnapshot(t, 4, base)
	if freshEntries := fresh.cache.Len(); freshEntries != 0 {
		t.Fatalf("new snapshot inherited %d cache entries", freshEntries)
	}
}

func TestMatcherPathAndPlacements(t *testing.T) {
	all := testCredential(t, "all", "s-all", nil, nil, nil, false)
	api := testCredential(t, "api", "s-api", nil, []string{"/api"}, []string{"header:Authorization", "query:Token", "authorization:basic", "authorization:bearer", "path", "body"}, false)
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
	if !apiCand.AllowsHeader("authorization") || !apiCand.AllowsHeader("AUTHORIZATION") || apiCand.AllowsHeader("X-Test") {
		t.Fatal("api AllowsHeader is wrong")
	}
	if !apiCand.AllowsQuery("Token") || apiCand.AllowsQuery("token") || apiCand.AllowsQuery("other") {
		t.Fatal("api AllowsQuery is wrong")
	}
	if !apiCand.AllowsBasicAuth() || !apiCand.AllowsBearerAuth() || !apiCand.AllowsPathPlacement() || !apiCand.AllowsBody() {
		t.Fatal("api placements should all be allowed")
	}
	v1Cand := candidateByName(t, mustMatcher(t, snap, "service.example", SchemeHTTPS).Candidates("/v1"), "v1")
	if !v1Cand.AllowsHeader("any") || v1Cand.AllowsBasicAuth() || v1Cand.AllowsBearerAuth() || v1Cand.AllowsQuery("x") || v1Cand.AllowsPathPlacement() || v1Cand.AllowsBody() {
		t.Fatal("v1 header:* placements are wrong")
	}
	allCand := candidateByName(t, cands, "all")
	if !allCand.AllowsHeader("x") || !allCand.AllowsQuery("x") || !allCand.AllowsBasicAuth() || !allCand.AllowsBearerAuth() || !allCand.AllowsPathPlacement() || !allCand.AllowsBody() {
		t.Fatal("empty placements must allow every location")
	}
	qCand := candidateByName(t, cands, "queryall")
	if !qCand.AllowsQuery("anything") || qCand.AllowsHeader("x") || qCand.AllowsBasicAuth() || qCand.AllowsBearerAuth() || qCand.AllowsPathPlacement() || qCand.AllowsBody() {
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
			end := min(pos+chunk, len(input))
			if _, err := r.Write([]byte(input[pos:end])); err != nil {
				t.Fatalf("chunk %d: Write: %v", chunk, err)
			}
		}
		if err := r.Flush(); err != nil {
			t.Fatalf("chunk %d: Flush: %v", chunk, err)
		}
		if out.String() != expected {
			t.Fatalf("chunk %d: output = %q, want %q", chunk, out.String(), expected)
		}
		if names := set.Names(); !reflect.DeepEqual(names, []string{"a", "b"}) || set.Empty() {
			t.Fatalf("chunk %d: names = %v", chunk, names)
		}
	}

	set := catcher.NewReplacedSet()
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

	if p := cand.HeaderPair(); p.Dummy != cred.Dummy || string(p.Value) != secret {
		t.Fatalf("HeaderPair = %+v", p)
	}
	if p := cand.QueryPair(); p.Dummy != cred.Dummy || string(p.Value) != url.QueryEscape(secret) {
		t.Fatalf("QueryPair = %+v", p)
	}
	if p := cand.PathPair(); p.Dummy != cred.Dummy || string(p.Value) != url.PathEscape(secret) {
		t.Fatalf("PathPair = %+v", p)
	}

	for _, ct := range []string{"application/json", "application/json; charset=utf-8", "application/ld+json"} {
		pair, ok := cand.BodyPair(ct)
		if !ok || pair.Dummy != cred.Dummy {
			t.Fatalf("BodyPair(%q) = %+v, %v", ct, pair, ok)
		}
		var decoded string
		if err := json.Unmarshal([]byte(`"`+string(pair.Value)+`"`), &decoded); err != nil || decoded != secret {
			t.Fatalf("BodyPair(%q) = %q decoded %q, %v", ct, pair.Value, decoded, err)
		}
	}
	if form, ok := cand.BodyPair("application/x-www-form-urlencoded"); !ok || string(form.Value) != url.QueryEscape(secret) {
		t.Fatalf("form BodyPair = %+v, %v", form, ok)
	}
	for _, ct := range []string{"text/plain", "text/html; charset=utf-8", "application/xml", "application/atom+xml", "application/graphql"} {
		if pair, ok := cand.BodyPair(ct); !ok || string(pair.Value) != secret {
			t.Fatalf("raw BodyPair(%q) = %+v, %v", ct, pair, ok)
		}
	}
	for _, ct := range []string{"", "application/octet-stream", "image/png", "application/jsonx", "not a media type"} {
		if _, ok := cand.BodyPair(ct); ok {
			t.Fatalf("BodyPair(%q) supported an unsupported type", ct)
		}
	}

	weird := "line1\n\"q\"\\\t\x01end"
	weirdCred := testCredential(t, "weird", weird, nil, nil, []string{"body"}, false)
	weirdSnap := mustSnapshot(t, 1, weirdCred)
	weirdCand := candidateByName(t, mustMatcher(t, weirdSnap, "x.example", SchemeHTTPS).Candidates("/"), "weird")
	jsonPair, ok := weirdCand.BodyPair("application/json")
	if !ok {
		t.Fatal("weird JSON body unsupported")
	}
	var decoded string
	if err := json.Unmarshal([]byte(`"`+string(jsonPair.Value)+`"`), &decoded); err != nil || decoded != weird {
		t.Fatalf("weird JSON decoded %q (err=%v), want %q", decoded, err, weird)
	}
	if rawPair, ok := weirdCand.BodyPair("text/plain"); !ok || string(rawPair.Value) != weird {
		t.Fatalf("weird raw body = %+v, %v", rawPair, ok)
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

	set = matcher.NewReplacedSet()
	onlyHeader := base64.StdEncoding.EncodeToString([]byte(headerOnly.Dummy + ":" + bodyOnly.Dummy))
	if out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+onlyHeader, "/api", set); err != nil || changed || out != "Basic "+onlyHeader {
		t.Fatalf("non-basic placements changed header: %q, %v, %v", out, changed, err)
	}
	if !set.Empty() {
		t.Fatal("set recorded unmodified credential")
	}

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
		if _, err := ReplaceBytes([]byte(c.cc.info.Dummy), []ReplacePair{c.HeaderPair()}, set); err != nil {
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

	pattern := "pre" + secretA + "mid" + base64.StdEncoding.EncodeToString(raw) + "post"
	expectedStream := "pre" + credA.Dummy + "mid" + credA.Dummy + "post"
	for _, chunk := range []int{1, 2, 3, 5, 17, len(pattern)} {
		var out bytes.Buffer
		cleaner, err := NewCleanerWithPotential(&out, set, nil)
		if err != nil {
			t.Fatal(err)
		}
		for pos := 0; pos < len(pattern); pos += chunk {
			end := min(pos+chunk, len(pattern))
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

	short := testCredential(t, "short", "abcdef", nil, nil, []string{"body"}, false)
	long := testCredential(t, "long", "abcdefgh", nil, nil, []string{"body"}, false)
	overlapSnap := mustSnapshot(t, 1, short, long)
	cands := mustMatcher(t, overlapSnap, "x.example", SchemeHTTPS).Candidates("/")
	overlapSet := testCleanSet(t, overlapSnap, cands...)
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

	got, err = CleanBytes([]byte(credA.Dummy+short.Dummy), overlapSet)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != credA.Dummy+short.Dummy {
		t.Fatalf("placeholders re-replaced: %q", got)
	}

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
	cleaner, err := NewCleanerWithPotential(io.Discard, set, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cleaner.BufferSize() < 2*maxForm || cleaner.BufferSize() < 2*len(secret) {
		t.Fatalf("BufferSize = %d, want at least %d", cleaner.BufferSize(), 2*maxForm)
	}
	if strings.Contains(encoded, secret) {
		t.Fatal("test setup: raw secret appears inside its base64 form")
	}
	if out, err := CleanBytes([]byte("HEAD"+secret+"TAIL"), set); err != nil || string(out) != "HEAD"+cred.Dummy+"TAIL" {
		t.Fatalf("huge secret cleaning failed: len=%d err=%v", len(out), err)
	}
	if out, err := CleanBytes([]byte("HEAD"+encoded+"TAIL"), set); err != nil || string(out) != "HEAD"+cred.Dummy+"TAIL" {
		t.Fatalf("huge base64 cleaning failed: len=%d err=%v", len(out), err)
	}
	partial := secret[:len(secret)-1] + "X"
	if out, err := CleanBytes([]byte(partial), set); err != nil || string(out) != partial {
		t.Fatalf("near-match huge secret modified: err=%v", err)
	}

	var chunked bytes.Buffer
	cleaner, err = NewCleanerWithPotential(&chunked, set, nil)
	if err != nil {
		t.Fatal(err)
	}
	for pos := 0; pos < len(secret); pos += 4096 {
		end := min(pos+4096, len(secret))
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

func TestCleanResponseFalseBehavior(t *testing.T) {
	noClean := testCredential(t, "noclean", "secret-noclean", []string{"example.com"}, nil, nil, false)
	noClean.CleanResponse = false
	yesClean := testCredential(t, "yesclean", "secret-yesclean", []string{"clean.example.com"}, nil, nil, false)
	yesClean.CleanResponse = true
	snap := mustSnapshot(t, 1, noClean, yesClean)

	// NewSnapshot must not build cleanForms for CleanResponse=false.
	if cc := snap.byName["noclean"]; cc == nil || cc.info.CleanResponse || len(cc.cleanForms) != 0 {
		t.Fatalf("noclean compiled credential unexpectedly has cleanForms: %+v", cc)
	}
	if cc := snap.byName["yesclean"]; cc == nil || !cc.info.CleanResponse || len(cc.cleanForms) == 0 {
		t.Fatalf("yesclean compiled credential missing cleanForms: %+v", cc)
	}

	mNo := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	if mNo.HasCleanCandidates() {
		t.Fatal("HasCleanCandidates true when only CleanResponse=false candidates match")
	}
	mMixed := mustMatcher(t, snap, "clean.example.com", SchemeHTTPS)
	if !mMixed.HasCleanCandidates() {
		t.Fatal("HasCleanCandidates false when a CleanResponse=true candidate matches")
	}

	// ReplaceBytes with CleanResponse=false still records credential name for audit, but HasCleanable=false and CleanBytes is a no-op.
	candNo := candidateByName(t, mNo.Candidates("/"), "noclean")
	replaced := mNo.NewReplacedSet()
	out, err := mNo.ReplaceBytes([]byte("tok="+noClean.Dummy), []ReplacePair{candNo.HeaderPair()}, replaced)
	if err != nil || string(out) != "tok="+noClean.Secret {
		t.Fatalf("ReplaceBytes = %q, %v", out, err)
	}
	if replaced.Empty() || !reflect.DeepEqual(replaced.Names(), []string{"noclean"}) {
		t.Fatalf("replaced audit names = %v empty=%v", replaced.Names(), replaced.Empty())
	}
	if replaced.HasCleanable() || replaced.MaxCleanLen() != 0 {
		t.Fatalf("HasCleanable=%v MaxCleanLen=%d for CleanResponse=false", replaced.HasCleanable(), replaced.MaxCleanLen())
	}
	cleaned, err := CleanBytes([]byte("echo "+noClean.Secret), replaced)
	if err != nil || string(cleaned) != "echo "+noClean.Secret {
		t.Fatalf("CleanBytes modified response for CleanResponse=false: %q, %v", cleaned, err)
	}

	// RecordPotentialPairs ignores CleanResponse=false and records CleanResponse=true.
	potNo := mNo.NewReplacedSet()
	if err := potNo.RecordPotentialPairs([]ReplacePair{candNo.HeaderPair()}); err != nil {
		t.Fatalf("RecordPotentialPairs(noclean): %v", err)
	}
	if !potNo.Empty() || potNo.HasCleanable() || potNo.MaxCleanLen() != 0 {
		t.Fatalf("potential recorded CleanResponse=false: names=%v cleanable=%v", potNo.Names(), potNo.HasCleanable())
	}

	candYes := candidateByName(t, mMixed.Candidates("/"), "yesclean")
	potMixed := mMixed.NewReplacedSet()
	if err := potMixed.RecordPotentialPairs([]ReplacePair{candNo.HeaderPair(), candYes.HeaderPair()}); err != nil {
		t.Fatalf("RecordPotentialPairs(mixed): %v", err)
	}
	if !potMixed.HasCleanable() || !reflect.DeepEqual(potMixed.Names(), []string{"yesclean"}) || potMixed.MaxCleanLen() == 0 {
		t.Fatalf("potential mixed = names:%v cleanable:%v maxLen:%d", potMixed.Names(), potMixed.HasCleanable(), potMixed.MaxCleanLen())
	}

	// Cleaner errors and cross-snapshot absorb errors.
	if _, err := NewCleanerWithPotential(nil, replaced, nil); err == nil {
		t.Fatal("NewCleanerWithPotential accepted nil writer")
	}
	otherSnap := mustSnapshot(t, 2, yesClean)
	if err := replaced.absorb(otherSnap.NewReplacedSet()); err == nil {
		t.Fatal("absorb accepted ReplacedSet from another snapshot")
	}
}

func TestReplaceBasicAuthorizationEdgeCasesAndCleanResponseFalse(t *testing.T) {
	noClean1 := testCredential(t, "nc1", "nc-secret-1", nil, nil, []string{"authorization:basic"}, false)
	noClean1.CleanResponse = false
	noClean2 := testCredential(t, "nc2", "nc-secret-2", nil, nil, []string{"authorization:basic"}, false)
	noClean2.CleanResponse = false
	clean1 := testCredential(t, "cl1", "cl-secret-1", nil, nil, []string{"authorization:basic"}, false)
	clean1.CleanResponse = true
	snap := mustSnapshot(t, 1, noClean1, noClean2, clean1)
	matcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)

	// Unpadded base64 and ':' in password.
	rawUnpadded := base64.RawStdEncoding.EncodeToString([]byte("alice:" + clean1.Dummy + ":part2:part3"))
	set := matcher.NewReplacedSet()
	out, changed, err := matcher.ReplaceBasicAuthorization("Basic "+rawUnpadded, "/", set)
	if err != nil || !changed {
		t.Fatalf("unpadded basic with colon in password: %q %v %v", out, changed, err)
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(out, "Basic "))
	if err != nil || string(dec) != "alice:cl-secret-1:part2:part3" {
		t.Fatalf("decoded = %q, err=%v", dec, err)
	}
	if !set.HasCleanable() {
		t.Fatal("clean1 basic should be cleanable")
	}

	// Single CleanResponse=false credential.
	set = matcher.NewReplacedSet()
	ncPayload := base64.StdEncoding.EncodeToString([]byte("bob:" + noClean1.Dummy))
	out, changed, err = matcher.ReplaceBasicAuthorization("Basic "+ncPayload, "/", set)
	if err != nil || !changed {
		t.Fatalf("single CleanResponse=false basic: %q %v %v", out, changed, err)
	}
	sentNC := strings.TrimPrefix(out, "Basic ")
	if !reflect.DeepEqual(set.Names(), []string{"nc1"}) || set.HasCleanable() {
		t.Fatalf("single CleanResponse=false set: names=%v cleanable=%v", set.Names(), set.HasCleanable())
	}
	if cleaned, err := CleanBytes([]byte(sentNC+" "+noClean1.Secret), set); err != nil || string(cleaned) != sentNC+" "+noClean1.Secret {
		t.Fatalf("CleanResponse=false basic was unexpectedly cleaned: %q, %v", cleaned, err)
	}

	// Two CleanResponse=false credentials.
	set = matcher.NewReplacedSet()
	twoNC := base64.StdEncoding.EncodeToString([]byte(noClean1.Dummy + ":" + noClean2.Dummy))
	out, changed, err = matcher.ReplaceBasicAuthorization("Basic "+twoNC, "/", set)
	if err != nil || !changed || set.HasCleanable() {
		t.Fatalf("two CleanResponse=false basic: out=%q changed=%v cleanable=%v err=%v", out, changed, set.HasCleanable(), err)
	}

	// Mixed CleanResponse=true + CleanResponse=false credentials.
	set = matcher.NewReplacedSet()
	mixedPayload := base64.StdEncoding.EncodeToString([]byte(clean1.Dummy + ":" + noClean1.Dummy))
	out, changed, err = matcher.ReplaceBasicAuthorization("Basic "+mixedPayload, "/", set)
	if err != nil || !changed || !set.HasCleanable() {
		t.Fatalf("mixed basic: out=%q changed=%v cleanable=%v err=%v", out, changed, set.HasCleanable(), err)
	}
	sentMixed := strings.TrimPrefix(out, "Basic ")
	cleaned, err := CleanBytes([]byte("full="+sentMixed+" c1="+clean1.Secret+" nc1="+noClean1.Secret), set)
	if err != nil {
		t.Fatal(err)
	}
	want := "full=" + mixedPayload + " c1=" + clean1.Dummy + " nc1=" + noClean1.Secret
	if string(cleaned) != want {
		t.Fatalf("mixed basic clean = %q, want %q", cleaned, want)
	}
}

func TestCleanerSyncMidStreamPatternGrowthAcrossChunks(t *testing.T) {
	shortCred := testCredential(t, "short", "short-sec", []string{"example.com"}, nil, nil, false)
	shortCred.CleanResponse = true
	longSecret := "long-second-secret-split-across-streaming-chunks-9876543210"
	longCred := testCredential(t, "long", longSecret, []string{"example.com"}, nil, nil, false)
	longCred.CleanResponse = true
	snap := mustSnapshot(t, 1, shortCred, longCred)
	matcher := mustMatcher(t, snap, "example.com", SchemeHTTPS)
	shortCand := candidateByName(t, matcher.Candidates("/"), "short")
	longCand := candidateByName(t, matcher.Candidates("/"), "long")

	t.Run("with potential lookahead across split", func(t *testing.T) {
		replaced := matcher.NewReplacedSet()
		if _, err := matcher.ReplaceBytes([]byte(shortCred.Dummy), []ReplacePair{shortCand.HeaderPair()}, replaced); err != nil {
			t.Fatal(err)
		}
		potential := matcher.NewReplacedSet()
		if err := potential.RecordPotentialPairs([]ReplacePair{longCand.HeaderPair()}); err != nil {
			t.Fatal(err)
		}

		var out bytes.Buffer
		cleaner, err := NewCleanerWithPotential(&out, replaced, potential)
		if err != nil {
			t.Fatal(err)
		}
		// Write prefix + first half of longSecret before longCred is recorded in replaced.
		if _, err := cleaner.Write([]byte("head|" + longSecret[:20])); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.String(), longSecret[:10]) {
			t.Fatalf("cleaner flushed uncleaned partial secret before sync: %q", out.String())
		}
		// Record longCred mid-stream (as streaming request body replacement would).
		if _, err := matcher.ReplaceBytes([]byte(longCred.Dummy), []ReplacePair{longCand.HeaderPair()}, replaced); err != nil {
			t.Fatal(err)
		}
		if _, err := cleaner.Write([]byte(longSecret[20:] + "|mid|" + shortCred.Secret + "|tail")); err != nil {
			t.Fatal(err)
		}
		if err := cleaner.Flush(); err != nil {
			t.Fatal(err)
		}
		want := "head|" + longCred.Dummy + "|mid|" + shortCred.Dummy + "|tail"
		if out.String() != want {
			t.Fatalf("cleaned output = %q, want %q", out.String(), want)
		}
	})

	t.Run("holdMaxLen grows without prior potential set", func(t *testing.T) {
		replaced := matcher.NewReplacedSet()
		if _, err := matcher.ReplaceBytes([]byte(shortCred.Dummy), []ReplacePair{shortCand.HeaderPair()}, replaced); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		cleaner, err := NewCleanerWithPotential(&out, replaced, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := cleaner.Write([]byte("before-" + shortCred.Secret + "-")); err != nil {
			t.Fatal(err)
		}
		// Add much longer pattern mid-stream, then split it across two subsequent writes.
		if _, err := matcher.ReplaceBytes([]byte(longCred.Dummy), []ReplacePair{longCand.HeaderPair()}, replaced); err != nil {
			t.Fatal(err)
		}
		if _, err := cleaner.Write([]byte(longSecret[:25])); err != nil {
			t.Fatal(err)
		}
		if _, err := cleaner.Write([]byte(longSecret[25:] + "-after")); err != nil {
			t.Fatal(err)
		}
		if err := cleaner.Flush(); err != nil {
			t.Fatal(err)
		}
		want := "before-" + shortCred.Dummy + "-" + longCred.Dummy + "-after"
		if out.String() != want {
			t.Fatalf("cleaned output after holdMaxLen growth = %q, want %q", out.String(), want)
		}
	})
}
