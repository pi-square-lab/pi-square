package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestRejectForeignStorage(t *testing.T) {
	home := setTestHome(t)
	for _, name := range []string{".tengen", "Tengen2", "TengenData", ".tengen-dev", "missing/../elsewhere"} {
		path := home + string(filepath.Separator) + name
		t.Setenv("PI_SQUARE_HOME", path)
		if _, err := resolvePiSquareHome(); err == nil {
			t.Errorf("accepted %q", name)
		}
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("unexpected old directory change: %v", err)
		}
	}
	t.Setenv("PI_SQUARE_HOME", "")
	t.Setenv("PI_SQUARE_CONFIG_DIR", "../escape")
	if _, err := resolvePiSquareHome(); err == nil {
		t.Error("accepted escaping config dir")
	}
	t.Setenv("PI_SQUARE_CONFIG_DIR", "")
	foreign := t.TempDir()
	if err := os.WriteFile(filepath.Join(foreign, "session.jsonl"), []byte("foreign"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PI_SQUARE_HOME", foreign)
	if _, err := resolvePiSquareHome(); err == nil {
		t.Error("accepted nonempty unowned root")
	}
	if err := os.Symlink(foreign, filepath.Join(home, "alias")); err == nil {
		t.Setenv("PI_SQUARE_HOME", filepath.Join(home, "alias", "child"))
		if _, err := resolvePiSquareHome(); err == nil {
			t.Error("accepted linked parent")
		}
		if _, err := os.Lstat(filepath.Join(foreign, "child")); !os.IsNotExist(err) {
			t.Fatal("crossed link")
		}
	}
}

func TestResolvePiSquareHomePriority(t *testing.T) {
	home := setTestHome(t)
	bootstrapDir := t.TempDir()
	t.Setenv("PI_SQUARE_BOOTSTRAP_CONFIG_DIR", bootstrapDir)
	pointerHome, err := resolvePiSquareHome()
	if err != nil {
		t.Fatal(err)
	}
	if pointerHome != filepath.Join(home, ".pi-square") {
		t.Fatal(pointerHome)
	}
	marker := func(path string) map[string]any {
		data, err := os.ReadFile(filepath.Join(path, ".pi-square-owner.json"))
		if err != nil {
			t.Fatal(err)
		}
		var value map[string]any
		if err := json.Unmarshal(data, &value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	write := func(path string, data map[string]any) {
		b, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	original := marker(pointerHome)
	t.Setenv("PI_SQUARE_HOME", bootstrapDir)
	if _, err := resolvePiSquareHome(); err != nil {
		t.Fatal(err)
	}
	bootstrap := marker(bootstrapDir)
	bootstrap["kind"] = "bootstrap"
	write(filepath.Join(bootstrapDir, ".pi-square-owner.json"), bootstrap)
	t.Setenv("PI_SQUARE_HOME", "")
	pointer := map[string]any{"product": "pi-square", "schemaVersion": 2, "bootstrapId": bootstrap["id"], "homeId": original["id"], "piSquareHome": pointerHome, "updatedAt": "2026-12-29"}
	file := filepath.Join(bootstrapDir, bootstrapPointerFileName)
	write(file, pointer)
	if got, err := resolvePiSquareHome(); err != nil || got != pointerHome {
		t.Fatalf("pointer: %q %v", got, err)
	}
	for k, v := range map[string]any{"product": "tengen2", "schemaVersion": 1, "bootstrapId": original["id"], "homeId": bootstrap["id"], "piSquareHome": bootstrapDir, "legacyCleanupItems": []string{}, "updateStoreRoot": pointerHome, "tengenHome": home} {
		saved, present := pointer[k]
		pointer[k] = v
		write(file, pointer)
		if _, err := resolvePiSquareHome(); err == nil {
			t.Errorf("failed open on %s", k)
		}
		if present {
			pointer[k] = saved
		} else {
			delete(pointer, k)
		}
	}
	t.Setenv("PI_SQUARE_CONFIG_DIR", ".pi-square-dev")
	if got, err := resolvePiSquareHome(); err != nil || got != filepath.Join(home, ".pi-square-dev") {
		t.Fatalf("config: %s %v", got, err)
	}
	t.Setenv("PI_SQUARE_HOME", pointerHome)
	if got, err := resolvePiSquareHome(); err != nil || got != pointerHome {
		t.Fatalf("env: %s %v", got, err)
	}
	if err := os.Rename(pointerHome, pointerHome+"-retired"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(pointerHome, 0700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(pointerHome, ".pi-square-owner.json"), original)
	if _, err := resolvePiSquareHome(); err == nil {
		t.Fatal("accepted copied owner")
	}
}
