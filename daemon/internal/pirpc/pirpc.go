package pirpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"strconv"
	"sync"
	"time"
)

type Command map[string]any

type Response struct {
	ID      string          `json:"id"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Error   string          `json:"error"`
	Data    json.RawMessage `json:"data"`
}

func (r *Response) Decode(v any) error {
	if len(r.Data) == 0 {
		return fmt.Errorf("response to %s has no data", r.Command)
	}
	return json.Unmarshal(r.Data, v)
}

type CommandError struct {
	Command string
	Message string
}

func (e *CommandError) Error() string { return fmt.Sprintf("pi %s 失败：%s", e.Command, e.Message) }

type Event struct {
	Type          string
	Raw           json.RawMessage
	At            time.Time
	AutoCancelled bool
}

func (e Event) Decode(v any) error { return json.Unmarshal(e.Raw, v) }

func decodeEvent[T any](e Event, wantType string) (T, bool) {
	var zero, v T
	if e.Type != wantType || e.Decode(&v) != nil {
		return zero, false
	}
	return v, true
}

type ExtensionError struct {
	ExtensionPath string `json:"extensionPath"`
	Event         string `json:"event"`
	Error         string `json:"error"`
}

func (e Event) ExtensionError() (ExtensionError, bool) {
	return decodeEvent[ExtensionError](e, "extension_error")
}

type UIRequest struct {
	ID         string   `json:"id"`
	Method     string   `json:"method"`
	Title      string   `json:"title"`
	Message    string   `json:"message"`
	NotifyType string   `json:"notifyType"`
	Options    []string `json:"options"`
	StatusKey  string   `json:"statusKey"`
	StatusText string   `json:"statusText"`
}

func (e Event) UIRequest() (UIRequest, bool) {
	return decodeEvent[UIRequest](e, "extension_ui_request")
}

func (e Event) AgentSettled() (aborted bool, ok bool) {
	v, ok := decodeEvent[struct {
		Aborted bool `json:"aborted"`
	}](e, "agent_settled")
	return v.Aborted, ok
}

type AssistantEnd struct {
	StopReason   string `json:"stopReason"`
	ErrorMessage string `json:"errorMessage"`
}

func (e Event) AssistantMessageEnd() (AssistantEnd, bool) {
	v, ok := decodeEvent[struct {
		Message struct {
			Role string `json:"role"`
			AssistantEnd
		} `json:"message"`
	}](e, "message_end")
	if !ok || v.Message.Role != "assistant" {
		return AssistantEnd{}, false
	}
	return v.Message.AssistantEnd, true
}

func (e Event) RPCLogged() bool {
	switch e.Type {
	case "extension_error", "agent_start", "agent_settled":
		return true
	case "message_end":
		end, ok := e.AssistantMessageEnd()
		return ok && end.StopReason == "error"
	default:
		return false
	}
}

func (e Event) LogRecord() []byte {
	at, _ := json.Marshal(e.At.Format("2006-01-02T15:04:05.000Z07:00"))
	body := bytes.TrimSpace(bytes.TrimLeft(e.Raw, " \t\r\n")[1:])
	sep := ""
	if len(body) > 0 && body[0] != '}' {
		sep = ","
	}
	return fmt.Appendf(nil, `{"at":%s%s%s`, at, sep, body)
}

var DialogMethods = map[string]bool{"select": true, "confirm": true, "input": true, "editor": true}

var (
	ErrClosed      = errors.New("pi RPC client closed")
	ErrStreamEnded = errors.New("pi stdout ended")
)

type Options struct {
	OnEvent  func(Event)
	IDPrefix string
}

type result struct {
	resp *Response
	err  error
}

type item struct {
	event Event
	resp  *Response
	end   bool
}

type Client struct {
	opts Options

	wmu sync.Mutex
	w   io.Writer

	mu            sync.Mutex
	pending       map[string]chan result
	nextID        uint64
	closed, ended bool
	endErr        error
	abortedSettle chan struct{}

	qmu          sync.Mutex
	queue        []item
	qready, done chan struct{}
}

func New(stdin io.Writer, stdout io.Reader, opts Options) *Client {
	if opts.IDPrefix == "" {
		opts.IDPrefix = "rpc-"
	}
	c := &Client{
		opts:          opts,
		w:             stdin,
		pending:       make(map[string]chan result),
		qready:        make(chan struct{}, 1),
		abortedSettle: make(chan struct{}),
		done:          make(chan struct{}),
	}
	go c.read(stdout)
	go c.dispatch()
	return c
}

func (c *Client) Done() <-chan struct{} { return c.done }

func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.endErr
}

func (c *Client) failPendingLocked(err error) {
	for id, ch := range c.pending {
		ch <- result{err: err}
		delete(c.pending, id)
	}
}

func (c *Client) streamErrLocked() error { return fmt.Errorf("%w: %w", ErrStreamEnded, c.endErr) }

func (c *Client) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.failPendingLocked(ErrClosed)
}

func (c *Client) enqueue(it item) {
	c.qmu.Lock()
	c.queue = append(c.queue, it)
	c.qmu.Unlock()
	select {
	case c.qready <- struct{}{}:
	default:
	}
}

const maxRecordBytes = 64 << 20

func (c *Client) read(stdout io.Reader) {
	r := bufio.NewReaderSize(stdout, 1<<20)
	var endErr error
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(buf)+len(frag) > maxRecordBytes {
			endErr = fmt.Errorf("pi RPC 记录超过上限 (%d 字节)", maxRecordBytes)
			break
		}
		if err == bufio.ErrBufferFull {
			buf = append(buf, frag...)
			continue
		}
		line := frag
		if len(buf) > 0 {
			line, buf = append(buf, frag...), nil
		}
		if len(line) > 0 {
			if line[len(line)-1] != '\n' {
				endErr = fmt.Errorf("pi stdout ended inside a record: %s", truncate(line))
				break
			}
			if endErr = c.handleLine(line[:len(line)-1]); endErr != nil {
				break
			}
		}
		if err != nil {
			endErr = err
			break
		}
	}
	c.mu.Lock()
	c.endErr = endErr
	c.mu.Unlock()
	c.enqueue(item{end: true})
}

func truncate(b []byte) string {
	const max = 300
	if len(b) > max {
		return strconv.Quote(string(b[:max])) + "…"
	}
	return strconv.Quote(string(b))
}

func (c *Client) handleLine(line []byte) error {
	var probe struct {
		Type   string  `json:"type"`
		ID     *string `json:"id"`
		Method string  `json:"method"`
	}
	if err := json.Unmarshal(line, &probe); err != nil {
		return fmt.Errorf("pi wrote a line that is not a JSON record: %s: %w", truncate(line), err)
	}
	if probe.Type == "" {
		return fmt.Errorf("pi wrote a record without type: %s", truncate(line))
	}
	ev := Event{Type: probe.Type, Raw: json.RawMessage(bytes.Clone(line)), At: time.Now()}
	if probe.Type == "response" && probe.ID != nil {
		var resp Response
		if err := json.Unmarshal(line, &resp); err != nil {
			return fmt.Errorf("pi wrote an invalid response: %s: %w", truncate(line), err)
		}
		c.enqueue(item{resp: &resp, event: ev})
		return nil
	}
	if probe.Type == "extension_ui_request" && DialogMethods[probe.Method] && probe.ID != nil {
		if err := c.write(map[string]any{"type": "extension_ui_response", "id": *probe.ID, "cancelled": true}); err != nil {
			return fmt.Errorf("cancel dialog request %s: %w", *probe.ID, err)
		}
		ev.AutoCancelled = true
	}
	c.enqueue(item{event: ev})
	return nil
}

func (c *Client) dispatch() {
	for {
		c.qmu.Lock()
		batch := c.queue
		c.queue = nil
		c.qmu.Unlock()
		for _, it := range batch {
			if it.end {
				c.mu.Lock()
				c.ended = true
				c.failPendingLocked(c.streamErrLocked())
				c.mu.Unlock()
				close(c.done)
				return
			}
			if it.resp != nil {
				c.mu.Lock()
				ch, ok := c.pending[it.resp.ID]
				delete(c.pending, it.resp.ID)
				c.mu.Unlock()
				if ok {
					ch <- result{resp: it.resp}
					continue
				}
			}
			if c.opts.OnEvent != nil {
				c.opts.OnEvent(it.event)
			}
			if aborted, ok := it.event.AgentSettled(); ok && aborted {
				c.mu.Lock()
				close(c.abortedSettle)
				c.abortedSettle = make(chan struct{})
				c.mu.Unlock()
			}
		}
		if len(batch) == 0 {
			<-c.qready
		}
	}
}

func (c *Client) write(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_, err = c.w.Write(data)
	return err
}

func (c *Client) deletePending(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *Client) acquirePending(out Command) (string, chan result, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return "", nil, ErrClosed
	}
	if c.ended {
		return "", nil, c.streamErrLocked()
	}
	id, ok := out["id"].(string)
	if !ok || id == "" {
		c.nextID++
		id = c.opts.IDPrefix + strconv.FormatUint(c.nextID, 10)
		out["id"] = id
	}
	if _, dup := c.pending[id]; dup {
		return "", nil, fmt.Errorf("pirpc: request id %q is already pending", id)
	}
	ch := make(chan result, 1)
	c.pending[id] = ch
	return id, ch, nil
}

func (c *Client) Call(ctx context.Context, cmd Command) (*Response, error) {
	typ, _ := cmd["type"].(string)
	if typ == "" {
		return nil, errors.New("pirpc: command without type")
	}
	out := maps.Clone(cmd)
	id, ch, err := c.acquirePending(out)
	if err != nil {
		return nil, err
	}
	if err := c.write(out); err != nil {
		c.deletePending(id)
		return nil, fmt.Errorf("向 pi 发送 %s 失败：%w", typ, err)
	}
	select {
	case r := <-ch:
		return r.unpack()
	case <-ctx.Done():
		c.deletePending(id)
		select {
		case r := <-ch:
			return r.unpack()
		default:
			return nil, fmt.Errorf("pi 没有在期限内回应 %s：%w", typ, ctx.Err())
		}
	}
}

func (r result) unpack() (*Response, error) {
	if r.err != nil {
		return nil, r.err
	}
	if !r.resp.Success {
		return r.resp, &CommandError{Command: r.resp.Command, Message: r.resp.Error}
	}
	return r.resp, nil
}

func callDecode[T any](c *Client, ctx context.Context, cmd Command) (*T, error) {
	resp, err := c.Call(ctx, cmd)
	if err != nil {
		return nil, err
	}
	var v T
	if err := resp.Decode(&v); err != nil {
		return nil, fmt.Errorf("无法解析 %s 的响应：%w", cmd["type"], err)
	}
	return &v, nil
}

func optCmd(typ, key, val string) Command {
	cmd := Command{"type": typ}
	if val != "" {
		cmd[key] = val
	}
	return cmd
}

type State struct {
	SessionID           string `json:"sessionId"`
	SessionFile         string `json:"sessionFile"`
	SessionName         string `json:"sessionName"`
	IsStreaming         bool   `json:"isStreaming"`
	IsCompacting        bool   `json:"isCompacting"`
	MessageCount        int    `json:"messageCount"`
	PendingMessageCount int    `json:"pendingMessageCount"`
	Model               *struct {
		ID       string `json:"id"`
		Provider string `json:"provider"`
	} `json:"model"`
}

func (c *Client) GetState(ctx context.Context, id string) (*State, error) {
	return callDecode[State](c, ctx, optCmd("get_state", "id", id))
}

func (c *Client) Boot(ctx context.Context, timeout time.Duration) (*State, error) {
	bootCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return c.GetState(bootCtx, "boot")
}

func (c *Client) sendMessage(ctx context.Context, typ, message string) (string, error) {
	d, err := callDecode[struct {
		Disposition string `json:"disposition"`
	}](c, ctx, Command{"type": typ, "message": message})
	if err != nil {
		return "", err
	}
	return d.Disposition, nil
}

func (c *Client) Prompt(ctx context.Context, message string) (string, error) {
	return c.sendMessage(ctx, "prompt", message)
}

func (c *Client) Steer(ctx context.Context, message string) (string, error) {
	return c.sendMessage(ctx, "steer", message)
}

func (c *Client) Abort(ctx context.Context) error {
	c.mu.Lock()
	settled := c.abortedSettle
	c.mu.Unlock()
	callCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	answered := make(chan error, 1)
	go func() {
		_, err := c.Call(callCtx, Command{"type": "abort"})
		answered <- err
	}()
	select {
	case err := <-answered:
		return err
	case <-settled:
		return nil
	}
}

type CompactionResult struct {
	Summary              string `json:"summary"`
	FirstKeptEntryID     string `json:"firstKeptEntryId"`
	TokensBefore         int    `json:"tokensBefore"`
	EstimatedTokensAfter *int   `json:"estimatedTokensAfter"`
}

func (c *Client) Compact(ctx context.Context, instructions string) (*CompactionResult, error) {
	return callDecode[CompactionResult](c, ctx, optCmd("compact", "customInstructions", instructions))
}
