// Package fsutil provides shared filesystem helpers such as atomic file writes.
package fsutil

import (
	"cmp"
	"os"
	"path/filepath"
)

// AtomicOptions controls optional chmod, chown, temp-file naming, and directory fsync behavior.
type AtomicOptions struct {
	Pattern string      // temp file pattern passed to os.CreateTemp; defaults to ".tmp-*"
	Mode    os.FileMode // non-zero mode to chmod before rename
	Chown   func(path string) error
	SyncDir bool
}

// WriteFileAtomic writes data to a temporary file in filepath.Dir(dst), applies Mode/Chown,
// fsyncs and closes the file, renames it into place, and optionally fsyncs the parent directory.
func WriteFileAtomic(dst string, data []byte, opts AtomicOptions) (retErr error) {
	pattern := opts.Pattern
	if pattern == "" {
		pattern = ".tmp-*"
	}
	dir := filepath.Dir(dst)
	f, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer func() {
		if f != nil {
			_ = f.Close()
		}
		if retErr != nil {
			_ = os.Remove(tmp)
		}
	}()
	if opts.Mode != 0 {
		if err := f.Chmod(opts.Mode); err != nil {
			return err
		}
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	closed := f
	f = nil
	if err := cmp.Or(closed.Sync(), closed.Close()); err != nil {
		return err
	}
	if opts.Chown != nil {
		if err := opts.Chown(tmp); err != nil {
			return err
		}
	}
	if err := os.Rename(tmp, dst); err != nil {
		return err
	}
	if opts.SyncDir {
		d, err := os.Open(dir)
		if err != nil {
			return err
		}
		defer d.Close()
		return d.Sync()
	}
	return nil
}
