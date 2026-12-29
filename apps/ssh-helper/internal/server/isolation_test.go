package server

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"pi-square-ssh-helper/internal/protocol"
)

func TestWorkspaceExcludesOtherProducts(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{".tengen", ".Tengen2", "tengen", "tengen2"} {
		dir := filepath.Join(root, name)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "record")
		if err := os.WriteFile(path, []byte("synthetic"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, e := fsReadFile(readFileParams{Path: path, Length: -1}); e == nil || e.Code != protocol.CodeInvalid {
			t.Errorf("old product read accepted for %q: %v", name, e)
		}
		if _, e := fsWriteFile(writeFileParams{Path: path, Data: base64.StdEncoding.EncodeToString([]byte("changed"))}); e == nil || e.Code != protocol.CodeInvalid {
			t.Errorf("old product write accepted for %q: %v", name, e)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != "synthetic" {
			t.Errorf("foreign record modified: %q: %v", name, err)
		}
	}
	path := filepath.Join(root, "src", "current.go")
	if _, e := fsWriteFile(writeFileParams{Path: path, CreateParents: true, Data: "cGk="}); e != nil {
		t.Fatal(e)
	}
	read, e := fsReadFile(readFileParams{Path: path, Length: -1})
	if e != nil || read.(readFileResult).Data != "cGk=" {
		t.Fatalf("ordinary workspace round trip failed: %v", e)
	}
	list, e := fsListRecursive(listRecursiveParams{Path: root, IncludeHiddenEntries: true})
	if e != nil || !slices.Equal(list.(map[string]any)["files"].([]string), []string{"src/current.go"}) {
		t.Fatalf("recursive listing exposed foreign entries: %v (%v)", list, e)
	}
	entries, e := fsReadDir(pathParams{Path: root})
	if e != nil || len(entries.(map[string]any)["entries"].([]Entry)) != 1 {
		t.Fatalf("directory listing exposed foreign roots: %v (%v)", entries, e)
	}
	before, err := fingerprint(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, ".tengen-dev"), 0o700); err != nil {
		t.Fatal(err)
	}
	if after, err := fingerprint(root); err != nil || after != before {
		t.Fatal("foreign directory appeared in watch fingerprint")
	}
	if _, e := fsRemove(pathParams{Path: root}); e == nil || e.Code != protocol.CodeInvalid {
		t.Fatal("removed an ancestor of a protected directory")
	}
	if _, e := fsRename(renameParams{From: root, To: filepath.Join(t.TempDir(), "moved")}); e == nil || e.Code != protocol.CodeInvalid {
		t.Fatal("moved an ancestor of a protected directory")
	}
	link := filepath.Join(root, "alias")
	if err := os.Symlink(".tengen", link); err != nil {
		t.Fatal(err)
	}
	if _, e := fsReadFile(readFileParams{Path: filepath.Join(link, "record"), Length: -1}); e == nil || e.Code != protocol.CodeInvalid {
		t.Fatal("followed a foreign symlink")
	}
	if _, err := fingerprint(link); err == nil {
		t.Fatal("watch followed foreign directory link")
	}
	if err := checkPath(filepath.Join(link, "state"), false); err == nil {
		t.Fatal("accepted a redirected task root")
	}
}

func TestStateDirSelection(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(base, ".cache", "tengen", "helper", "state")
	t.Setenv("HOME", base)
	t.Setenv("USERPROFILE", base)
	t.Setenv("TENGEN_HELPER_STATE_DIR", old)
	t.Setenv("TENGEN2_HELPER_STATE_DIR", old)
	t.Setenv("PI_SQUARE_HELPER_STATE_DIR", "")
	if root, err := ResolveStateDir(); err != nil || root != filepath.Join(base, ".cache", "pi-square", "helper", "state") {
		t.Fatalf("incorrect default root: %q %v", root, err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(base, alias); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"relative", "/", old, filepath.Join(base, ".tengen2"), filepath.Join(alias, "nested")} {
		t.Setenv("PI_SQUARE_HELPER_STATE_DIR", path)
		if _, err := ResolveStateDir(); err == nil {
			t.Fatalf("accepted foreign state root %q", path)
		}
	}
	custom := filepath.Join(base, "custom")
	t.Setenv("PI_SQUARE_HELPER_STATE_DIR", custom)
	if got, err := ResolveStateDir(); err != nil || got != custom {
		t.Fatalf("invalid custom state: %q %v", got, err)
	}
}

func TestChildEnvironmentIsolation(t *testing.T) {
	t.Setenv("TENGEN_TOKEN", "synthetic")
	t.Setenv("PI_SQUARE_HELPER_STATE_DIR", "internal")
	for _, term := range []string{"", "xterm"} {
		env := childEnvironment(map[string]string{"TENGEN2_HOME": "other", "FIXTURE": "yes"}, term)
		if slices.Contains(env, "TENGEN_TOKEN=synthetic") || slices.Contains(env, "TENGEN2_HOME=other") || slices.Contains(env, "PI_SQUARE_HELPER_STATE_DIR=internal") || !slices.Contains(env, "FIXTURE=yes") {
			t.Fatal("child environment isolation failed")
		}
		if term != "" && (!slices.Contains(env, "TERM=xterm") || !slices.Contains(env, "COLORTERM=truecolor")) {
			t.Fatal("missing terminal capabilities")
		}
	}
}
