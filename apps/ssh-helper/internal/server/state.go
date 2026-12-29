package server

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// 只在空目录登记；重开时先核验本产品标记，再允许枚举 tasks。标记绑定物理根，
// 复制的记录、旧目录和链接均不能授权当前 helper 接管进程或读取命令输出。
func prepareState(root string, create bool) error {
	if err := checkStatePath(root); err != nil {
		return err
	}
	if create {
		if err := os.MkdirAll(root, 0o700); err != nil {
			return err
		}
	}
	info, err := os.Lstat(root)
	if err != nil {
		return err
	}
	if !info.IsDir() || !private(info) {
		return fs.ErrInvalid
	}
	stat := info.Sys().(*syscall.Stat_t)
	marker := filepath.Join(root, fmt.Sprintf(".pi-square-helper-v1-%d-%d", stat.Dev, stat.Ino))
	if _, err := os.Lstat(marker); create && errors.Is(err, fs.ErrNotExist) {
		dir, err := os.Open(root)
		if err != nil {
			return err
		}
		_, err = dir.Readdirnames(1)
		dir.Close()
		if errors.Is(err, io.EOF) {
			// 两个 helper 同时启动只能创建同一个标记，绝不覆盖已有内容。
			if err := os.Mkdir(marker, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
		} else if err != nil {
			return err
		}
	}
	owner, err := os.Lstat(marker)
	if err != nil || !owner.IsDir() || !private(owner) {
		return fs.ErrInvalid
	}
	return checkTaskPath(filepath.Join(root, "tasks"), true)
}

func private(info fs.FileInfo) bool {
	stat := info.Sys().(*syscall.Stat_t)
	return stat.Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0o077 == 0
}

func checkTaskPath(path string, directory bool) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !private(info) || info.IsDir() != directory {
		return fs.ErrInvalid
	}
	if !directory && (!info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1) {
		return fs.ErrInvalid
	}
	return nil
}

func checkTaskFiles(dir string) error {
	if err := checkPath(dir, false); err != nil {
		return err
	}
	if err := checkTaskPath(dir, true); err != nil {
		return err
	}
	for _, name := range []string{"meta.json", "output.log", "exit", "exit.tmp"} {
		if err := checkTaskPath(filepath.Join(dir, name), false); err != nil {
			return err
		}
	}
	return nil
}
