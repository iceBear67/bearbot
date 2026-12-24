package fsutil

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteFileAtomicSuccessOptions(t *testing.T) {
	dir := t.TempDir()
	dst := filepath.Join(dir, "config.json")

	var chownedPath string
	err := WriteFileAtomic(dst, []byte("v1\n"), AtomicOptions{
		Pattern: ".custom-*",
		Mode:    0o600,
		SyncDir: true,
		Chown: func(path string) error {
			chownedPath = path
			if !strings.HasPrefix(filepath.Base(path), ".custom-") {
				t.Errorf("temp file %q does not match custom pattern", path)
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("WriteFileAtomic: %v", err)
	}
	if chownedPath == "" {
		t.Fatal("Chown callback was not invoked")
	}
	data, err := os.ReadFile(dst)
	if err != nil || string(data) != "v1\n" {
		t.Fatalf("content = %q, %v", data, err)
	}
	info, err := os.Stat(dst)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, %v; want 0600", info.Mode().Perm(), err)
	}

	// Default pattern overwrite preserves atomic replacement.
	var defaultTmp string
	if err := WriteFileAtomic(dst, []byte("v2\n"), AtomicOptions{
		Chown: func(path string) error {
			defaultTmp = path
			return nil
		},
	}); err != nil {
		t.Fatalf("overwrite: %v", err)
	}
	if !strings.HasPrefix(filepath.Base(defaultTmp), ".tmp-") {
		t.Fatalf("default temp file = %q, want .tmp-*", defaultTmp)
	}
	data, err = os.ReadFile(dst)
	if err != nil || string(data) != "v2\n" {
		t.Fatalf("overwritten content = %q, %v", data, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "config.json" {
		t.Fatalf("unexpected files left in dir: %v %v", entries, err)
	}
}

func TestWriteFileAtomicCleansUpOnChownAndRenameErrors(t *testing.T) {
	t.Run("chown failure keeps original intact and removes temp file", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "state.json")
		if err := os.WriteFile(dst, []byte("original\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		chownErr := errors.New("chown denied")
		var tmpPath string
		err := WriteFileAtomic(dst, []byte("corrupted\n"), AtomicOptions{
			Mode: 0o600,
			Chown: func(path string) error {
				tmpPath = path
				return chownErr
			},
		})
		if !errors.Is(err, chownErr) {
			t.Fatalf("err = %v, want %v", err, chownErr)
		}
		if _, statErr := os.Stat(tmpPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("temp file %s was not removed: %v", tmpPath, statErr)
		}
		data, err := os.ReadFile(dst)
		if err != nil || string(data) != "original\n" {
			t.Fatalf("original file changed: %q %v", data, err)
		}
	})

	t.Run("rename failure removes temp file", func(t *testing.T) {
		dir := t.TempDir()
		// Rename of regular file over a directory fails with EISDIR.
		dstDir := filepath.Join(dir, "existing-dir")
		if err := os.Mkdir(dstDir, 0o755); err != nil {
			t.Fatal(err)
		}
		err := WriteFileAtomic(dstDir, []byte("data\n"), AtomicOptions{Mode: 0o600})
		if err == nil {
			t.Fatal("WriteFileAtomic succeeded over existing directory")
		}
		entries, rerr := os.ReadDir(dir)
		if rerr != nil || len(entries) != 1 || entries[0].Name() != "existing-dir" {
			t.Fatalf("temp file leaked after rename error: %v %v", entries, rerr)
		}
	})
}
