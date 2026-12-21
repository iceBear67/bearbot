package proto

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/vault"
	"github.com/hashicorp/golang-lru/v2/simplelru"
)

const (
	defaultUpstreamIdleTimeout = 90 * time.Second
	defaultExpectContinue      = time.Second
)

type upstreamKey struct {
	addr    netip.Addr
	port    uint16
	sni     string
	host    string
	forceH1 bool
}

type upstreamPools struct {
	server *Server
	mu     sync.Mutex
	cache  *simplelru.LRU[upstreamKey, *http.Transport]
}

func newUpstreamPools(server *Server, max int) *upstreamPools {
	if max <= 0 {
		max = defaultPoolCapacity
	}
	cache, err := simplelru.NewLRU(max, func(_ upstreamKey, tr *http.Transport) {
		tr.CloseIdleConnections()
	})
	if err != nil {
		panic(err)
	}
	return &upstreamPools{server: server, cache: cache}
}

func (p *upstreamPools) get(key upstreamKey, forceH1 bool) *http.Transport {
	key.addr = key.addr.Unmap()
	key.forceH1 = forceH1
	p.mu.Lock()
	if tr, ok := p.cache.Get(key); ok {
		p.mu.Unlock()
		return tr
	}
	p.mu.Unlock()

	tr := p.newTransport(key)
	p.mu.Lock()
	if existing, ok := p.cache.Get(key); ok {
		p.mu.Unlock()
		tr.CloseIdleConnections()
		return existing
	}
	p.cache.Add(key, tr)
	p.mu.Unlock()
	return tr
}

func (p *upstreamPools) newTransport(key upstreamKey) *http.Transport {
	addrPort := netip.AddrPortFrom(key.addr, key.port)
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return p.server.dialTarget(ctx, addrPort)
		},
		DisableCompression:    true,
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       defaultUpstreamIdleTimeout,
		TLSHandshakeTimeout:   p.server.dialTimeout,
		ResponseHeaderTimeout: p.server.responseHeaderTimeout,
		ExpectContinueTimeout: defaultExpectContinue,
	}
	if key.sni != "" {
		tlsConf := &tls.Config{
			ServerName: key.sni,
			RootCAs:    p.server.rootCAs,
			MinVersion: tls.VersionTLS12,
		}
		tr.TLSClientConfig = tlsConf
		if key.forceH1 {
			tlsConf.NextProtos = []string{"http/1.1"}
			tr.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
		} else {
			tr.ForceAttemptHTTP2 = true
		}
	}
	return tr
}

func (p *upstreamPools) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cache.Purge()
}

func hostMatchesSuffix(host, suffix string) bool {
	return suffix == "" || host == suffix || strings.HasSuffix(host, "."+suffix)
}

func (p *upstreamPools) closeHosts(hosts []string) {
	if len(hosts) == 0 {
		p.closeAll()
		return
	}
	normalized := make([]string, 0, len(hosts))
	for _, h := range hosts {
		if h == "" {
			normalized = append(normalized, "")
		} else if n, err := vault.NormalizeHost(h); err == nil {
			normalized = append(normalized, n)
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, key := range p.cache.Keys() {
		if slices.ContainsFunc(normalized, func(h string) bool {
			return hostMatchesSuffix(key.sni, h) || hostMatchesSuffix(key.host, h)
		}) {
			p.cache.Remove(key)
		}
	}
}

func (s *Server) CloseIdleConnections() {
	if s != nil && s.pool != nil {
		s.pool.closeAll()
	}
}

func (s *Server) CloseIdleConnectionsForHosts(hosts []string) {
	if s != nil && s.pool != nil {
		s.pool.closeHosts(hosts)
	}
}
