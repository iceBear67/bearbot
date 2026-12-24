package cli

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/spf13/cobra"
)

func TestVaultUpdateBodyFromFlags(t *testing.T) {
	cases := []struct {
		name    string
		flags   []string
		want    map[string]any
		wantErr string
	}{
		{
			name:  "replace hosts",
			flags: []string{"--host", "a.example.com", "--host", "b.example.com"},
			want:  map[string]any{"name": "github", "hosts": []any{"a.example.com", "b.example.com"}},
		},
		{
			name:  "clear hosts",
			flags: []string{"--clear-hosts"},
			want:  map[string]any{"name": "github", "hosts": []any{}},
		},
		{
			name:  "paths and placements",
			flags: []string{"--path", "/api", "--placement", "header:Authorization", "--placement", "body"},
			want: map[string]any{
				"name":         "github",
				"pathPrefixes": []any{"/api"},
				"placements":   []any{"header:Authorization", "body"},
			},
		},
		{
			name:  "clear all and disable apply to http",
			flags: []string{"--clear-hosts", "--clear-paths", "--clear-placements", "--apply-to-http=false"},
			want: map[string]any{
				"name":         "github",
				"hosts":        []any{},
				"pathPrefixes": []any{},
				"placements":   []any{},
				"applyToHttp":  false,
			},
		},
		{
			name:  "apply to http bare flag",
			flags: []string{"--apply-to-http"},
			want:  map[string]any{"name": "github", "applyToHttp": true},
		},
		{
			name:  "clean response bare flag",
			flags: []string{"--clean-response"},
			want:  map[string]any{"name": "github", "cleanResponse": true},
		},
		{
			name:  "clean response explicit false",
			flags: []string{"--clean-response=false"},
			want:  map[string]any{"name": "github", "cleanResponse": false},
		},
		{
			name:    "host and clear conflict",
			flags:   []string{"--host", "a.example.com", "--clear-hosts"},
			wantErr: "不能同时指定 --host 和 --clear-hosts",
		},
		{
			name:    "path and clear conflict",
			flags:   []string{"--path", "/", "--clear-paths"},
			wantErr: "不能同时指定 --path 和 --clear-paths",
		},
		{
			name:    "placement and clear conflict",
			flags:   []string{"--placement", "body", "--clear-placements"},
			wantErr: "不能同时指定 --placement 和 --clear-placements",
		},
		{
			name:    "no change",
			wantErr: "没有指定要修改的项",
		},
		{
			name:    "clear false only",
			flags:   []string{"--clear-hosts=false"},
			wantErr: "没有指定要修改的项",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			root := &cobra.Command{Use: "bearbotd", SilenceUsage: true, SilenceErrors: true}
			root.AddCommand(Command(func() (Client, error) {
				return nil, errors.New("unexpected client call")
			}))
			update, _, err := root.Find([]string{"vault", "update"})
			if err != nil || update == nil || update.Name() != "update" {
				t.Fatalf("find update command: %v %v", update, err)
			}
			if err := update.Flags().Parse(c.flags); err != nil {
				t.Fatal(err)
			}
			body, err := vaultUpdateBody(update, "github")
			if c.wantErr != "" {
				if err == nil || err.Error() != c.wantErr {
					t.Fatalf("err = %v, want %q", err, c.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]any
			if err := json.Unmarshal(data, &got); err != nil {
				t.Fatal(err)
			}
			wantJSON, err := json.Marshal(c.want)
			if err != nil {
				t.Fatal(err)
			}
			var want map[string]any
			if err := json.Unmarshal(wantJSON, &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("body JSON = %s, want %s", data, wantJSON)
			}
		})
	}
}
