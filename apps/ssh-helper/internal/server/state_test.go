package server

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStateDirectoryRequiresExclusiveProductOwnership(t *testing.T) {
	root := stateFixture(t)
	if err := prepareState(root, true); err != nil {
		t.Fatal(err)
	}
	if err := prepareState(root, false); err != nil {
		t.Fatalf("reopen failed: %v", err)
	}
	custom := stateFixture(t)
	if err := os.MkdirAll(filepath.Join(custom, "tasks"), 0o700); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := New(Options{StateDir: custom}).Serve(strings.NewReader("{\"id\":1,\"method\":\"proc.list\"}\n"), &output); err == nil || output.Len() != 0 {
		t.Fatal("unmarked task root must fail before handling requests")
	}
	if err := os.Symlink(custom, filepath.Join(root, "tasks")); err != nil {
		t.Fatal(err)
	}
	if err := prepareState(root, false); err == nil {
		t.Fatal("followed a redirected task store")
	}
}

func TestTaskReadsRejectLinkedRecordsAndForeignIDs(t *testing.T) {
	root := stateFixture(t)
	c := startServer(t, root)
	c.mustCall("hello", nil, nil)
	old := filepath.Join(t.TempDir(), "old.json")
	if err := os.WriteFile(old, []byte("synthetic"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"ps0123456789abcdef", "0123456789abcdef"} {
		dir := filepath.Join(root, "tasks", id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := writeJSONAtomic(filepath.Join(dir, "meta.json"), taskMeta{ID: id, Pid: 2147483000}); err != nil {
			t.Fatal(err)
		}
		if strings.HasPrefix(id, "ps") {
			if err := os.Link(old, filepath.Join(dir, "output.log")); err != nil {
				t.Fatal(err)
			}
		}
		for _, method := range []string{"proc.status", "proc.read", "proc.kill", "proc.remove"} {
			if response := c.call(method, taskIDParams{ID: id}, nil); response.Error == nil {
				t.Fatalf("%s accepted unowned task", method)
			}
		}
	}
	var listed struct{ Tasks []taskView }
	c.mustCall("proc.list", nil, &listed)
	if len(listed.Tasks) != 0 {
		t.Fatal("listed unowned tasks")
	}
	if data, err := os.ReadFile(old); err != nil || string(data) != "synthetic" {
		t.Fatalf("foreign data changed: %v", err)
	}
}
