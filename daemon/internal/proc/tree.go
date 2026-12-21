package proc

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

type Entry struct {
	PID, PPID int
	StartTime uint64
	State     byte
}

func ReadEntry(pid int) (Entry, error) {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return Entry{}, fmt.Errorf("process %d: %w", pid, os.ErrNotExist)
		}
		return Entry{}, err
	}
	end := bytes.LastIndexByte(data, ')')
	var fields [][]byte
	if end >= 0 && end+2 <= len(data) {
		fields = bytes.Fields(data[end+2:])
	}
	if len(fields) < 20 {
		return Entry{}, fmt.Errorf("unexpected /proc/%d/stat content %q", pid, data)
	}
	ppid, err := strconv.Atoi(string(fields[1]))
	if err != nil {
		return Entry{}, fmt.Errorf("parse ppid in /proc/%d/stat: %w", pid, err)
	}
	start, err := strconv.ParseUint(string(fields[19]), 10, 64)
	if err != nil {
		return Entry{}, fmt.Errorf("parse starttime in /proc/%d/stat: %w", pid, err)
	}
	return Entry{PID: pid, PPID: ppid, StartTime: start, State: fields[0][0]}, nil
}

func Snapshot() ([]Entry, error) {
	dir, err := os.Open("/proc")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0, len(names))
	for _, name := range names {
		pid, err := strconv.Atoi(name)
		if err != nil {
			continue
		}
		e, err := ReadEntry(pid)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		entries = append(entries, e)
	}
	return entries, nil
}

func CollectTree(root int) ([]Entry, error) {
	all, err := Snapshot()
	if err != nil {
		return nil, err
	}
	children := make(map[int][]Entry)
	var tree []Entry
	for _, e := range all {
		if e.PID == root {
			tree = append(tree, e)
		}
		children[e.PPID] = append(children[e.PPID], e)
	}
	if len(tree) == 0 {
		return nil, nil
	}
	seen := map[int]bool{root: true}
	for i := 0; i < len(tree); i++ {
		for _, c := range children[tree[i].PID] {
			if !seen[c.PID] {
				seen[c.PID] = true
				tree = append(tree, c)
			}
		}
	}
	return tree, nil
}

func (e Entry) Alive() (bool, error) {
	cur, err := ReadEntry(e.PID)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return cur.StartTime == e.StartTime && cur.State != 'Z', nil
}

func (e Entry) Signal(sig syscall.Signal) error {
	fd, err := unix.PidfdOpen(e.PID, 0)
	if errors.Is(err, unix.ESRCH) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("pidfd_open %d: %w", e.PID, err)
	}
	defer unix.Close(fd)
	cur, err := ReadEntry(e.PID)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || cur.StartTime != e.StartTime {
		return err
	}
	if err := unix.PidfdSendSignal(fd, sig, nil, 0); err != nil && !errors.Is(err, unix.ESRCH) {
		return fmt.Errorf("signal %v to %d: %w", sig, e.PID, err)
	}
	return nil
}

func KillAll(entries []Entry) error {
	var errs []error
	for _, e := range entries {
		if err := e.Signal(syscall.SIGKILL); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func mergeEntries(lists ...[]Entry) []Entry {
	var out []Entry
	for _, l := range lists {
		for _, e := range l {
			if !slices.ContainsFunc(out, func(o Entry) bool { return o.PID == e.PID && o.StartTime == e.StartTime }) {
				out = append(out, e)
			}
		}
	}
	return out
}
