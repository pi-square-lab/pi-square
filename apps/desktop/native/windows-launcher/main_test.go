package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func stage(t *testing.T, root, version string, pointer string) string {
	t.Helper()
	target := filepath.Join(root, "versions", version, "pi-square.exe")
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "current.json"), []byte(pointer), 0o644); err != nil {
		t.Fatal(err)
	}
	return target
}

func TestLauncherIgnoresExternalStores(t *testing.T) {
	install := t.TempDir()
	local := t.TempDir()
	t.Setenv("LOCALAPPDATA", local)
	t.Setenv("TENGEN_BOOTSTRAP_CONFIG_DIR", local)
	for _, product := range []string{"Tengen", "tengen2", "pi-square"} {
		stage(t, filepath.Join(local, product), "9.0.0", `{"product":"pi-square","version":"9.0.0"}`)
	}
	if got := launchTarget(install); got != "" {
		t.Fatalf("unexpected fallback to %s", got)
	}
	for _, version := range []string{"0.1.14", "0.1.15-beta.1"} {
		want := stage(t, install, version, `{"product":"pi-square","version":"`+version+`"}`)
		if got := launchTarget(install); got != want {
			t.Fatalf("expected bundled target %s, got %s", want, got)
		}
	}
	if env := launchEnvironment([]string{"Path=ok", "TENGEN_HOME=other", "tengen_key=no", "TeNgEn2_Key=no", "PI_SQUARE_HOME=new"}); !slices.Equal(env, []string{"Path=ok", "PI_SQUARE_HOME=new"}) {
		t.Fatalf("unexpected environment %q", env)
	}
}

func TestLauncherRejectsUntrustedPointers(t *testing.T) {
	for _, pointer := range []string{
		`{"version":"1.0.0"}`,
		`{"product":"tengen2","version":"1.0.0"}`,
		`{"product":"pi-square","version":"1.0.0","pending":true}`,
		`{"product":"pi-square","version":".."}`,
		`{"product":"pi-square","version":"1.0.0."}`,
		`{"product":"pi-square","version":"2.0.0"}`,
	} {
		root := t.TempDir()
		stage(t, root, "1.0.0", pointer)
		if got := launchTarget(root); got != "" {
			t.Errorf("accepted %s as %s", pointer, got)
		}
	}
}
