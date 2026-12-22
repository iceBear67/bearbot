package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/spf13/cobra"
	"golang.org/x/term"
)

type Client interface {
	Do(ctx context.Context, method, path string, body any) error
}

func vaultUpdateBody(cmd *cobra.Command, name string) (map[string]any, error) {
	flags := cmd.Flags()
	body := map[string]any{"name": name}
	for _, spec := range []struct{ flag, clearFlag, key string }{
		{"host", "clear-hosts", "hosts"},
		{"path", "clear-paths", "pathPrefixes"},
		{"placement", "clear-placements", "placements"},
	} {
		changed := flags.Changed(spec.flag)
		cleared, err := flags.GetBool(spec.clearFlag)
		if err != nil {
			return nil, err
		}
		if changed && cleared {
			return nil, fmt.Errorf("不能同时指定 --%s 和 --%s", spec.flag, spec.clearFlag)
		}
		if changed {
			values, err := flags.GetStringArray(spec.flag)
			if err != nil {
				return nil, err
			}
			body[spec.key] = values
		} else if cleared {
			body[spec.key] = []string{}
		}
	}
	if flags.Changed("apply-to-http") {
		value, err := flags.GetBool("apply-to-http")
		if err != nil {
			return nil, err
		}
		body["applyToHttp"] = value
	}
	if flags.Changed("clean-response") {
		value, err := flags.GetBool("clean-response")
		if err != nil {
			return nil, err
		}
		body["cleanResponse"] = value
	}
	if len(body) == 1 {
		return nil, errors.New("没有指定要修改的项")
	}
	return body, nil
}

// Real secrets are read from the terminal without echo or from standard input
// and never appear on the command line.
func Command(client func() (Client, error)) *cobra.Command {
	send := func(method, path string, body func(args []string) any) func(*cobra.Command, []string) error {
		return func(cmd *cobra.Command, args []string) error {
			c, err := client()
			if err != nil {
				return err
			}
			var b any
			if body != nil {
				b = body(args)
			}
			return c.Do(cmd.Context(), method, path, b)
		}
	}
	empty := func([]string) any { return struct{}{} }

	readSecret := func(cmd *cobra.Command, name string) (string, error) {
		in, errOut := cmd.InOrStdin(), cmd.ErrOrStderr()
		prompt := fmt.Sprintf("请输入凭据 %q 的真实凭据", name)
		if f, ok := in.(*os.File); ok && term.IsTerminal(int(f.Fd())) {
			if _, err := fmt.Fprint(errOut, prompt+"（输入不回显）："); err != nil {
				return "", err
			}
			data, err := term.ReadPassword(int(f.Fd()))
			if _, werr := fmt.Fprintln(errOut); err == nil {
				err = werr
			}
			if err != nil {
				return "", fmt.Errorf("读取真实凭据失败：%w", err)
			}
			return string(data), nil
		}
		if _, err := fmt.Fprintln(errOut, prompt+"（从标准输入读取）："); err != nil {
			return "", err
		}
		data, err := io.ReadAll(in)
		if err != nil {
			return "", fmt.Errorf("读取真实凭据失败：%w", err)
		}
		if s, ok := strings.CutSuffix(string(data), "\n"); ok {
			return strings.TrimSuffix(s, "\r"), nil
		}
		return string(data), nil
	}

	sendWithSecret := func(path string, makeBody func(name, secret string) any) func(*cobra.Command, []string) error {
		return func(cmd *cobra.Command, args []string) error {
			c, err := client()
			if err != nil {
				return err
			}
			if err := c.Do(cmd.Context(), http.MethodGet, "/admin/v1/vault/enabled", nil); err != nil {
				return err
			}
			secret, err := readSecret(cmd, args[0])
			if err != nil {
				return err
			}
			return c.Do(cmd.Context(), http.MethodPost, path, makeBody(args[0], secret))
		}
	}

	addHosts, addPaths, addPlacements := []string{}, []string{}, []string{}
	var addApplyToHTTP, addCleanResponse bool
	add := &cobra.Command{
		Use:   "add <名称> [--host <主机后缀>]... [--path <路径前缀>]... [--placement <替换位置>]... [--apply-to-http] [--clean-response]",
		Short: "添加凭据，真实凭据从终端无回显或标准输入读取",
		Args:  cobra.ExactArgs(1),
		RunE: sendWithSecret("/admin/v1/vault/add", func(name, secret string) any {
			return map[string]any{
				"name": name, "secret": secret, "hosts": addHosts,
				"pathPrefixes": addPaths, "placements": addPlacements,
				"applyToHttp": addApplyToHTTP, "cleanResponse": addCleanResponse,
			}
		}),
	}
	add.Flags().StringArrayVar(&addHosts, "host", []string{}, "允许使用凭据的主机域名后缀，可重复；省略时适用于所有主机")
	add.Flags().StringArrayVar(&addPaths, "path", []string{}, "允许替换的路径前缀，可重复；省略时适用于所有路径")
	add.Flags().StringArrayVar(&addPlacements, "placement", []string{}, "允许替换的请求位置（header:*、header:<名称>、authorization:basic、authorization:bearer、query:*、query:<名称>、path、body），可重复；省略时适用于全部位置")
	add.Flags().BoolVar(&addApplyToHTTP, "apply-to-http", false, "允许在明文 HTTP 请求中替换")
	add.Flags().BoolVar(&addCleanResponse, "clean-response", false, "清洗 HTTP 响应中回显的真实凭据")

	update := &cobra.Command{
		Use:   "update <名称> [--host <主机后缀>]... | [--clear-hosts] [--path <路径前缀>]... | [--clear-paths] [--placement <替换位置>]... | [--clear-placements] [--apply-to-http=true|false] [--clean-response=true|false]",
		Short: "修改凭据的匹配条件，未给出的字段保留原值",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			body, err := vaultUpdateBody(cmd, args[0])
			if err != nil {
				return err
			}
			c, err := client()
			if err != nil {
				return err
			}
			return c.Do(cmd.Context(), http.MethodPost, "/admin/v1/vault/update", body)
		},
	}
	update.Flags().StringArray("host", []string{}, "替换主机后缀列表，可重复")
	update.Flags().Bool("clear-hosts", false, "清空主机后缀列表（适用于所有主机）")
	update.Flags().StringArray("path", []string{}, "替换路径前缀列表，可重复")
	update.Flags().Bool("clear-paths", false, "清空路径前缀列表（适用于所有路径）")
	update.Flags().StringArray("placement", []string{}, "替换替换位置列表，可重复")
	update.Flags().Bool("clear-placements", false, "清空替换位置列表（适用于全部位置）")
	update.Flags().Bool("apply-to-http", false, "允许在明文 HTTP 请求中替换；用 --apply-to-http=true 或 --apply-to-http=false 指定，省略时保留原值")
	update.Flags().Bool("clean-response", false, "清洗 HTTP 响应中回显的真实凭据；用 --clean-response=true 或 --clean-response=false 指定，省略时保留原值")

	rotate := &cobra.Command{
		Use:   "rotate <名称>",
		Short: "轮换真实凭据，占位令牌保持不变",
		Args:  cobra.ExactArgs(1),
		RunE: sendWithSecret("/admin/v1/vault/rotate", func(name, secret string) any {
			return map[string]string{"name": name, "secret": secret}
		}),
	}

	var reveal bool
	get := &cobra.Command{
		Use:   "get <名称> [--reveal]",
		Short: "查看凭据；加 --reveal 时输出真实凭据",
		Args:  cobra.ExactArgs(1),
		RunE:  send(http.MethodPost, "/admin/v1/vault/get", func(a []string) any { return map[string]any{"name": a[0], "reveal": reveal} }),
	}
	get.Flags().BoolVar(&reveal, "reveal", false, "同时输出真实凭据")

	hosts := &cobra.Command{
		Use:   "hosts",
		Short: "查看已审计的主机名",
		Args:  cobra.NoArgs,
		RunE:  send(http.MethodGet, "/admin/v1/vault/hosts", nil),
	}
	hosts.AddCommand(&cobra.Command{
		Use:   "clear",
		Short: "清空主机审计记录并重置 vault 上报状态",
		Args:  cobra.NoArgs,
		RunE:  send(http.MethodPost, "/admin/v1/vault/hosts/clear", empty),
	})

	vault := &cobra.Command{
		Use:   "vault",
		Short: "凭据库管理（[vault] enabled = true 时可用）",
		Args:  cobra.NoArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	vault.AddCommand(
		add, update, rotate, get,
		&cobra.Command{Use: "list", Short: "列出凭据（不含真实凭据）", Args: cobra.NoArgs, RunE: send(http.MethodPost, "/admin/v1/vault/list", empty)},
		&cobra.Command{Use: "remove <名称>", Short: "删除凭据", Args: cobra.ExactArgs(1), RunE: send(http.MethodPost, "/admin/v1/vault/remove", func(a []string) any { return map[string]string{"name": a[0]} })},
		&cobra.Command{Use: "status", Short: "凭据库同步状态与 bearbot-vault 进程状态", Args: cobra.NoArgs, RunE: send(http.MethodGet, "/admin/v1/vault/status", nil)},
		hosts,
	)
	return vault
}
