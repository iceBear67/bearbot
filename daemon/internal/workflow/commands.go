package workflow

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

const (
	commandBufferSize = 32
	commandTimeout    = 15 * time.Second
)

var (
	// ErrAgentDisconnected 表示当前没有在线的 bearbot-workflow 控制命令订阅连接。
	ErrAgentDisconnected = errors.New("当前没有在线的工作流控制连接，请确认 agent 正在运行")
	// ErrCommandTimeout 表示等待 bearbot-workflow 处理命令超时。
	ErrCommandTimeout = errors.New("等待工作流扩展响应超时")
)

// Command 是 daemon 通过 GET /v1/workflows/commands 发给 bearbot-workflow 的控制命令。
type Command struct {
	CommandID  string `json:"commandId"`
	Action     string `json:"action"` // reply | cancel
	WorkflowID string `json:"workflowId"`
	AskID      string `json:"askId,omitempty"`
	Option     string `json:"option,omitempty"`
	Answer     string `json:"answer,omitempty"`
	Note       string `json:"note,omitempty"`
	Reason     string `json:"reason,omitempty"`
	AnsweredBy string `json:"answeredBy,omitempty"`
}

// CommandResult 是 bearbot-workflow 通过 POST /v1/workflows/commands/{id}/result 回传的结果。
type CommandResult struct {
	OK     bool            `json:"ok"`
	Status int             `json:"status,omitempty"`
	Error  string          `json:"error,omitempty"`
	Data   json.RawMessage `json:"data,omitempty"`
}

// CommandSubscription 表示 agent 的一条活跃命令流连接。
type CommandSubscription struct {
	ch     chan Command
	gone   chan struct{}
	closed sync.Once
}

func (sub *CommandSubscription) close() {
	sub.closed.Do(func() { close(sub.gone) })
}

// Next 等待下一条控制命令或连接结束。
func (sub *CommandSubscription) Next(ctx context.Context) (Command, bool) {
	select {
	case cmd := <-sub.ch:
		return cmd, true
	case <-sub.gone:
		return Command{}, false
	case <-ctx.Done():
		return Command{}, false
	}
}

type commandBroker struct {
	mu      sync.Mutex
	subs    map[*CommandSubscription]struct{}
	pending map[string]chan CommandResult
}

func newCommandBroker() *commandBroker {
	return &commandBroker{
		subs:    make(map[*CommandSubscription]struct{}),
		pending: make(map[string]chan CommandResult),
	}
}

func newCommandID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "cmd-fallback"
	}
	return "cmd-" + hex.EncodeToString(b[:])
}

func (b *commandBroker) subscribe() *CommandSubscription {
	sub := &CommandSubscription{
		ch:   make(chan Command, commandBufferSize),
		gone: make(chan struct{}),
	}
	b.mu.Lock()
	b.subs[sub] = struct{}{}
	b.mu.Unlock()
	return sub
}

func (b *commandBroker) unsubscribe(sub *CommandSubscription) {
	b.mu.Lock()
	delete(b.subs, sub)
	b.mu.Unlock()
	sub.close()
}

func (b *commandBroker) dispatch(ctx context.Context, cmd Command) (CommandResult, error) {
	if cmd.CommandID == "" {
		cmd.CommandID = newCommandID()
	}
	resCh := make(chan CommandResult, 1)

	b.mu.Lock()
	var target *CommandSubscription
	for sub := range b.subs {
		select {
		case sub.ch <- cmd:
			target = sub
		default:
			sub.close()
			delete(b.subs, sub)
		}
		if target != nil {
			break
		}
	}
	if target == nil {
		b.mu.Unlock()
		return CommandResult{}, ErrAgentDisconnected
	}
	b.pending[cmd.CommandID] = resCh
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.pending, cmd.CommandID)
		b.mu.Unlock()
	}()

	timer := time.NewTimer(commandTimeout)
	defer timer.Stop()
	select {
	case res := <-resCh:
		return res, nil
	case <-timer.C:
		return CommandResult{}, ErrCommandTimeout
	case <-ctx.Done():
		return CommandResult{}, ctx.Err()
	}
}

func (b *commandBroker) complete(commandID string, res CommandResult) bool {
	if commandID == "" {
		return false
	}
	b.mu.Lock()
	ch, ok := b.pending[commandID]
	if ok {
		delete(b.pending, commandID)
	}
	b.mu.Unlock()
	if !ok {
		return false
	}
	select {
	case ch <- res:
	default:
	}
	return true
}
