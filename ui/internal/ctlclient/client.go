package ctlclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

type Event struct {
	Topic string          `json:"topic"`
	TS    int64           `json:"ts"`
	Data  json.RawMessage `json:"data"`
}

type APIError struct {
	Status int
	Body   []byte
}

func (e *APIError) Error() string {
	return fmt.Sprintf("daemon returned HTTP %d: %s", e.Status, string(e.Body))
}

type Client struct {
	socket       string
	httpClient   *http.Client
	longClient   *http.Client
	streamClient *http.Client
}

func New(socketPath string) *Client {
	dialer := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", socketPath)
	}
	transport := &http.Transport{
		DialContext:        dialer,
		MaxIdleConns:       16,
		IdleConnTimeout:    60 * time.Second,
		DisableCompression: true,
	}
	return &Client{
		socket: socketPath,
		httpClient: &http.Client{
			Timeout:   60 * time.Second,
			Transport: transport,
		},
		longClient: &http.Client{Transport: transport},
		streamClient: &http.Client{
			Transport: &http.Transport{
				DialContext:        dialer,
				DisableCompression: true,
			},
		},
	}
}

func (c *Client) DoRaw(ctx context.Context, method, path string, body io.Reader) (int, []byte, error) {
	return c.doRaw(c.httpClient, ctx, method, path, body)
}

func (c *Client) DoRawLong(ctx context.Context, method, path string, body io.Reader) (int, []byte, error) {
	return c.doRaw(c.longClient, ctx, method, path, body)
}

func (c *Client) doRaw(client *http.Client, ctx context.Context, method, path string, body io.Reader) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://bearbotd"+path, body)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return 0, nil, err
	}
	return resp.StatusCode, data, nil
}

func (c *Client) DoJSON(ctx context.Context, method, path string, reqBody any, out any) (int, []byte, error) {
	var reader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(raw)
	}
	status, data, err := c.DoRaw(ctx, method, path, reader)
	if err != nil {
		return 0, nil, err
	}
	if status >= 200 && status < 300 && out != nil && len(bytes.TrimSpace(data)) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return status, data, fmt.Errorf("解析 daemon 响应失败：%w", err)
		}
	}
	return status, data, nil
}

func (c *Client) StreamEvents(ctx context.Context, onEvent func(Event), onOpen ...func()) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://bearbotd/ctl/v1/events", nil)
	if err != nil {
		return err
	}
	resp, err := c.streamClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return &APIError{Status: resp.StatusCode, Body: body}
	}
	for _, fn := range onOpen {
		fn()
	}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var ev Event
		if err := json.Unmarshal(line, &ev); err != nil {
			continue
		}
		onEvent(ev)
	}
	return scanner.Err()
}

func (c *Client) StreamLog(ctx context.Context, target string, n int, onLine func(string)) error {
	q := url.Values{"target": {target}}
	if n > 0 {
		q.Set("n", strconv.Itoa(n))
	} else {
		q.Set("tail", "0")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://bearbotd/ctl/v1/logs/stream?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	resp, err := c.streamClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return &APIError{Status: resp.StatusCode, Body: body}
	}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var rec struct {
			Line *string `json:"line"`
		}
		if json.Unmarshal(line, &rec) == nil && rec.Line != nil {
			onLine(*rec.Line)
		}
	}
	return scanner.Err()
}
