package server

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"pi-square-ssh-helper/internal/protocol"
)

// 与宿主存储边界一致。先检查原始分段，不能以 Clean 抹掉旧目录名。
var foreignRoot = regexp.MustCompile(`(?i)^\.?tengen2?(?:data)?(?:[._-]|$)`)

func foreignPath(path string) bool {
	for part := range strings.SplitSeq(filepath.ToSlash(path), "/") {
		if foreignRoot.MatchString(part) {
			return true
		}
	}
	return false
}

// ResolveStateDir 不读取其他产品的根设置，独立于本地二进制选择与协议版本。
func ResolveStateDir() (string, error) {
	root := os.Getenv("PI_SQUARE_HELPER_STATE_DIR")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if err := checkStatePath(home); err != nil {
			return "", err
		}
		root = filepath.Join(home, ".cache", "pi-square", "helper", "state")
	}
	if err := checkStatePath(root); err != nil {
		return "", err
	}
	return root, nil
}

func checkStatePath(root string) error {
	if root != filepath.Clean(root) || filepath.Dir(root) == root {
		return fs.ErrInvalid
	}
	return checkPath(root, false)
}

// 工作区允许普通链接，但在跟随每一跳前检查目标；状态目录不接受链接。
// 按实际解析顺序处理 ..，以免在遇到链接前先折叠了路径。
func checkPath(path string, allowLinks bool) error {
	if !filepath.IsAbs(path) || foreignPath(path) || strings.Contains("/"+filepath.ToSlash(path)+"/", "/../") {
		return fs.ErrInvalid
	}
	root := filepath.VolumeName(path) + string(filepath.Separator)
	current := root
	remaining := strings.TrimPrefix(path, root)
	links := 0
	for remaining != "" {
		var part string
		part, remaining, _ = strings.Cut(remaining, string(filepath.Separator))
		switch part {
		case "", ".":
			continue
		case "..":
			current = filepath.Dir(current)
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if errors.Is(err, fs.ErrNotExist) {
			// mkdir -p 可能补齐缺少的前缀，后面的 .. 仍须检查。
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink == 0 {
			continue
		}
		links++
		if !allowLinks || links > 40 {
			return fs.ErrInvalid
		}
		target, err := os.Readlink(current)
		if err != nil || foreignPath(target) {
			return fs.ErrInvalid
		}
		current = filepath.Dir(current)
		if filepath.IsAbs(target) {
			current = filepath.VolumeName(target) + string(filepath.Separator)
			target = strings.TrimPrefix(target, current)
		}
		remaining = target + string(filepath.Separator) + remaining
	}
	return nil
}

// 目录整体删除或移动不能绕过旧根的直接访问限制。WalkDir 不跟随子链接。
func checkRemovableTree(path string) *protocol.Error {
	if filepath.Dir(filepath.Clean(path)) == filepath.Clean(path) {
		return protocol.Errorf(protocol.CodeInvalid, "cannot modify filesystem root")
	}
	err := filepath.WalkDir(path, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if foreignRoot.MatchString(entry.Name()) {
			return fs.ErrInvalid
		}
		return nil
	})
	if errors.Is(err, fs.ErrInvalid) {
		return protocol.Errorf(protocol.CodeInvalid, "directory contains reserved data")
	}
	if errors.Is(err, fs.ErrNotExist) {
		// 缺少目标本身时保留幂等删除；扫描中子项消失不能放过尚未检查的其余子树。
		if _, statErr := os.Lstat(path); errors.Is(statErr, fs.ErrNotExist) {
			return nil
		}
	}
	if err != nil {
		return mapFsError(err)
	}
	return nil
}

func requireAbsolute(path string) *protocol.Error {
	if err := checkPath(path, true); err != nil {
		if errors.Is(err, fs.ErrInvalid) {
			return protocol.Errorf(protocol.CodeInvalid, "invalid or reserved workspace path")
		}
		return mapFsError(err)
	}
	return nil
}

// 终端和后台任务共享登录环境，但不把旧产品配置、凭据和 helper 状态覆盖传给子进程。
func childEnvironment(overrides map[string]string, term string) []string {
	env := make(map[string]string)
	for _, entry := range os.Environ() {
		if key, value, found := strings.Cut(entry, "="); found {
			env[key] = value
		}
	}
	if term != "" {
		env["TERM"] = term
		env["COLORTERM"] = "truecolor"
	}
	for key, value := range overrides {
		if key != "" && !strings.Contains(key, "=") {
			env[key] = value
		}
	}
	result := make([]string, 0, len(env))
	for key, value := range env {
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "TENGEN_") || strings.HasPrefix(upper, "TENGEN2_") || upper == "PI_SQUARE_HELPER_STATE_DIR" {
			continue
		}
		if (strings.HasPrefix(upper, "PI_SQUARE_") || upper == "HOME" || upper == "SHELL") && foreignPath(value) {
			continue
		}
		result = append(result, key+"="+value)
	}
	return result
}
