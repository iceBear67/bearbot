package proto

import (
	"bytes"
	"container/list"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"bearbot/daemon/internal/vault"
)

const (
	leafCacheCapacity = 1024
	leafValidFor      = 7 * 24 * time.Hour
	leafRenewBefore   = time.Hour
	rootValidFor      = 10 * 365 * 24 * time.Hour
)

// CA holds the ephemeral root certificate and its ECDSA P-256 private key in
// memory and issues cached leaf certificates per SNI (VAULT_DESIGN 4, 7.2).
type CA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey

	mu      sync.Mutex
	order   *list.List
	entries map[string]*list.Element
}

type leafEntry struct {
	sni       string
	cert      *tls.Certificate
	expiresAt time.Time
}

func newCA(cert *x509.Certificate, key *ecdsa.PrivateKey) *CA {
	return &CA{
		cert:    cert,
		key:     key,
		order:   list.New(),
		entries: make(map[string]*list.Element),
	}
}

// GenerateCA creates a temporary ECDSA P-256 root CA and returns its
// certificate and private key in PEM form (VAULT_DESIGN 4).
func GenerateCA() (certPEM, keyPEM []byte, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, fmt.Errorf("生成根 CA 私钥失败：%w", err)
	}
	serial, err := randomSerial()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "bearbot-vault root CA"},
		NotBefore:             now.Add(-time.Minute),
		NotAfter:              now.Add(-time.Minute).Add(rootValidFor),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, fmt.Errorf("签发根 CA 证书失败：%w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, nil, fmt.Errorf("编码根 CA 私钥失败：%w", err)
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	return certPEM, keyPEM, nil
}

func randomSerial() (*big.Int, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, fmt.Errorf("生成证书序列号失败：%w", err)
	}
	raw[0] &= 0x7f
	serial := new(big.Int).SetBytes(raw[:])
	if serial.Sign() == 0 {
		serial.SetInt64(1)
	}
	return serial, nil
}

// ParseCA parses the root CA certificate and ECDSA P-256 private key PEM.
func ParseCA(certPEM, keyPEM []byte) (*CA, error) {
	certBlock, err := decodeSinglePEM(certPEM, "CERTIFICATE")
	if err != nil {
		return nil, fmt.Errorf("解析根 CA 证书失败：%w", err)
	}
	cert, err := x509.ParseCertificate(certBlock.Bytes)
	if err != nil {
		return nil, fmt.Errorf("解析根 CA 证书失败：%w", err)
	}
	keyBlock, err := decodeKeyPEM(keyPEM)
	if err != nil {
		return nil, fmt.Errorf("解析根 CA 私钥失败：%w", err)
	}
	var key *ecdsa.PrivateKey
	switch keyBlock.Type {
	case "EC PRIVATE KEY":
		key, err = x509.ParseECPrivateKey(keyBlock.Bytes)
	case "PRIVATE KEY":
		var parsed any
		parsed, err = x509.ParsePKCS8PrivateKey(keyBlock.Bytes)
		if err == nil {
			var ok bool
			key, ok = parsed.(*ecdsa.PrivateKey)
			if !ok {
				err = errors.New("私钥不是 ECDSA 私钥")
			}
		}
	default:
		err = fmt.Errorf("不支持的私钥 PEM 类型 %q", keyBlock.Type)
	}
	if err != nil {
		return nil, fmt.Errorf("解析根 CA 私钥失败：%w", err)
	}
	if key.Curve != elliptic.P256() {
		return nil, errors.New("根 CA 私钥必须使用 ECDSA P-256")
	}
	if !cert.BasicConstraintsValid || !cert.IsCA {
		return nil, errors.New("根 CA 证书不是 CA 证书")
	}
	if cert.KeyUsage != 0 && cert.KeyUsage&x509.KeyUsageCertSign == 0 {
		return nil, errors.New("根 CA 证书没有证书签发用途")
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || !pub.Equal(&key.PublicKey) {
		return nil, errors.New("根 CA 证书与私钥不匹配")
	}
	return newCA(cert, key), nil
}

func decodeSinglePEM(data []byte, wantType string) (*pem.Block, error) {
	rest := data
	var found *pem.Block
	for len(bytes.TrimSpace(rest)) > 0 {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return nil, errors.New("PEM 数据不合法")
		}
		if block.Type != wantType {
			return nil, fmt.Errorf("PEM 类型 %q 不是 %q", block.Type, wantType)
		}
		if found != nil {
			return nil, fmt.Errorf("包含多个 %q PEM 块", wantType)
		}
		found = block
	}
	if found == nil {
		return nil, errors.New("PEM 数据为空")
	}
	return found, nil
}

func decodeKeyPEM(data []byte) (*pem.Block, error) {
	rest := data
	var found *pem.Block
	for len(bytes.TrimSpace(rest)) > 0 {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return nil, errors.New("PEM 数据不合法")
		}
		switch block.Type {
		case "EC PRIVATE KEY", "PRIVATE KEY":
		default:
			return nil, fmt.Errorf("PEM 类型 %q 不是私钥", block.Type)
		}
		if found != nil {
			return nil, errors.New("包含多个私钥 PEM 块")
		}
		found = block
	}
	if found == nil {
		return nil, errors.New("私钥 PEM 为空")
	}
	return found, nil
}

// Certificate returns the root CA certificate.
func (c *CA) Certificate() *x509.Certificate {
	if c == nil {
		return nil
	}
	return c.cert
}

func normalizeSNI(sni string) (string, error) {
	if sni == "" {
		return "", errors.New("SNI 为空")
	}
	if strings.ContainsAny(sni, ":/\\\x00") {
		return "", fmt.Errorf("SNI %q 不合法", sni)
	}
	return vault.NormalizeHost(sni)
}

// LeafCertificate returns a cached ECDSA P-256 leaf certificate for sni,
// issuing one with a DNS SAN valid for 7 days on a cache miss (VAULT_DESIGN 4,
// 7.2). The cache holds at most leafCacheCapacity entries.
func (c *CA) LeafCertificate(sni string) (*tls.Certificate, error) {
	if c == nil || c.cert == nil || c.key == nil {
		return nil, errors.New("根 CA 未初始化")
	}
	host, err := normalizeSNI(sni)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	c.mu.Lock()
	if el, ok := c.entries[host]; ok {
		entry := el.Value.(*leafEntry)
		if now.Add(leafRenewBefore).Before(entry.expiresAt) {
			c.order.MoveToFront(el)
			cert := entry.cert
			c.mu.Unlock()
			return cert, nil
		}
	}
	c.mu.Unlock()

	leaf, err := c.issueLeaf(host)
	if err != nil {
		return nil, err
	}
	now = time.Now().UTC()
	c.mu.Lock()
	if el, ok := c.entries[host]; ok {
		entry := el.Value.(*leafEntry)
		if now.Add(leafRenewBefore).Before(entry.expiresAt) {
			c.order.MoveToFront(el)
			existing := entry.cert
			c.mu.Unlock()
			return existing, nil
		}
		entry.cert = leaf
		entry.expiresAt = leaf.Leaf.NotAfter
		c.order.MoveToFront(el)
		c.mu.Unlock()
		return leaf, nil
	}
	el := c.order.PushFront(&leafEntry{sni: host, cert: leaf, expiresAt: leaf.Leaf.NotAfter})
	c.entries[host] = el
	for c.order.Len() > leafCacheCapacity {
		back := c.order.Back()
		c.order.Remove(back)
		delete(c.entries, back.Value.(*leafEntry).sni)
	}
	c.mu.Unlock()
	return leaf, nil
}

func (c *CA) issueLeaf(host string) (*tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("生成叶证书私钥失败：%w", err)
	}
	serial, err := randomSerial()
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	notBefore := now.Add(-time.Minute)
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: host},
		DNSNames:              []string{host},
		NotBefore:             notBefore,
		NotAfter:              notBefore.Add(leafValidFor),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  false,
		SignatureAlgorithm:    x509.ECDSAWithSHA256,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, c.cert, &key.PublicKey, c.key)
	if err != nil {
		return nil, fmt.Errorf("签发 %s 的叶证书失败：%w", host, err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("解析签发的叶证书失败：%w", err)
	}
	return &tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  key,
		Leaf:        parsed,
	}, nil
}

// leafCacheLen returns the current number of cached leaf certificates.
func (c *CA) leafCacheLen() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}
