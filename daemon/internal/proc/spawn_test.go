package proc

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == HelperCommand {
		if err := RunHelper(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestHelperArgs(t *testing.T) {
	cred := &syscall.Credential{Uid: 1000, Gid: 1001, Groups: []uint32{}}
	got := helperArgs(cred, "/usr/local/bin/node", []string{"/usr/local/bin/pi", "-ne"})
	want := []string{HelperCommand, "1000", "1001", "--", "/usr/local/bin/node", "/usr/local/bin/pi", "-ne"}
	if !slices.Equal(got, want) {
		t.Errorf("helperArgs = %q, want %q", got, want)
	}
	cred = &syscall.Credential{Uid: 1002, Gid: 1003, Groups: []uint32{1000, 2000}}
	got = helperArgs(cred, "/bin/true", nil)
	want = []string{HelperCommand, "1002", "1003", "1000", "2000", "--", "/bin/true"}
	if !slices.Equal(got, want) {
		t.Errorf("helperArgs = %q, want %q", got, want)
	}
}

func TestRunHelperRejectsBadArgs(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want []string
	}{
		{"no separator", []string{"1000", "1000", "/bin/true"}, []string{"--"}},
		{"missing uid and gid", []string{"--", "/bin/true"}, []string{"uid", "gid"}},
		{"missing gid", []string{"1000", "--", "/bin/true"}, []string{"uid", "gid"}},
		{"bad uid", []string{"x", "1000", "--", "/bin/true"}, []string{"uid", "x"}},
		{"bad gid", []string{"1000", "y", "--", "/bin/true"}, []string{"gid", "y"}},
		{"bad group", []string{"1000", "1000", "z", "--", "/bin/true"}, []string{"附加组", "z"}},
		{"negative group", []string{"1000", "1000", "-1", "--", "/bin/true"}, []string{"附加组", "-1"}},
		{"overflow uid", []string{"4294967296", "1000", "--", "/bin/true"}, []string{"uid"}},
		{"overflow gid", []string{"1000", "4294967296", "--", "/bin/true"}, []string{"gid"}},
		{"overflow group", []string{"1000", "1000", "4294967296", "--", "/bin/true"}, []string{"附加组"}},
		{"empty args", []string{}, []string{"--"}},
		{"missing command", []string{"1000", "1000", "--"}, []string{"要执行的命令"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := RunHelper(c.args)
			if err == nil {
				t.Fatal("RunHelper succeeded")
			}
			for _, w := range c.want {
				if !strings.Contains(err.Error(), w) {
					t.Errorf("error %q does not contain %q", err, w)
				}
			}
		})
	}
}

func TestHelperSubprocessFailsWithoutPrivileges(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires a non-root user")
	}
	marker := filepath.Join(t.TempDir(), "executed")
	cmd := exec.Command(os.Args[0], HelperCommand, strconv.Itoa(os.Getuid()), strconv.Itoa(os.Getgid()), "--",
		"/bin/sh", "-c", "echo ran > "+marker)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("helper succeeded without root: %s", out)
	}
	if !strings.Contains(string(out), HelperCommand) || !strings.Contains(string(out), "Bounding") {
		t.Fatalf("helper output = %q, err = %v", out, err)
	}
	if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("helper executed the target before failing: %v", statErr)
	}
}

func TestHelperSubprocessPrivilegedCapDropAndIdentity(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root privileges to test capability drop and UID/GID switch")
	}
	const wantUID, wantGID = "65534", "65534"
	cmd := exec.Command(os.Args[0], HelperCommand, wantUID, wantGID, "--", "/bin/cat", "/proc/self/status")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("privileged helper failed: %v\n%s", err, out)
	}
	fields := map[string]string{}
	for line := range strings.Lines(string(out)) {
		if k, v, ok := strings.Cut(line, ":"); ok {
			fields[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	if fields["Uid"] != wantUID+"\t"+wantUID+"\t"+wantUID+"\t"+wantUID {
		t.Fatalf("Uid = %q", fields["Uid"])
	}
	if fields["Gid"] != wantGID+"\t"+wantGID+"\t"+wantGID+"\t"+wantGID {
		t.Fatalf("Gid = %q", fields["Gid"])
	}
	for _, capField := range []string{"CapPrm", "CapEff", "CapAmb"} {
		if v, err := strconv.ParseUint(fields[capField], 16, 64); err != nil || v != 0 {
			t.Fatalf("%s = %q (err=%v), want 0", capField, fields[capField], err)
		}
	}
	bnd, err := strconv.ParseUint(fields["CapBnd"], 16, 64)
	if err != nil {
		t.Fatalf("parse CapBnd %q: %v", fields["CapBnd"], err)
	}
	for _, c := range dropCaps {
		if bnd&(uint64(1)<<uint(c)) != 0 {
			t.Errorf("capability %d still set in CapBnd %016x", c, bnd)
		}
	}
}

func TestNewCommandWithoutCredential(t *testing.T) {
	cmd, err := newCommand("/bin/echo", []string{"hello"}, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Path != "/bin/echo" || !slices.Equal(cmd.Args, []string{"/bin/echo", "hello"}) {
		t.Fatalf("command = %s %q", cmd.Path, cmd.Args)
	}
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setsid || cmd.SysProcAttr.Credential != nil {
		t.Fatalf("SysProcAttr = %+v", cmd.SysProcAttr)
	}
}

func TestRunWithoutCredential(t *testing.T) {
	ctx := context.Background()
	res, err := RunChecked(ctx, RunSpec{Path: "/bin/sh", Args: []string{"-c", "echo ok"}, Env: testEnv, Dir: "/", Timeout: 10 * time.Second})
	if err != nil || strings.TrimSpace(string(res.Stdout)) != "ok" {
		t.Fatalf("Run = %q, %v", res.Stdout, err)
	}
	if res.Command != `/bin/sh -c "echo ok"` {
		t.Fatalf("Command = %q", res.Command)
	}
}
