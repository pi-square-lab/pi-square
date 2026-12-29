package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"pi-square-im-gateway/internal/config"
	hclocal "pi-square-im-gateway/internal/hostclient/local"
	"pi-square-im-gateway/internal/hostproto"
)

const (
	desktopBinEnv     = "PI_SQUARE_IM_DESKTOP_BIN"
	desktopPackageEnv = "PI_SQUARE_IM_DESKTOP_PACKAGE_DIR"
)

var errDesktopCLI = errors.New("invalid pi-square Desktop CLI binding")

// NDJSON 不能自行指定可执行文件或脚本。只有启动 sidecar 时父进程单独锁定的
// 随包路径、固定的 IM 场景和可选的模型参数可以进入子进程。
func desktopCLI(spec *hostproto.CodingAgentSpec, cwd string) (hclocal.Options, error) {
	bin, pkg := os.Getenv(desktopBinEnv), os.Getenv(desktopPackageEnv)
	var opts hclocal.Options
	if spec == nil || !filepath.IsAbs(bin) || !filepath.IsAbs(pkg) || filepath.Clean(pkg) != pkg || spec.Bin != bin || spec.PackageDir != pkg || !spec.RunAsNode || spec.ServerURL != "" {
		return opts, errDesktopCLI
	}
	entry := filepath.Join(pkg, "dist", "agent-rpc-cli.mjs")
	args := spec.PrefixArgs
	if len(args) < 3 || args[0] != entry || !slices.Equal(args[len(args)-2:], []string{"--scenario", "im-claw"}) {
		return opts, errDesktopCLI
	}
	models := args[1 : len(args)-2]
	if len(models) > 0 {
		if (len(models) != 4 && len(models) != 6) || models[0] != "--provider" || models[2] != "--model" {
			return opts, errDesktopCLI
		}
		if len(models) == 6 && (models[4] != "--thinking" || !slices.Contains([]string{"off", "minimal", "low", "medium", "high", "xhigh"}, models[5])) {
			return opts, errDesktopCLI
		}
		for _, v := range []string{models[1], models[3]} {
			if v == "" || strings.HasPrefix(v, "-") || strings.TrimSpace(v) != v || strings.ContainsAny(v, "\x00\r\n") {
				return opts, errDesktopCLI
			}
		}
	}
	if err := config.RequireExecutable(bin); err != nil {
		return opts, errDesktopCLI
	}
	if err := config.RequireRegularFile(entry); err != nil {
		return opts, errDesktopCLI
	}
	return hclocal.Options{Bin: bin, BinPrefixArgs: slices.Clone(args[:len(args)-2]), EnableHostBridge: true, SessionDir: filepath.Join(cwd, ".pi-square", "sessions"), ExtraEnv: map[string]string{"ELECTRON_RUN_AS_NODE": "1", "PI_SQUARE_PACKAGE_DIR": pkg}}, nil
}

func (s *buildSpec) validateStorage() error {
	root, err := config.GatewayRoot()
	if err != nil {
		return err
	}
	if s.ConversationCwd != filepath.Join(root, "conversation") {
		return errors.New("unexpected pi-square IM conversation root")
	}
	if err := config.ValidateIMSession(filepath.Join(s.ConversationCwd, ".pi-square", "sessions"), ""); err != nil {
		return err
	}
	desktop := filepath.Join(filepath.Dir(root), "desktop-app")
	if s.Wechat != nil {
		if s.WechatStatePath != filepath.Join(desktop, "im-wechat.json") {
			return errors.New("unexpected WeChat state path")
		}
		if err := config.ValidatePath(desktop, s.WechatStatePath, false); err != nil {
			return err
		}
	}
	if s.Whatsapp != nil {
		if s.WhatsappStatePath != filepath.Join(desktop, "im-whatsapp.db") {
			return errors.New("unexpected WhatsApp state path")
		}
		if err := config.ValidateSQLite(desktop, s.WhatsappStatePath); err != nil {
			return err
		}
	}
	if sig := s.Signal; sig != nil {
		dir := filepath.Join(desktop, "im-signal-cli")
		if sig.Endpoint == "" || sig.OwnsConfigDir || sig.ConfigDir != "" {
			if sig.ConfigDir != dir {
				return errors.New("unexpected Signal config path")
			}
			if err := config.ValidatePath(desktop, dir, true); err != nil {
				return err
			}
		}
		if sig.AttachmentsDir != "" {
			if err := config.ValidatePath(dir, sig.AttachmentsDir, true); err != nil {
				return err
			}
		}
	}
	if im := s.IMessage; im != nil && im.DBPath != "" {
		return config.RequireRegularFile(im.DBPath)
	}
	return nil
}
