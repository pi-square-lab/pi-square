package local

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"pi-square-im-gateway/internal/bridge"
	"pi-square-im-gateway/internal/command"
	"pi-square-im-gateway/internal/config"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/router"
	"pi-square-im-gateway/internal/state"
	"pi-square-im-gateway/internal/transport"
	"pi-square-im-gateway/internal/transport/mock"
)

const (
	realAgentBinaryEnv     = "PI_SQUARE_TEST_AGENT_BIN"
	realAgentPackageDirEnv = "PI_SQUARE_TEST_PACKAGE_DIR"
	realAgentReply         = "IM_REAL_AGENT_REPLY"
)

func realAgentFixture(t *testing.T) (*Client, *realAgentProvider, string) {
	t.Helper()
	binaryPath, packageDir := os.Getenv(realAgentBinaryEnv), os.Getenv(realAgentPackageDirEnv)
	if binaryPath == "" || packageDir == "" {
		t.Skipf("set %s and %s to run the real Agent acceptance test", realAgentBinaryEnv, realAgentPackageDirEnv)
	}
	root := t.TempDir()
	for _, name := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"} {
		t.Setenv(name, root)
	}
	home := filepath.Join(root, ".pi-square")
	t.Setenv("PI_SQUARE_HOME", home)
	t.Setenv("PI_SQUARE_IM_GATEWAY_DEBUG_AGENT_STDOUT", "")
	t.Setenv("PI_SQUARE_BOOTSTRAP_CONFIG_DIR", filepath.Join(root, "bootstrap"))
	gateway, err := config.GatewayRoot()
	if err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(gateway, "conversation")
	agentDir := filepath.Join(home, "agent")
	if err := os.MkdirAll(agentDir, 0700); err != nil {
		t.Fatal(err)
	}
	provider := newRealAgentProvider()
	t.Cleanup(provider.Close)
	writeRealAgentConfiguration(t, agentDir, provider.URL)
	prefix := []string{"agent"}
	if bundle := os.Getenv("PI_SQUARE_TEST_AGENT_BUNDLE"); bundle != "" {
		prefix = append([]string{bundle}, prefix...)
	}
	client := New(Options{
		Bin:              binaryPath,
		BinPrefixArgs:    append(prefix, "--provider", "test", "--model", "test-model", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"),
		EnableHostBridge: true, SessionDir: filepath.Join(workspace, ".pi-square", "sessions"),
		HandshakeTimeout: 30 * time.Second, CloseTimeout: 15 * time.Second,
		ExtraEnv: map[string]string{"NO_COLOR": "1", "PI_SQUARE_PACKAGE_DIR": packageDir, "NO_PROXY": "127.0.0.1,localhost"},
	})
	return client, provider, workspace
}

type replyTransport struct {
	*mock.Transport
	replies chan string
}

func (tr *replyTransport) SendMessage(_ context.Context, _ string, msg transport.OutboundMessage) (string, error) {
	tr.replies <- msg.Text
	return "reply", nil
}

func TestRealAgent_StandaloneNew(t *testing.T) {
	client, provider, workspace := realAgentFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	pool := hostclient.NewIMProcessPool(client, config.DefaultPoolMaxSize)
	defer func() {
		if err := pool.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	}()
	tr := &replyTransport{mock.New(mock.Options{Out: &bytes.Buffer{}}), make(chan string, 4)}
	store := state.NewFileStore(filepath.Join(filepath.Dir(workspace), "state.json"))
	r := router.New(tr, command.NewRouter(), store, pool, workspace)
	defer r.Shutdown()
	var first string
	for i, step := range []struct{ text, want string }{
		{"before reset", realAgentReply}, {"/new", "已开启新会话"}, {"first message", realAgentReply},
	} {
		msg := transport.InboundMessage{Platform: "mock", UserID: "user", ChatID: "chat", MessageID: step.text, Text: step.text}
		if err := r.HandleInbound(ctx, msg); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-tr.replies:
			if !strings.Contains(got, step.want) {
				t.Fatalf("step %d: got %q; provider requests: %d", i, got, provider.RequestCount())
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		route, found, err := store.GetSession(ctx, msg.UserID, msg.ChatID)
		if err != nil || !found || (route.SessionPath == "") != (i == 1) {
			t.Fatalf("step %d: unexpected route: %+v %v", i, route, err)
		}
		if i == 0 {
			first = route.SessionPath
		} else if i == 2 && (route.SessionPath == first || provider.RequestCount() != 2) {
			t.Fatalf("/new did not create an independent turn: %+v calls=%d", route, provider.RequestCount())
		}
	}
}

// 默认 CLI 仅签发文本授权，不授予 read 或 im_send_attachment。
// 真实 CLI 用本地 Provider，模拟平台只观察消息，不参与防重与会话切换。
func TestRealAgent_PoolLeaseHandoff(t *testing.T) {
	client, provider, workspace := realAgentFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	pool := hostclient.NewIMProcessPool(client, 1)
	defer func() {
		if err := pool.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	}()
	path := ""
	for i, tc := range []struct {
		id, text, reason string
		calls            int
	}{
		{"stable-1", "first message", "", 1},
		{"stable-1", "first message", "silent", 1},
		{"stable-1", "conflicting payload", "rejected", 1},
		{"stable-2", "second message", "", 2},
		{"stable-3", "test provider failure", "failed", 3},
		{"stable-3", "test provider failure", "failed", 3},
		{"stable-4", "recover", "", 4},
	} {
		a, err := pool.Acquire(ctx, workspace, path)
		if err != nil {
			t.Fatalf("open turn %d: %v", i, err)
		}
		if path != "" && a.Session.SessionPath() != path {
			t.Fatal("reopened another family")
		}
		path = a.Session.SessionPath()
		if filepath.Base(path) != "session.sqlite" || filepath.Dir(filepath.Dir(path)) != client.opts.SessionDir {
			t.Fatalf("wrong session %s", path)
		}
		if b, err := pool.Acquire(ctx, workspace, ""); err == nil || b != nil {
			t.Fatal("unexpected second process")
		}
		var out bytes.Buffer
		b := bridge.New(mock.New(mock.Options{Out: &out}), "fixture-chat")
		b.SetHostResponder(a.Session.SendNoReply)
		if _, err := a.Session.Send(ctx, hostclient.Command{Type: hostclient.CommandTypePrompt, Data: map[string]any{"message": tc.text, "messageId": tc.id}}); err != nil {
			t.Fatal(err)
		}
		err = b.Run(ctx, a.Session.Events())
		a.Release()
		if pool.Stats().Size != 0 || provider.RequestCount() != tc.calls {
			t.Fatalf("turn %d: pool=%+v provider=%d want %d err=%v output=%s", i, pool.Stats(), provider.RequestCount(), tc.calls, err, out.String())
		}
		switch tc.reason {
		case "":
			if err != nil || !strings.Contains(out.String(), realAgentReply) {
				t.Fatalf("turn %d: %v %q", i, err, out.String())
			}
		case "silent":
			if err != nil || out.Len() != 0 {
				t.Fatalf("replayed output: %v %q", err, out.String())
			}
		case "failed":
			if err == nil && out.Len() == 0 || strings.Contains(out.String(), realAgentReply) {
				t.Fatalf("turn %d: silent or false success: %v %q", i, err, out.String())
			}
		default:
			if err == nil || !strings.Contains(err.Error(), tc.reason) {
				t.Fatalf("turn %d: expected %s, got %v %q", i, tc.reason, err, out.String())
			}
		}
	}
}
