package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"pi-square-im-gateway/internal/config"
	"pi-square-im-gateway/internal/hostproto"
	"pi-square-im-gateway/internal/transport"
	"slices"
	"strings"
	"testing"
)

func hostFixture(t *testing.T) (string, *hostproto.CodingAgentSpec) {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	pkg := filepath.Join(t.TempDir(), "coding-agent")
	entry := filepath.Join(pkg, "dist", "agent-rpc-cli.mjs")
	if err := os.MkdirAll(filepath.Dir(entry), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("// synthetic entry"), 0600); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("PI_SQUARE_HOME", home)
	t.Setenv(desktopBinEnv, bin)
	t.Setenv(desktopPackageEnv, pkg)
	root, err := config.GatewayRoot()
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(root, "conversation")
	for _, dir := range []string{cwd, filepath.Join(home, "desktop-app")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	return cwd, &hostproto.CodingAgentSpec{Bin: bin, RunAsNode: true, PackageDir: pkg, PrefixArgs: []string{entry, "--scenario", "im-claw"}}
}

func fixtureSession(cwd string) (string, error) {
	dir := filepath.Join(cwd, ".pi-square", "sessions")
	family := filepath.Join(dir, strings.Repeat("a", 64)+".pi")
	if err := os.MkdirAll(family, 0700); err != nil {
		return "", err
	}
	path := filepath.Join(family, "session.sqlite")
	for _, name := range []string{filepath.Join(dir, ".pi-square-root"), filepath.Join(family, "format.json"), filepath.Join(family, "writer.lock"), path} {
		if err := os.WriteFile(name, nil, 0600); err != nil {
			return "", err
		}
	}
	return path, nil
}

func TestDesktopLaunchTrust(t *testing.T) {
	cwd, spec := hostFixture(t)
	entry := spec.PrefixArgs[0]
	for _, extra := range [][]string{nil, {"--provider", "mock", "--model", "test"}, {"--provider", "mock", "--model", "test", "--thinking", "medium"}} {
		spec.PrefixArgs = append(append([]string{entry}, extra...), "--scenario", "im-claw")
		opts, err := desktopCLI(spec, cwd)
		if err != nil || opts.Bin != spec.Bin || !slices.Equal(opts.BinPrefixArgs, append([]string{entry}, extra...)) || opts.ExtraEnv["ELECTRON_RUN_AS_NODE"] != "1" {
			t.Fatalf("valid spec: %v", err)
		}
	}
	for _, mutate := range []func(*hostproto.CodingAgentSpec){func(s *hostproto.CodingAgentSpec) { s.Bin = "pi-square" }, func(s *hostproto.CodingAgentSpec) { s.PackageDir = cwd }, func(s *hostproto.CodingAgentSpec) { s.RunAsNode = false }, func(s *hostproto.CodingAgentSpec) { s.ServerURL = "https://example.invalid" }, func(s *hostproto.CodingAgentSpec) { s.PrefixArgs[0] = s.Bin }, func(s *hostproto.CodingAgentSpec) { s.PrefixArgs[2] = "--session" }, func(s *hostproto.CodingAgentSpec) { s.PrefixArgs[4] = "--cwd" }, func(s *hostproto.CodingAgentSpec) { s.PrefixArgs[6] = "--memory-mode" }, func(s *hostproto.CodingAgentSpec) { s.PrefixArgs[8] = "cli" }} {
		bad := *spec
		bad.PrefixArgs = slices.Clone(spec.PrefixArgs)
		mutate(&bad)
		if _, err := desktopCLI(&bad, cwd); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	t.Setenv(desktopBinEnv, "")
	if _, err := desktopCLI(spec, cwd); err == nil {
		t.Fatal("missing trust anchor")
	}
	t.Setenv(desktopBinEnv, spec.Bin)
	if err := os.Link(entry, filepath.Join(cwd, "alias")); err != nil {
		t.Fatal(err)
	}
	if _, err := desktopCLI(spec, cwd); err == nil {
		t.Fatal("hardlinked RPC entry accepted")
	}
}

func TestHostRejectsForeignStateBeforeTransport(t *testing.T) {
	cwd, spec := hostFixture(t)
	for _, f := range []hostproto.InitFrame{{ConversationCwd: cwd}, {ConversationCwd: cwd, CodingAgent: spec, State: []hostproto.SessionStateEntry{{UserID: "u", ChatID: "c", SessionPath: filepath.Join(cwd, "legacy.jsonl")}}}, {ConversationCwd: cwd, CodingAgent: spec, Wechat: &hostproto.WechatConfig{Enabled: true, StatePath: filepath.Join(t.TempDir(), "old.json")}}, {ConversationCwd: t.TempDir(), CodingAgent: spec}} {
		f.Type = hostproto.TypeInit
		data, err := hostproto.EncodeFrame(f)
		if err != nil {
			t.Fatal(err)
		}
		out := &bytes.Buffer{}
		code := runHostWithIO(hostOptions{stdin: bytes.NewReader(data), stdout: out, buildTransport: func(*buildSpec) (transport.Transport, error) {
			t.Fatal("unexpected transport activation")
			return nil, context.Canceled
		}})
		if code == 0 || strings.Contains(out.String(), `"ready"`) {
			t.Fatalf("invalid host started: %s", out)
		}
	}
}
