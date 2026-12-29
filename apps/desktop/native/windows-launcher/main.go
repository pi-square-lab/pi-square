package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const executableName = "pi-square.exe"

var versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$`)

type versionPointer struct {
	Product string `json:"product"`
	Version string `json:"version"`
	Pending bool   `json:"pending"`
}

func ordinaryPath(path string, directory bool) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if directory {
		return info.IsDir()
	}
	return info.Mode().IsRegular()
}

// QA 不信任后台更新仓，也不解析用户引导指针。版本只能由本安装产生。
func launchTarget(installRoot string) string {
	path := filepath.Join(installRoot, "current.json")
	if !ordinaryPath(installRoot, true) || !ordinaryPath(path, false) {
		return ""
	}
	data, err := os.ReadFile(path)
	var pointer versionPointer
	if err != nil || json.Unmarshal(data, &pointer) != nil || pointer.Product != "pi-square" || pointer.Pending ||
		len(pointer.Version) > 64 || !versionPattern.MatchString(pointer.Version) {
		return ""
	}
	versions := filepath.Join(installRoot, "versions")
	version := filepath.Join(versions, pointer.Version)
	target := filepath.Join(version, executableName)
	if !ordinaryPath(versions, true) || !ordinaryPath(version, true) || !ordinaryPath(target, false) {
		return ""
	}
	return target
}

func launchEnvironment(base []string) []string {
	env := make([]string, 0, len(base))
	for _, item := range base {
		key, _, _ := strings.Cut(item, "=")
		key = strings.ToUpper(key)
		if !strings.HasPrefix(key, "TENGEN_") && !strings.HasPrefix(key, "TENGEN2_") {
			env = append(env, item)
		}
	}
	return env
}

func main() {
	launcherPath, err := os.Executable()
	if err != nil || !strings.EqualFold(filepath.Base(launcherPath), executableName) {
		os.Exit(1)
	}
	target := launchTarget(filepath.Dir(launcherPath))
	if target == "" {
		os.Exit(1)
	}
	// Chromium 可能在 JS 引导之前处理这些选项。
	for _, arg := range os.Args[1:] {
		key, _, _ := strings.Cut(strings.ToLower(strings.TrimLeft(arg, "-/")), "=")
		if key == "user-data-dir" || key == "disk-cache-dir" || key == "profile-directory" {
			os.Exit(1)
		}
	}
	command := exec.Command(target, os.Args[1:]...)
	command.Dir = filepath.Dir(target)
	command.Env = launchEnvironment(os.Environ())
	// Launcher is built with -H=windowsgui. SW_HIDE would also hide the first Electron window.
	if err := command.Start(); err != nil {
		os.Exit(1)
	}
	if err := command.Process.Release(); err != nil {
		os.Exit(1)
	}
}
