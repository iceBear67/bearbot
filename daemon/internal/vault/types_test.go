package vault

import (
	"reflect"
	"strings"
	"testing"
)

func TestNewDummyAndValidation(t *testing.T) {
	seen := make(map[string]struct{})
	for i := 0; i < 128; i++ {
		dummy, err := NewDummy()
		if err != nil {
			t.Fatalf("NewDummy: %v", err)
		}
		if len(dummy) != DummyLength || !strings.HasPrefix(dummy, "bbv1_") {
			t.Fatalf("dummy %q has wrong length or prefix", dummy)
		}
		for i := len(DummyPrefix); i < len(dummy); i++ {
			c := dummy[i]
			if !((c >= 'a' && c <= 'z') || (c >= '2' && c <= '7')) {
				t.Fatalf("dummy %q has invalid character %q", dummy, c)
			}
		}
		if !ValidDummy(dummy) {
			t.Fatalf("ValidDummy rejected %q", dummy)
		}
		if _, dup := seen[dummy]; dup {
			t.Fatalf("NewDummy generated duplicate %q", dummy)
		}
		seen[dummy] = struct{}{}
	}
	bad := []string{
		"",
		"bbv1_",
		"bbv1_" + strings.Repeat("a", 31),
		"bbv1_" + strings.Repeat("a", 33),
		"bbv2_" + strings.Repeat("a", 32),
		"bbv1_" + strings.Repeat("A", 32),
		"bbv1_" + strings.Repeat("a", 31) + "1",
		"bbv1_" + strings.Repeat("a", 31) + "_",
	}
	for _, s := range bad {
		if ValidDummy(s) {
			t.Fatalf("ValidDummy accepted invalid %q", s)
		}
	}
}

func TestNormalizeHostsAndHost(t *testing.T) {
	got, err := NormalizeHosts([]string{"Example.COM.", "api.example.com", "EXAMPLE.com", "a.b.example.com"})
	if err != nil {
		t.Fatalf("NormalizeHosts: %v", err)
	}
	want := []string{"a.b.example.com", "api.example.com", "example.com"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("NormalizeHosts = %v, want %v", got, want)
	}
	empty, err := NormalizeHosts(nil)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("NormalizeHosts(nil) = %#v, %v", empty, err)
	}
	for _, bad := range []string{"", " ", ".example.com", "example..com", "-bad.example.com", "bad-.example.com", "bad_host.example.com", "exa mple.com", "example.com:443", "例え.jp", strings.Repeat("a", 64) + ".com"} {
		if _, err := NormalizeHosts([]string{bad}); err == nil {
			t.Fatalf("NormalizeHosts accepted %q", bad)
		}
	}

	host, err := NormalizeHost("API.Example.COM.:443")
	if err != nil {
		t.Fatalf("NormalizeHost: %v", err)
	}
	if host != "api.example.com" {
		t.Fatalf("NormalizeHost = %q", host)
	}
	host, err = NormalizeHost("Example.com.")
	if err != nil || host != "example.com" {
		t.Fatalf("NormalizeHost trailing dot = %q, %v", host, err)
	}
	for _, bad := range []string{"", "example.com:", "example.com:abc", "example.com:70000", "example.com:+80", "example.com:-0", "example.com:0", "example.com:+0", "[::1]:443", "::1", "bad host"} {
		if _, err := NormalizeHost(bad); err == nil {
			t.Fatalf("NormalizeHost accepted %q", bad)
		}
	}
}

func TestPathPrefixesAndMatching(t *testing.T) {
	got, err := NormalizePathPrefixes([]string{"/api/", "/", "/v1//items", "/api"})
	if err != nil {
		t.Fatalf("NormalizePathPrefixes: %v", err)
	}
	want := []string{"/", "/api", "/v1/items"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("NormalizePathPrefixes = %v, want %v", got, want)
	}
	for _, bad := range []string{"", "api", "/api/../x", "/a/./b", "/api?x=1", "/api#frag", "/a\\b", "/a\x00b", "/a\nb"} {
		if _, err := NormalizePathPrefixes([]string{bad}); err == nil {
			t.Fatalf("NormalizePathPrefixes accepted %q", bad)
		}
	}
	prefixes := []string{"/api"}
	if !pathAllowed(nil, "/whatever") || !pathAllowed(prefixes, "/api") || !pathAllowed(prefixes, "/api/") || !pathAllowed(prefixes, "/api/v1") {
		t.Fatal("expected path prefix to match")
	}
	if pathAllowed(prefixes, "/apiv2") || pathAllowed(prefixes, "/") || pathAllowed(prefixes, "/other/api") {
		t.Fatal("path prefix matched outside label separator")
	}
	if !pathAllowed([]string{"/"}, "/anything/here") {
		t.Fatal("root prefix must match all paths")
	}
}

func TestPlacementsNormalizationAndFlags(t *testing.T) {
	got, err := NormalizePlacements([]string{
		"header:Authorization", "header:*", "header:Authorization", "authorization:basic", "authorization:bearer",
		"query:Token", "query:*", "path", "body", "query:token",
	})
	if err != nil {
		t.Fatalf("NormalizePlacements: %v", err)
	}
	want := []string{"authorization:basic", "authorization:bearer", "body", "header:*", "header:authorization", "path", "query:*", "query:Token", "query:token"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("NormalizePlacements = %v, want %v", got, want)
	}
	for _, bad := range []string{"", "header", "header:", "header:bad name", "query:", "query:a\nb", "cookie", "authorization:digest", "path:x", "body "} {
		if _, err := NormalizePlacements([]string{bad}); err == nil {
			t.Fatalf("NormalizePlacements accepted %q", bad)
		}
	}

	none, err := NormalizePlacements(nil)
	if err != nil || len(none) != 0 {
		t.Fatalf("empty placements = %v, %v", none, err)
	}
	flags, err := compilePlacements(none)
	if err != nil {
		t.Fatal(err)
	}
	if !flags.allowsHeaderName("X-Anything") || !flags.allowsQueryName("anything") || !flags.allowsBasic() || !flags.allowsBearer() || !flags.allowsPath() || !flags.allowsBody() {
		t.Fatal("empty placements must allow every supported location")
	}

	headerWildcard, err := compilePlacements([]string{"header:*"})
	if err != nil {
		t.Fatal(err)
	}
	if !headerWildcard.allowsHeaderName("Authorization") || headerWildcard.allowsBasic() || headerWildcard.allowsBearer() || headerWildcard.allowsQueryName("x") || headerWildcard.allowsPath() || headerWildcard.allowsBody() {
		t.Fatal("header:* flags are wrong")
	}
	if !headerWildcard.allowsHeader() {
		t.Fatal("header:* must allow header placement")
	}

	bearerOnly, err := compilePlacements([]string{"authorization:bearer"})
	if err != nil {
		t.Fatal(err)
	}
	if !bearerOnly.allowsBearer() || bearerOnly.allowsHeader() || bearerOnly.allowsHeaderName("authorization") || bearerOnly.allowsBasic() || bearerOnly.allowsQueryName("x") || bearerOnly.allowsPath() || bearerOnly.allowsBody() {
		t.Fatal("authorization:bearer flags are wrong")
	}

	namedList, err := NormalizePlacements([]string{"header:Authorization", "query:Token"})
	if err != nil {
		t.Fatal(err)
	}
	named, err := compilePlacements(namedList)
	if err != nil {
		t.Fatal(err)
	}
	if !named.allowsHeaderName("authorization") || !named.allowsHeaderName("AUTHORIZATION") || named.allowsHeaderName("X-Test") {
		t.Fatal("header name matching is wrong")
	}
	if !named.allowsQueryName("Token") || named.allowsQueryName("token") {
		t.Fatal("query name matching must be case sensitive")
	}
	if named.allowsBasic() || named.allowsBearer() || named.allowsPath() || named.allowsBody() {
		t.Fatal("unexpected placement allowed")
	}
}

func TestSecretHeaderValidation(t *testing.T) {
	for _, placements := range [][]string{nil, {"header:X-Test"}, {"header:*"}, {"authorization:bearer"}, {"body", "header:Authorization"}} {
		flags, err := compilePlacements(placements)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{"line1\nline2", "line1\rline2", "nul\x00byte", "comb\r\n\x00"} {
			if err := validateSecretForPlacements(secret, flags); err == nil {
				t.Fatalf("secret %q allowed with placements %v", secret, placements)
			}
		}
		if err := validateSecretForPlacements("safe-secret", flags); err != nil {
			t.Fatalf("safe secret rejected with placements %v: %v", placements, err)
		}
	}
	for _, placements := range [][]string{{"body"}, {"query:q"}, {"path"}, {"authorization:basic"}} {
		flags, err := compilePlacements(placements)
		if err != nil {
			t.Fatal(err)
		}
		if err := validateSecretForPlacements("line1\nline2\x00", flags); err != nil {
			t.Fatalf("secret rejected with non-header placements %v: %v", placements, err)
		}
	}
}
