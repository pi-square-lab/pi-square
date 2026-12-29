package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"pi-square-im-gateway/internal/hostproto"
	"pi-square-im-gateway/internal/transport"
)

type connectionProbe struct {
	*stubTransport
	ready chan transport.MessageHandler
	sent  chan string
}

func (p *connectionProbe) Start(ctx context.Context, handler transport.MessageHandler) error {
	p.ready <- handler
	<-ctx.Done()
	return ctx.Err()
}

func (p *connectionProbe) SendMessage(ctx context.Context, _ string, msg transport.OutboundMessage) (string, error) {
	if err := ctx.Err(); err != nil {
		p.sent <- "cancelled"
		return "", err
	}
	p.sent <- msg.Text
	return "ok", nil
}

func (p *connectionProbe) SendAttachment(_ context.Context, chat string, a transport.OutboundAttachment) (string, error) {
	p.sent <- chat + ":" + filepath.Base(a.Path)
	return "platform-1", nil
}

func TestHostReconnectSameChat(t *testing.T) {
	cwd, spec := hostFixture(t)
	t.Setenv("PI_SQUARE_IM_GATEWAY_DEBUG_AGENT_STDOUT", "")
	t.Setenv("PI_SQUARE_TEST_IM_RECONNECT", "1")

	if err := os.WriteFile(filepath.Join(cwd, "sample.txt"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	in := newPipeReader()
	defer in.Close()
	created := make(chan *connectionProbe, 2)
	done := make(chan int, 1)
	go func() {
		done <- runHostWithIO(hostOptions{
			stdin: in, stdout: &captureWriter{},
			buildTransport: func(*buildSpec) (transport.Transport, error) {
				p := &connectionProbe{newStubTransport("probe"), make(chan transport.MessageHandler, 1), make(chan string, 8)}
				created <- p
				return p, nil
			},
		})
	}()
	frame := func(value any) {
		t.Helper()
		data, err := hostproto.EncodeFrame(value)
		if err != nil {
			t.Fatal(err)
		}
		in.Write(data)
	}
	defer func() {
		frame(hostproto.ShutdownFrame{Type: hostproto.TypeShutdown})
		if code := receiveProbe(t, done); code != 0 {
			t.Errorf("exit = %d", code)
		}
	}()
	cfg := &hostproto.FeishuConfig{AppID: "test", AppSecret: "fixture"}
	frame(hostproto.InitFrame{
		Type: hostproto.TypeInit, Feishu: cfg, ConversationCwd: cwd,
		CodingAgent: spec,
	})
	first := receiveProbe(t, created)
	old := receiveProbe(t, first.ready)
	msg := transport.InboundMessage{UserID: "user", ChatID: "chat", Text: "/help"}
	callback, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := old.HandleInbound(callback, msg); err != nil {
		t.Fatal(err)
	}
	if reply := receiveProbe(t, first.sent); !strings.Contains(reply, "/help") {
		t.Fatalf("first reply = %q", reply)
	}
	cancel()
	msg.Text = "send"
	if err := old.HandleInbound(context.Background(), msg); err != nil {
		t.Fatal(err)
	}
	if got := receiveProbe(t, first.sent); got != "chat:sample.txt" {
		t.Fatalf("attachment: %q", got)
	}
	if got := receiveProbe(t, first.sent); got != "confirmed" {
		t.Fatalf("receipt: %q", got)
	}
	frame(hostproto.ConfigUpdateFrame{Type: hostproto.TypeConfigUpdate, Feishu: cfg})
	second := receiveProbe(t, created)
	current := receiveProbe(t, second.ready)
	msg.Text = "resume"
	if err := current.HandleInbound(context.Background(), msg); err != nil {
		t.Fatal(err)
	}
	if reply := receiveProbe(t, second.sent); reply != "reopened" {
		t.Errorf("new connection inherited stale context: %q", reply)
	}
	if err := old.HandleInbound(context.Background(), msg); err == nil {
		t.Error("retired handler accepted a new message")
	}
}

// 使用测试二进制作为本地协议替身。首轮发出重复帧，确认后不发 agent_end，直到宿主换代。
func TestMain(m *testing.M) {
	if os.Getenv("PI_SQUARE_TEST_IM_RECONNECT") == "1" && len(os.Args) > 1 && filepath.Base(os.Args[1]) == "agent-rpc-cli.mjs" {
		original := os.Args[1:]
		os.Args = []string{os.Args[0], "-test.run=^TestReconnectAgentProcess$", "--"}
		os.Args = append(os.Args, original...)
	}
	os.Exit(m.Run())
}
func TestReconnectAgentProcess(t *testing.T) {
	if os.Getenv("PI_SQUARE_TEST_IM_RECONNECT") != "1" || !slices.Contains(os.Args, "--enable-host-bridge") {
		return
	}
	if os.Getenv("ELECTRON_RUN_AS_NODE") != "1" || slices.Contains(os.Args, "--cwd") || slices.Contains(os.Args, "--memory-mode") || !slices.Contains(os.Args, "im-claw") {
		t.Fatal("invalid launch")
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	path, err := fixtureSession(cwd)
	if err != nil {
		t.Fatal(err)
	}
	index := slices.Index(os.Args, "--session")
	reopened := index >= 0 && index+1 < len(os.Args) && os.Args[index+1] == path
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		var cmd struct {
			ID, Type, Message string
			Success           bool
			Data              struct{ MessageID string }
		}
		if err := json.Unmarshal(in.Bytes(), &cmd); err != nil {
			t.Fatal(err)
		}
		switch cmd.Type {
		case "get_state":
			fmt.Printf(`{"type":"response","id":%q,"command":"get_state","success":true,"data":{"sessionFile":%q}}`+"\n", cmd.ID, path)
		case "prompt":
			fmt.Printf(`{"type":"response","id":%q,"command":"prompt","success":true}`+"\n", cmd.ID)
			if cmd.Message == "send" && index == -1 {
				for range 2 {
					fmt.Printf(`{"type":"host_request","id":"attachment","method":"send_attachment","params":{"kind":"file","path":%q}}`+"\n", filepath.Join(cwd, "sample.txt"))
				}
			} else if cmd.Message == "resume" && reopened {
				fmt.Println(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"reopened"}}`)
				fmt.Println(`{"type":"agent_end"}`)
			} else {
				t.Fatal("unexpected prompt or session")
			}
		case "host_response":
			if cmd.ID != "attachment" || !cmd.Success || cmd.Data.MessageID != "platform-1" {
				t.Fatal("wrong attachment receipt")
			}
			fmt.Println(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"confirmed"}}`)
			fmt.Println(`{"type":"message_end"}`)
		case "abort":
			return
		}
	}
}

func receiveProbe[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(10 * time.Second):
		t.Fatal("missing transport event")
		var zero T
		return zero
	}
}
