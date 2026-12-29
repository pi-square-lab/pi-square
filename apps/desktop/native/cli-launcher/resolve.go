package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Packaged layout (see apps/desktop/scripts/prepare-pack.js):
//
//	<Resources>/cli-app/bin/<platform>-<arch>/pi-square[.exe]   this launcher
//	<Resources>/coding-agent/dist/pi-square-cli.mjs             the bundled CLI
//	<Resources>/../pi-square[.exe] or <Resources>/../MacOS/pi-square the Electron executable
//
// The launcher runs the bundled CLI with Electron's embedded Node
// (ELECTRON_RUN_AS_NODE=1), so the package does not carry a second
// JavaScript runtime.
const (
	cliEntryRelative   = "coding-agent/dist/pi-square-cli.mjs"
	packageDirRelative = "coding-agent"
	productName        = "pi-square"
)

// host is everything the resolution reads from the machine; tests replace it.
type host struct {
	goos     string
	self     string
	getenv   func(string) string
	isFile   func(string) bool
	readFile func(string) ([]byte, error)
}

type launchPlan struct {
	electron   string
	entry      string
	packageDir string
}

var errNotFound = errors.New("cannot locate the pi-square desktop app; open pi-square once and retry")

// resourcesDirForLauncher maps <Resources>/cli-app/bin/<tag>/pi-square to <Resources>.
func resourcesDirForLauncher(launcher string) string {
	dir := filepath.Dir(launcher)
	for i := 0; i < 3; i++ {
		dir = filepath.Dir(dir)
	}
	return dir
}

func electronForResources(goos string, resources string) string {
	appDir := filepath.Dir(resources)
	switch goos {
	case "darwin":
		return filepath.Join(appDir, "MacOS", productName)
	case "windows":
		return filepath.Join(appDir, productName+".exe")
	default:
		return filepath.Join(appDir, productName)
	}
}

// resolveLaunchPlan picks the first launcher location whose layout contains the
// bundled CLI. The launcher's own location wins; copies (~/.pi-square/agent/bin/pi-square.exe,
// sandbox shim directories) fall back to the original location Desktop advertises.
func resolveLaunchPlan(h host) (launchPlan, error) {
	// Only use the bundled location or an explicit path supplied by this Desktop.
	candidates := []string{h.self, h.getenv("PI_SQUARE_CLI_APP_PATH")}
	if h.goos == "windows" && strings.EqualFold(filepath.Base(h.self), "pi-square.exe") &&
		strings.EqualFold(filepath.Base(filepath.Dir(h.self)), "bin") && h.readFile != nil {
		// The Windows shim is a copy; do not resolve a home or open desktop-config.json here.
		if data, err := h.readFile(h.self + ".target"); err == nil {
			candidates = append(candidates, strings.TrimSpace(string(data)))
		}
	}
	for _, launcher := range candidates {
		if launcher == "" || !strings.EqualFold(filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(launcher)))), "cli-app") {
			continue
		}
		if !strings.EqualFold(filepath.Base(launcher), "pi-square.exe") && filepath.Base(launcher) != "pi-square" {
			continue
		}
		resources := resourcesDirForLauncher(launcher)
		entry := filepath.Join(resources, filepath.FromSlash(cliEntryRelative))
		if !h.isFile(entry) {
			continue
		}
		electron := electronForResources(h.goos, resources)
		if !h.isFile(electron) {
			continue
		}
		return launchPlan{
			electron:   electron,
			entry:      entry,
			packageDir: filepath.Join(resources, filepath.FromSlash(packageDirRelative)),
		}, nil
	}
	return launchPlan{}, errNotFound
}

// Never pass another product's environment on to the bundled CLI.
func cleanEnvironment(base []string) []string {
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

func childEnvironment(base []string, plan launchPlan) []string {
	env := make([]string, 0, len(base)+2)
	for _, entry := range cleanEnvironment(base) {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, "ELECTRON_RUN_AS_NODE") || strings.EqualFold(key, "PI_SQUARE_PACKAGE_DIR") {
			continue
		}
		env = append(env, entry)
	}
	return append(env, "ELECTRON_RUN_AS_NODE=1", "PI_SQUARE_PACKAGE_DIR="+plan.packageDir)
}

func defaultHost(goos string) host {
	self, err := os.Executable()
	if err == nil {
		if resolved, resolveErr := filepath.EvalSymlinks(self); resolveErr == nil {
			self = resolved
		}
	}
	return host{
		goos:   goos,
		self:   self,
		getenv: os.Getenv,
		isFile: func(path string) bool {
			info, statErr := os.Lstat(path)
			return statErr == nil && info.Mode().IsRegular()
		},
		readFile: func(path string) ([]byte, error) {
			info, err := os.Lstat(path)
			if err != nil || !info.Mode().IsRegular() || info.Size() > 32768 {
				return nil, errNotFound
			}
			return os.ReadFile(path)
		},
	}
}
