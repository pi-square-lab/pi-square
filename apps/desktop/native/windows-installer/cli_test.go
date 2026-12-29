package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

// 仅模拟封装格式，载荷不含可执行代码；测试永远不启动安装器。
func syntheticShell(t *testing.T, dir string, magic string) (string, []byte) {
	t.Helper()
	payload := []byte("synthetic QA wizard")
	header := EncodeOverlayHeader(uint64(len(payload)), sha256.Sum256(payload))
	copy(header[:16], magic)
	path := filepath.Join(dir, "pi-square-0.1.1-win-x64.exe")
	if err := os.WriteFile(path, bytes.Join([][]byte{buildMinimalPE(), header, payload}, nil), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, payload
}

func TestInstallerWizard(t *testing.T) {
	outer, payload := syntheticShell(t, t.TempDir(), "PI_SQ_INNO__OVL1")
	for _, args := range [][]string{nil, {"/LANG=chinesesimplified"}, {"/VERYSILENT", "/NORESTART"}} {
		var extracted string
		code := runInstaller(outer, args, func(cmd *exec.Cmd) error {
			extracted = cmd.Path
			if filepath.Base(extracted) != "pi-square-inno-setup.exe" || cmd.Dir != filepath.Dir(extracted) || !slices.Equal(cmd.Args[1:], args) {
				t.Fatalf("unexpected wizard invocation: %v", cmd.Args)
			}
			data, err := os.ReadFile(extracted)
			if err != nil || !bytes.Equal(data, payload) {
				t.Fatalf("unexpected extracted payload: %q, %v", data, err)
			}
			return nil
		})
		if code != 0 || extracted == "" {
			t.Fatalf("wizard not dispatched: args=%v code=%d", args, code)
		}
		if _, err := os.Stat(filepath.Dir(extracted)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("temporary extraction directory was not cleaned up: %v", err)
		}
	}
}

func TestInstallerRejectsRedirectsBeforeExtraction(t *testing.T) {
	outer, _ := syntheticShell(t, t.TempDir(), "PI_SQ_INNO__OVL1")
	for _, arg := range []string{
		"/TENGENUPDATE=true", "--tEngEn2Update=true", "/PI_SQUARE_UPDATE=true", "/PI_SQUAREUPDATE=true",
		`/TENGENDATADIR=C:\.tengen`, `/TENGENSTOREROOT=C:\Tengen`, `/TENGEN2OUTEREXE=C:\tengen2.exe`,
		`/DIR=C:\Tengen`, `-dir=C:\tengen2`, `/DIR =C:\Tengen`, ` /LOADINF=C:\Tengen\setup.inf`,
		`/LOADINF=C:\.tengen2\setup.inf`, `/SAVEINF=C:\Tengen\setup.inf`, `/LOG=C:\Tengen\current.json`,
		`/GROUP=Tengen`, `/OUT=C:\Tengen\result`, `/LANG=english /DIR=C:\Tengen`, "/FORCECLOSEAPPLICATIONS",
		"--preview", "--classic", "", "unknown",
	} {
		if code := runInstaller(outer, []string{"/VERYSILENT", arg}, unexpectedWizard(t)); code != 2 {
			t.Errorf("%q: expected argument rejection before extraction, got %d", arg, code)
		}
	}
}

func unexpectedWizard(t *testing.T) func(*exec.Cmd) error {
	return func(*exec.Cmd) error {
		t.Fatal("unexpected wizard dispatch")
		return nil
	}
}

func TestInstallerRejectsOtherProductIdentities(t *testing.T) {
	if appID != "{7DDA081C-0165-4D93-939C-67C8CD7BD17B}" {
		t.Fatalf("unexpected pi-square AppId: %s", appID)
	}
	for _, magic := range []string{"TENGEN_INNO_OVL1", "TENGEN2_INNO_OVL"} {
		outer, _ := syntheticShell(t, t.TempDir(), magic)
		if code := runInstaller(outer, nil, unexpectedWizard(t)); code != 1 {
			t.Fatalf("foreign overlay %q: got %d", magic, code)
		}
	}
	outer, _ := syntheticShell(t, t.TempDir(), "PI_SQ_INNO__OVL1")
	original := appID
	t.Cleanup(func() { appID = original })
	for _, id := range []string{"{3C18E870-2D54-4C2B-A7A6-3E4BD15F37EB}", "{A2B92798-AB76-4F6B-A9B9-C252DBCB617C}", ""} {
		appID = id
		if code := runInstaller(outer, nil, unexpectedWizard(t)); code != 2 {
			t.Fatalf("foreign AppId accepted: %q", appID)
		}
	}
}

func TestInstallerRejectsRetiredRoots(t *testing.T) {
	base := t.TempDir()
	outer, _ := syntheticShell(t, base, "PI_SQ_INNO__OVL1")
	for _, name := range []string{"Tengen", "tengen2", ".tengen", ".TENGEN2", "TengenData", ".tengen-dev", "tengen2-updater", "TENGEN~1"} {
		t.Run(name, func(t *testing.T) {
			old := filepath.Join(t.TempDir(), name)
			if err := os.Mkdir(old, 0o700); err != nil {
				t.Fatal(err)
			}
			oldShell, _ := syntheticShell(t, old, "PI_SQ_INNO__OVL1")
			if code := runInstaller(oldShell, nil, unexpectedWizard(t)); code != 2 {
				t.Errorf("old path not refused before extraction: %d", code)
			}
			for _, key := range []string{"TMP", "TEMP", "TMPDIR"} {
				t.Setenv(key, old)
			}
			if code := runInstaller(outer, nil, unexpectedWizard(t)); code != 2 {
				t.Errorf("old temporary directory not refused: %d", code)
			}
		})
	}
}

func TestInstallerFailureCleansTemporaryPayload(t *testing.T) {
	outer, _ := syntheticShell(t, t.TempDir(), "PI_SQ_INNO__OVL1")
	var extracted string
	code := runInstaller(outer, nil, func(cmd *exec.Cmd) error {
		extracted = cmd.Path
		return errors.New("simulated process launch failure")
	})
	if code != 1 || extracted == "" {
		t.Fatalf("missing wizard failure: %d", code)
	}
	if _, err := os.Stat(filepath.Dir(extracted)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary extraction directory was not cleaned up: %v", err)
	}
}
