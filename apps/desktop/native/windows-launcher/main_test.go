package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeExecutable(t *testing.T, root string, version string) string {
	t.Helper()
	target := executableForVersion(root, version)
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	return target
}

func TestCoexistLauncherIgnoresProductionPointers(t *testing.T) {
	install := t.TempDir()
	local := t.TempDir()
	production := filepath.Join(local, "Tengen")
	writeExecutable(t, production, "1.0.0")
	pointer := filepath.Join(production, "current.json")
	writePointer(pointer, versionPointer{Version: "2.0.0", PreviousVersion: "1.0.0", Pending: true})
	before, err := os.ReadFile(pointer)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("LOCALAPPDATA", local)
	t.Setenv("TENGEN_BOOTSTRAP_CONFIG_DIR", production)
	previous := executableName
	executableName = "tengen2.exe"
	t.Cleanup(func() { executableName = previous })
	want := writeExecutable(t, install, "0.1.14")
	writePointer(filepath.Join(install, "current.json"), versionPointer{Version: "0.1.14"})
	if got := launchTarget(install); got != want {
		t.Fatalf("expected bundled target %s, got %s", want, got)
	}
	after, err := os.ReadFile(pointer)
	if err != nil || string(before) != string(after) {
		t.Fatal("production pointer changed")
	}
}

func TestResolveLaunchTargetUsesActiveLocalVersion(t *testing.T) {
	installRoot := t.TempDir()
	localRoot := t.TempDir()
	writeExecutable(t, installRoot, "1.0.0")
	localTarget := writeExecutable(t, localRoot, "1.1.0")
	writePointer(filepath.Join(installRoot, "current.json"), versionPointer{Version: "1.0.0"})
	writePointer(filepath.Join(localRoot, "current.json"), versionPointer{Version: "1.1.0"})

	if target := resolveLaunchTarget(installRoot, localRoot); target != localTarget {
		t.Fatalf("expected %s, got %s", localTarget, target)
	}
}

func TestResolveLaunchTargetRollsBackPendingVersion(t *testing.T) {
	installRoot := t.TempDir()
	localRoot := t.TempDir()
	writeExecutable(t, installRoot, "1.0.0")
	previousTarget := writeExecutable(t, localRoot, "1.1.0")
	writeExecutable(t, localRoot, "1.2.0")
	writePointer(filepath.Join(installRoot, "current.json"), versionPointer{Version: "1.0.0"})
	writePointer(filepath.Join(localRoot, "current.json"), versionPointer{
		Version:         "1.2.0",
		PreviousVersion: "1.1.0",
		Pending:         true,
	})

	if target := resolveLaunchTarget(installRoot, localRoot); target != previousTarget {
		t.Fatalf("expected %s, got %s", previousTarget, target)
	}
}

func TestResolveLaunchTargetFallsBackToBundledVersion(t *testing.T) {
	installRoot := t.TempDir()
	localRoot := t.TempDir()
	bundledTarget := writeExecutable(t, installRoot, "1.0.0")
	writePointer(filepath.Join(installRoot, "current.json"), versionPointer{Version: "1.0.0"})
	writePointer(filepath.Join(localRoot, "current.json"), versionPointer{
		Version:         "1.1.0",
		PreviousVersion: "1.0.0",
		Pending:         true,
	})

	if target := resolveLaunchTarget(installRoot, localRoot); target != bundledTarget {
		t.Fatalf("expected %s, got %s", bundledTarget, target)
	}
}

func TestResolveLaunchTargetPrefersConfiguredStoreRootFromBootstrapPointer(t *testing.T) {
	installRoot := t.TempDir()
	localRoot := t.TempDir()
	customHome := t.TempDir()
	configBase := t.TempDir()

	customStoreRoot := filepath.Join(customHome, "updates", "store")
	writeExecutable(t, installRoot, "1.0.0")
	writeExecutable(t, localRoot, "1.1.0")
	customTarget := writeExecutable(t, customStoreRoot, "1.2.0")

	writePointer(filepath.Join(installRoot, "current.json"), versionPointer{Version: "1.0.0"})
	writePointer(filepath.Join(localRoot, "current.json"), versionPointer{Version: "1.1.0"})
	writePointer(filepath.Join(customStoreRoot, "current.json"), versionPointer{Version: "1.2.0"})

	pointerDir := filepath.Join(configBase, "Tengen")
	if err := os.MkdirAll(pointerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pointerJSON := `{"schemaVersion":1,"tengenHome":` + `"` + filepath.ToSlash(customHome) + `"` + `,"updateDirsFollowHome":true}`
	if err := os.WriteFile(filepath.Join(pointerDir, "home-pointer.json"), []byte(pointerJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	resolvedStore := resolveStoreRootFromBootstrapDir(pointerDir)
	if filepath.Clean(resolvedStore) != filepath.Clean(customStoreRoot) {
		t.Fatalf("expected store root %s, got %s", customStoreRoot, resolvedStore)
	}
	if target := resolveLaunchTarget(installRoot, localRoot, resolvedStore); target != customTarget {
		t.Fatalf("expected %s, got %s", customTarget, target)
	}
}
