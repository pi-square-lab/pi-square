package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// 只透传不指定文件、安装位置或升级行为的开关；不能靠枚举已知旧参数来拦截新旁路。
func validInstallerArgs(args []string) bool {
	for _, arg := range args {
		switch strings.ToUpper(arg) {
		case "/HELP", "/?", "/LANG=ENGLISH", "/LANG=CHINESESIMPLIFIED",
			"/SILENT", "/VERYSILENT", "/SP-", "/SUPPRESSMSGBOXES", "/NORESTART",
			"/NOCLOSEAPPLICATIONS", "/NORESTARTAPPLICATIONS", "/NOICONS":
		default:
			return false
		}
	}
	return true
}

// 仅对路径分量做拒绝匹配，不查询旧产品在本机是否存在。短文件名可能绕过名称判断。
var retiredPath = regexp.MustCompile(`(?i)^\.?tengen2?(?:data)?(?:[ ._-]|$)|~[0-9]+(?:\.|$)`)

// 先按原始路径拒绝旧产品及短名，再从父级开始检查，不跟随链接探测其他目录。
func safeInstallerPath(path string, directory bool) bool {
	volume := filepath.VolumeName(path)
	if !filepath.IsAbs(path) || (volume != "" && (len(volume) != 2 || volume[1] != ':')) {
		return false
	}
	parts := strings.Split(strings.Trim(filepath.ToSlash(path[len(volume):]), "/"), "/")
	for _, part := range parts {
		if part == "" || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") ||
			strings.Contains(part, ":") || retiredPath.MatchString(part) {
			return false
		}
	}
	current := volume + string(filepath.Separator)
	for i, part := range parts {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil {
			return false
		}
		if !directory && i == len(parts)-1 {
			return info.Mode().IsRegular()
		}
		if info.Mode().Type() != os.ModeDir {
			return false
		}
	}
	return true
}

func runInstaller(outerExePath string, args []string, run func(*exec.Cmd) error) int {
	if appID != qaAppID || !validInstallerArgs(args) {
		return 2
	}
	temp := os.TempDir()
	if !safeInstallerPath(outerExePath, false) || !safeInstallerPath(temp, true) {
		return 2
	}
	tempDir, err := os.MkdirTemp(temp, "pi-square-setup-*")
	if err != nil {
		return 1
	}
	defer os.RemoveAll(tempDir)
	innerPath := filepath.Join(tempDir, "pi-square-inno-setup.exe")
	if err := ExtractPayload(outerExePath, innerPath, nil); err != nil {
		return 1
	}
	cmd := exec.Command(innerPath, args...)
	cmd.Dir = tempDir
	if err := run(cmd); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		return 1
	}
	return 0
}

func main() {
	outerExePath, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	os.Exit(runInstaller(outerExePath, os.Args[1:], (*exec.Cmd).Run))
}
