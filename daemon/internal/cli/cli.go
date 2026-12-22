package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	vaultcli "bearbot/daemon/internal/vault/cli"
)

type Client struct {
	Socket string
	Out    io.Writer
}

func (c *Client) Do(ctx context.Context, method, path string, body any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://bearbotd"+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", c.Socket)
		},
	}}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("无法连接 %s（bearbotd 是否在运行？）：%w", c.Socket, err)
	}
	defer resp.Body.Close()
	r := bufio.NewReaderSize(resp.Body, 64*1024)
	for {
		line, err := r.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			var rec struct {
				Line  *string `json:"line"`
				Done  bool    `json:"done"`
				OK    bool    `json:"ok"`
				Error string  `json:"error"`
			}
			if jerr := json.Unmarshal(line, &rec); jerr != nil {
				return fmt.Errorf("bearbotd 的回答无法解析：%q：%w", line, jerr)
			}
			if rec.Done {
				if !rec.OK {
					return errors.New(rec.Error)
				}
				return nil
			}
			if rec.Line != nil {
				if _, err := fmt.Fprintln(c.Out, *rec.Line); err != nil {
					return err
				}
			}
		}
		if err == io.EOF {
			return errors.New("bearbotd 的回答没有结束记录（连接中断）")
		}
		if err != nil {
			return fmt.Errorf("读取 bearbotd 的回答失败：%w", err)
		}
	}
}

func Commands(client func() (*Client, error)) []*cobra.Command {
	call := func(cmd *cobra.Command, method, path string, body any) error {
		c, err := client()
		if err != nil {
			return err
		}
		return c.Do(cmd.Context(), method, path, body)
	}
	post := func(use, short string, args cobra.PositionalArgs, path string, body func([]string) any) *cobra.Command {
		return &cobra.Command{Use: use, Short: short, Args: args, RunE: func(cmd *cobra.Command, a []string) error {
			return call(cmd, http.MethodPost, path, body(a))
		}}
	}
	postEmpty := func(use, short, path string) *cobra.Command {
		return post(use, short, cobra.NoArgs, path, func([]string) any { return struct{}{} })
	}
	postArg := func(use, short, path, key string) *cobra.Command {
		return post(use, short, cobra.ExactArgs(1), path, func(a []string) any { return map[string]string{key: a[0]} })
	}
	group := func(use, short string, subs ...*cobra.Command) *cobra.Command {
		cmd := &cobra.Command{Use: use, Short: short, Args: cobra.NoArgs}
		cmd.AddCommand(subs...)
		return cmd
	}

	var lines int
	var follow bool
	logs := &cobra.Command{
		Use:   "logs <daemon|gateway|agent|vault|ui|recovery:<故障id>>",
		Short: "查看日志",
		Long:  "查看 daemon、gateway、agent、vault、ui 或某次故障修复（recovery:<故障id>）的日志；凭据库或 Web UI 未启用时不能查看对应日志。",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			followVal := "0"
			if follow {
				followVal = "1"
			}
			q := url.Values{"target": {args[0]}, "n": {strconv.Itoa(lines)}, "follow": {followVal}}
			return call(cmd, http.MethodGet, "/admin/v1/logs?"+q.Encode(), nil)
		},
	}
	logs.Flags().IntVarP(&lines, "lines", "n", 100, "显示最后多少行")
	logs.Flags().BoolVarP(&follow, "follow", "f", false, "持续输出新的日志")

	var ttl string
	token := post("token", "生成一次性管理员令牌并打印", cobra.NoArgs, "/admin/v1/admin/token",
		func([]string) any { return map[string]string{"ttl": ttl} })
	token.Flags().StringVar(&ttl, "ttl", "", "令牌的有效期，例如 10m（默认为 [gateway] token_ttl）")

	var force bool
	repair := post("repair [--force] [说明]",
		"维护状态下带着说明重新运行 recovery；加 --force 时停止正在运行的 agent，建立故障并修复",
		cobra.ArbitraryArgs, "/admin/v1/repair",
		func(a []string) any { return map[string]any{"note": strings.Join(a, " "), "force": force} })
	repair.Flags().BoolVar(&force, "force", false, "在 running 或 draining 状态下中止当前回合、停止 agent 进程，建立故障并修复")
	repair.Flags().SetInterspersed(false)

	return []*cobra.Command{
		{Use: "status", Short: "gateway 与各平台的连接状态、agent 状态、PID、运行时长、重启次数、当前故障、维护状态", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
			return call(cmd, http.MethodGet, "/admin/v1/status", nil)
		}},
		logs,
		group("admin", "管理员管理",
			token,
			postEmpty("list", "管理员列表（控制台启用时包含内置的 console:operator）", "/admin/v1/admin/list"),
			postArg("revoke <身份>", "撤销管理员", "/admin/v1/admin/revoke", "identity"),
		),
		postEmpty("restart", "重启 agent 进程（等待当前回合结束）", "/admin/v1/restart"),
		group("incident", "故障记录",
			postEmpty("list", "故障列表", "/admin/v1/incident/list"),
			postArg("show <故障id>", "故障详情", "/admin/v1/incident/show", "id"),
		),
		repair,
		postEmpty("resume", "维护状态或修复中不做改动恢复运行（修复中将中断 recovery）", "/admin/v1/resume"),
		post("rollback [快照]", "回滚到快照，默认为最近一次应用之前的状态", cobra.MaximumNArgs(1), "/admin/v1/rollback", func(a []string) any {
			if len(a) == 1 {
				return map[string]string{"snapshot": a[0]}
			}
			return struct{}{}
		}),
		group("snapshot", "快照",
			postEmpty("list", "最近 20 个快照、last-good、runningSnapshot 与回滚的默认目标", "/admin/v1/snapshot/list"),
			post("diff <引用> [引用]", "两个快照之间的 git diff --stat；只给一个引用时与它的父提交比较", cobra.RangeArgs(1, 2), "/admin/v1/snapshot/diff", func(a []string) any {
				body := map[string]string{"ref": a[0]}
				if len(a) == 2 {
					body["ref2"] = a[1]
				}
				return body
			}),
		),
		vaultcli.Command(func() (vaultcli.Client, error) {
			c, err := client()
			if err != nil {
				return nil, err
			}
			return c, nil
		}),
		group("ui", "Web UI 认证与设备管理",
			postArg("approve <令牌>", "批准浏览器生成的一次性登录或 Passkey 注册令牌（bbui-...）", "/admin/v1/ui/approve", "token"),
			group("passkey", "Passkey 设备管理",
				postEmpty("list", "列出已注册的 Passkey 设备", "/admin/v1/ui/passkey/list"),
				postArg("revoke <key-id>", "撤销指定的 Passkey 设备并立即销毁其会话", "/admin/v1/ui/passkey/revoke", "id"),
			),
		),
	}
}
