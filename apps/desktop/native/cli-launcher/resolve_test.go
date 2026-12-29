package main

import (
	"errors"
	"path/filepath"
	"slices"
	"testing"
)

type fakeMachine struct {
	files map[string]string
	env   map[string]string
}

func (m fakeMachine) host(goos string, self string) host {
	return host{
		goos:   goos,
		self:   self,
		getenv: func(key string) string { return m.env[key] },
		isFile: func(path string) bool {
			_, ok := m.files[filepath.Clean(path)]
			return ok
		},
		readFile: func(path string) ([]byte, error) {
			content, ok := m.files[filepath.Clean(path)]
			if !ok {
				return nil, errors.New("unexpected path")
			}
			return []byte(content), nil
		},
	}
}

func p(parts ...string) string { return filepath.Join(parts...) }

func windowsInstall(root string) map[string]string {
	resources := p(root, "versions", "0.6.53", "resources")
	return map[string]string{
		p(resources, "cli-app", "bin", "win32-x64", "pi-square.exe"): "",
		p(resources, "coding-agent", "dist", "pi-square-cli.mjs"):    "",
		p(root, "versions", "0.6.53", "pi-square.exe"):               "",
		p(root, "pi-square.exe"):                                     "stable launcher, not Electron",
	}
}

func TestResolvesThePackagedLayoutFromTheLauncherItself(t *testing.T) {
	root := p("C:", "Program Files", "pi-square")
	machine := fakeMachine{files: windowsInstall(root)}
	resources := p(root, "versions", "0.6.53", "resources")
	plan, err := resolveLaunchPlan(machine.host("windows", p(resources, "cli-app", "bin", "win32-x64", "pi-square.exe")))
	if err != nil {
		t.Fatal(err)
	}
	want := launchPlan{
		electron:   p(root, "versions", "0.6.53", "pi-square.exe"),
		entry:      p(resources, "coding-agent", "dist", "pi-square-cli.mjs"),
		packageDir: p(resources, "coding-agent"),
	}
	if plan != want {
		t.Fatalf("plan = %#v, want %#v", plan, want)
	}
}

func TestDerivesTheElectronExecutablePerPlatform(t *testing.T) {
	cases := map[string]struct{ resources, electron string }{
		"darwin":  {p("/Applications", "pi-square.app", "Contents", "Resources"), p("/Applications", "pi-square.app", "Contents", "MacOS", "pi-square")},
		"linux":   {p("/opt", "pi-square", "resources"), p("/opt", "pi-square", "pi-square")},
		"windows": {p("C:", "pi-square", "resources"), p("C:", "pi-square", "pi-square.exe")},
	}
	for goos, layout := range cases {
		if got := electronForResources(goos, layout.resources); got != layout.electron {
			t.Errorf("%s: electron = %s, want %s", goos, got, layout.electron)
		}
	}
}

func TestCopiedLauncherFollowsTheOriginalAdvertisedByDesktop(t *testing.T) {
	root := p("C:", "pi-square")
	original := p(root, "versions", "0.6.53", "resources", "cli-app", "bin", "win32-x64", "pi-square.exe")
	copied := p("C:", "Users", "me", ".pi-square", "agent", "bin", "pi-square.exe")

	viaEnv := fakeMachine{files: windowsInstall(root), env: map[string]string{"PI_SQUARE_CLI_APP_PATH": original}}
	plan, err := resolveLaunchPlan(viaEnv.host("windows", copied))
	if err != nil || plan.electron != p(root, "versions", "0.6.53", "pi-square.exe") {
		t.Fatalf("env fallback: plan=%#v err=%v", plan, err)
	}

	// A Windows copy finds only the adjacent product-specific target record.
	files := windowsInstall(root)
	files[copied+".target"] = original
	viaConfig := fakeMachine{files: files}
	plan, err = resolveLaunchPlan(viaConfig.host("windows", copied))
	if err != nil || plan.entry != p(root, "versions", "0.6.53", "resources", "coding-agent", "dist", "pi-square-cli.mjs") {
		t.Fatalf("target fallback: plan=%#v err=%v", plan, err)
	}
}

func TestRefusesMissingElectronAndDoesNotProbeHome(t *testing.T) {
	root := p("C:", "pi-square")
	files := windowsInstall(root)
	delete(files, p(root, "versions", "0.6.53", "pi-square.exe"))
	machine := fakeMachine{files: files, env: map[string]string{"PI_SQUARE_DESKTOP_EXE": p(root, "pi-square.exe")}}
	h := machine.host("windows", p(root, "versions", "0.6.53", "resources", "cli-app", "bin", "win32-x64", "pi-square.exe"))
	h.readFile = func(path string) ([]byte, error) { t.Fatalf("unexpected config access: %s", path); return nil, nil }
	if _, err := resolveLaunchPlan(h); !errors.Is(err, errNotFound) {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestReportsAMissingAppInsteadOfGuessing(t *testing.T) {
	machine := fakeMachine{files: map[string]string{}}
	_, err := resolveLaunchPlan(machine.host("linux", p("/usr", "local", "bin", "pi-square")))
	if !errors.Is(err, errNotFound) {
		t.Fatalf("err = %v, want errNotFound", err)
	}
}

func TestChildEnvironmentRunsElectronAsNode(t *testing.T) {
	plan := launchPlan{packageDir: p("/opt", "pi-square", "resources", "coding-agent")}
	env := childEnvironment([]string{"PATH=/bin", "TENGEN_HOME=ignored", "ELECTRON_RUN_AS_NODE=", "TERM=xterm"}, plan)
	want := []string{"PATH=/bin", "TERM=xterm", "ELECTRON_RUN_AS_NODE=1", "PI_SQUARE_PACKAGE_DIR=" + plan.packageDir}
	if !slices.Equal(env, want) {
		t.Fatalf("env = %q, want %q", env, want)
	}

	explicit := childEnvironment([]string{"PI_SQUARE_PACKAGE_DIR=/custom"}, plan)
	if !slices.Equal(explicit, []string{"ELECTRON_RUN_AS_NODE=1", "PI_SQUARE_PACKAGE_DIR=" + plan.packageDir}) {
		t.Fatalf("unexpected package override: %q", explicit)
	}
}
