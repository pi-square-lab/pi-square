//go:build !windows

package config

import (
	"fmt"
	"os"
	"syscall"
)

func storageIdentity(f *os.File) (string, string, bool, error) {
	info, err := f.Stat()
	if err != nil {
		return "", "", false, err
	}
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprint(stat.Dev), fmt.Sprint(stat.Ino), stat.Nlink == 1, nil
}
