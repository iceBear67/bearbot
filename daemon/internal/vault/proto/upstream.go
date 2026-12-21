package proto

import (
	"container/list"
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/vault"
)

const (
	defaultUpstreamIdleTimeout = 90 * time.Second
	defaultExpectContinue      = time.Second
)

type upstreamKey struct {
	addr    netip.Addr
	port    uint16
	sni     string
	forceH1 bool
}

type pooledTransport struct {
	key upstreamKey
	tr  *http.Transport
}

type upstreamPools struct {
	server *Server
	max    int

	mu      sync.Mutex
	order   *list.List
	entries map[upstreamKey]*list.Element
}

func newUpstreamPools(server *Server, max int) *upstreamPools {
	if max <= 0 {
		max = defaultPoolCapacity
	}
	return &upstreamPools{
		server:  server,
		max:     max,
		order:   list.New(),
		entries: make(map[upstreamKey]*list.Element),
	}
}

func (p *upstreamPools) get(key upstreamKey, forceH1 bool) *http.Transport {
	key.addr = key.addr.Unmap()
	key.forceH1 = forceH1
	p.mu.Lock()
	if el, ok := p.entries[key]; ok {
		p.order.MoveToFront(el)
		tr := el.Value.(*pooledTransport).tr
		p.mu.Unlock()
		return tr
	}
	p.mu.Unlock()

	tr := p.newTransport(key)
	p.mu.Lock()
	if el, ok := p.entries[key]; ok {
		p.order.MoveToFront(el)
		existing := el.Value.(*pooledTransport).tr
		p.mu.Unlock()
		tr.CloseIdleConnections()
		return existing
	}
	el := p.order.PushFront(&pooledTransport{key: key, tr: tr})
	p.entries[key] = el
	var evicted *http.Transport
	for p.order.Len() > p.max {
		back := p.order.Back()
		p.order.Remove(back)
		item := back.Value.(*pooledTransport)
		delete(p.entries, item.key)
		evicted = item.tr
	}
	p.mu.Unlock()
	if evicted != nil {
		evicted.CloseIdleConnections()
	}
	return tr
}

func (p *upstreamPools) newTransport(key upstreamKey) *http.Transport {
	addrPort := netip.AddrPortFrom(key.addr, key.port)
	network := "tcp4"
	if key.addr.Is6() {
		network = "tcp6"
	}
	dialer := &net.Dialer{Timeout: p.server.dialTimeout, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addrPort.String())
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
			tr.ForceAttemptHTTP2 = false
		} else {
			tr.ForceAttemptHTTP2 = true
		}
	}
	return tr
}

func (p *upstreamPools) closeAll() {
	p.mu.Lock()
	transports := make([]*http.Transport, 0, len(p.entries))
	for _, el := range p.entries {
		transports = append(transports, el.Value.(*pooledTransport).tr)
	}
	p.order.Init()
	p.entries = make(map[upstreamKey]*list.Element)
	p.mu.Unlock()
	for _, tr := range transports {
		tr.CloseIdleConnections()
	}
}

func hostMatchesSuffix(host, suffix string) bool {
	if suffix == "" {
		return true
	}
	return host == suffix || strings.HasSuffix(host, "."+suffix)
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
			continue
		}
		n, err := vault.NormalizeHost(h)
		if err != nil {
			continue
		}
		normalized = append(normalized, n)
	}
	p.mu.Lock()
	var closing []*http.Transport
	for key, el := range p.entries {
		matched := false
		for _, h := range normalized {
			if hostMatchesSuffix(key.sni, h) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		closing = append(closing, el.Value.(*pooledTransport).tr)
		p.order.Remove(el)
		delete(p.entries, key)
	}
	p.mu.Unlock()
	for _, tr := range closing {
		tr.CloseIdleConnections()
	}
}

// CloseIdleConnections closes every idle upstream connection. It is called
// after a credential is removed (VAULT_DESIGN 8.3).
func (s *Server) CloseIdleConnections() {
	if s == nil || s.pool == nil {
		return
	}
	s.pool.closeAll()
}

// CloseIdleConnectionsForHosts closes idle upstream connections whose SNI is
// one of hosts or a subdomain of a host suffix. An empty hosts slice means a
// credential without host restrictions and closes all idle connections.
func (s *Server) CloseIdleConnectionsForHosts(hosts []string) {
	if s == nil || s.pool == nil {
		return
	}
	s.pool.closeHosts(hosts)
}
