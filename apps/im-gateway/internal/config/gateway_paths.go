package config

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var familyName = regexp.MustCompile(`^[a-f0-9]{64}\.pi$`)

// CLI 还会核验族标记、库内 owner 和模型绑定；这里只做子进程启动前的门禁。
func ValidateIMSession(directory, path string) error {
	if err := checkPath(directory, true, false); err != nil {
		return err
	}
	if path == "" {
		return nil
	}
	parent := filepath.Dir(path)
	if filepath.Dir(parent) != directory || !familyName.MatchString(filepath.Base(parent)) || path != filepath.Join(parent, "session.sqlite") {
		return errors.New("invalid pi-square IM session")
	}
	for _, file := range []string{filepath.Join(directory, ".pi-square-root"), filepath.Join(parent, "format.json"), filepath.Join(parent, "writer.lock"), path} {
		if err := ValidatePath(directory, file, false); err != nil {
			return err
		}
		if _, err := os.Lstat(file); err != nil {
			return errors.New("missing pi-square IM session ownership")
		}
	}
	return ValidateSQLite(directory, path)
}

func ValidateSQLite(root, path string) error {
	if strings.ContainsAny(path, "?#%") {
		return errStorage
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if err := ValidatePath(root, path+suffix, false); err != nil {
			return err
		}
	}
	return nil
}

func validateGatewayPaths(cfg *Config, root string) error {
	if cfg.HostClient.CodingAgentBin != "" && cfg.HostClient.CodingAgentBin != "pi-square" {
		return errors.New("hostClient.codingAgentBin must be pi-square")
	}
	if cfg.Paths.ConversationCwd != filepath.Join(root, "conversation") {
		return errStorage
	}
	for _, p := range []string{cfg.Paths.State, cfg.Paths.WechatState, cfg.Logging.File, filepath.Join(filepath.Dir(cfg.Paths.State), "im-gateway.pid")} {
		if p != "" {
			if err := ValidatePath(root, p, false); err != nil {
				return err
			}
		}
	}
	if err := ValidateSQLite(root, cfg.Paths.WhatsappState); err != nil {
		return err
	}
	for _, p := range []string{cfg.Paths.ConversationCwd, cfg.Paths.LogsDir} {
		if err := ValidatePath(root, p, true); err != nil {
			return err
		}
	}
	if cfg.Transport.Name == TransportSignal {
		if cfg.Transport.Signal == nil {
			cfg.Transport.Signal = &SignalConfig{}
		}
		s := cfg.Transport.Signal
		if s.Endpoint == "" && s.ConfigDir == "" {
			s.ConfigDir = filepath.Join(root, "signal-cli")
		}
		for _, p := range []string{s.ConfigDir, s.AttachmentsDir} {
			if p != "" {
				if err := ValidatePath(root, p, true); err != nil {
					return err
				}
			}
		}
	}
	if s := cfg.Transport.IMessage; s != nil && s.DBPath != "" {
		if err := checkPath(s.DBPath, false, false); err != nil {
			return err
		}
	}
	return ValidateIMSession(filepath.Join(cfg.Paths.ConversationCwd, ".pi-square", "sessions"), "")
}

// RequireRegularFile 检查所有父目录和最终文件；随包脚本与数据文件必须单链接。
func RequireRegularFile(path string) error {
	if err := checkPath(path, false, false); err != nil {
		return err
	}
	_, err := os.Lstat(path)
	return err
}

// Electron 的二进制可经包管理器硬链接安装，但不得经过别名目录或符号链接。
func RequireExecutable(path string) error {
	if clean, err := cleanStoragePath(path); err != nil || clean != path {
		return errStorage
	}
	if err := checkPath(filepath.Dir(path), true, false); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errStorage
	}
	return nil
}

func readGatewayFile(path string) ([]byte, error) {
	file, err := checkedOpen(path, false)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(file)
}
