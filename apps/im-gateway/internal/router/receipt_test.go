package router

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"pi-square-im-gateway/internal/command"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/state"
	"pi-square-im-gateway/internal/transport"
)

type receiptClient struct{ commands chan hostclient.Command }
type receiptSession struct {
	*streamingFakeSession
	commands chan hostclient.Command
}

func (c receiptClient) OpenSession(_ context.Context, _ string, path string) (hostclient.HostSession, error) {
	if path == "" {
		path = "synthetic.pi/session.sqlite"
	}
	return &receiptSession{&streamingFakeSession{path: path, events: make(chan hostclient.AgentEvent, 4)}, c.commands}, nil
}
func (s *receiptSession) Send(_ context.Context, cmd hostclient.Command) (hostclient.Response, error) {
	s.commands <- cmd
	raw, _ := json.Marshal(map[string]any{"type": "agent_end", "status": "completed"})
	text, _ := cmd.Data["message"].(string)
	switch text {
	case "completed", "cancelled", "failed", "conflict":
		raw, _ = json.Marshal(map[string]any{"type": "agent_end", "status": text, "messageId": cmd.Data["messageId"], "replayed": text != "conflict", "rejected": text == "conflict"})
	default:
		b, _ := json.Marshal(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]string{"type": "text_delta", "delta": text}})
		s.events <- hostclient.AgentEvent{Type: "message_update", Raw: b}
	}
	s.events <- hostclient.AgentEvent{Type: "agent_end", Raw: raw}
	return hostclient.Response{Success: true}, nil
}
func TestReceiptFlow(t *testing.T) {
	tr := newFakeTransport()
	c := receiptClient{make(chan hostclient.Command, 16)}
	pool := hostclient.NewProcessPool(c, 1)
	pool.SetCloseOnIdle(true)
	r := New(tr, command.NewRouter(), newFakeStore(), pool, testCwd)
	defer r.Shutdown()
	var ids []string
	for _, m := range []struct{ id, text string }{{"1", "hello"}, {"1", "completed"}, {"1", "conflict"}, {"2", "cancelled"}, {"3", "failed"}, {"4", "next"}, {"", "unkeyed"}} {
		if err := r.HandleInbound(t.Context(), transport.InboundMessage{Platform: "test", ChatID: "c", UserID: "u", MessageID: m.id, Text: m.text}); err != nil {
			t.Fatal(err)
		}
	}
	for range 7 {
		select {
		case cmd := <-c.commands:
			id, has := cmd.Data["messageId"].(string)
			if has && id == "" {
				t.Fatal("empty shared key")
			}
			ids = append(ids, id)
		case <-time.After(3 * time.Second):
			t.Fatal("turn stuck after receipt")
		}
	}
	waitForSend(t, tr, 6, 2*time.Second)
	if ids[0] == "" || ids[0] != ids[1] || ids[0] != ids[2] || ids[2] == ids[3] || ids[6] != "" {
		t.Fatal(ids)
	}
	got := tr.snapshot()
	if len(got) != 6 {
		t.Fatal(got)
	}
	for i, want := range []string{"hello", "rejected", "cancelled", "failed", "next", "unkeyed"} {
		if !strings.Contains(got[i].Text, want) {
			t.Fatalf("unexpected visible messages: %v", got)
		}
	}
}

func TestNewClearsRouteWithoutLegacyRPC(t *testing.T) {
	tr := newFakeTransport()
	c := receiptClient{make(chan hostclient.Command, 4)}
	pool := hostclient.NewProcessPool(c, 1)
	pool.SetCloseOnIdle(true)
	r := New(tr, command.NewRouter(), newFakeStore(), pool, testCwd)
	defer r.Shutdown()
	for _, text := range []string{"first", "/new", "second"} {
		if err := r.HandleInbound(t.Context(), transport.InboundMessage{UserID: "u", ChatID: "c", MessageID: text, Text: text}); err != nil {
			t.Fatal(err)
		}
	}
	waitForSend(t, tr, 3, 2*time.Second)
	if got := tr.snapshot(); got[2].Text != "second" || len(c.commands) != 2 {
		t.Fatalf("unexpected reset: %v commands=%d", got, len(c.commands))
	}
	for range 2 {
		if cmd := <-c.commands; cmd.Type != "prompt" {
			t.Fatalf("unexpected legacy RPC: %s", cmd.Type)
		}
	}
}

type failedStore struct {
	*fakeStore
	read bool
}

func (s failedStore) GetSession(context.Context, string, string) (state.SessionEntry, bool, error) {
	if s.read {
		return state.SessionEntry{}, false, errors.New("read failed")
	}
	return state.SessionEntry{}, false, nil
}
func (s failedStore) SetSession(context.Context, state.SessionEntry) error {
	return errors.New("write failed")
}
func TestRouteFailureDoesNotExecute(t *testing.T) {
	for _, read := range []bool{true, false} {
		tr := newFakeTransport()
		c := receiptClient{make(chan hostclient.Command, 1)}
		pool := hostclient.NewProcessPool(c, 1)
		r := New(tr, command.NewRouter(), failedStore{newFakeStore(), read}, pool, testCwd)
		if err := r.HandleInbound(t.Context(), transport.InboundMessage{UserID: "user", ChatID: "chat", MessageID: "key", Text: "test"}); err != nil {
			t.Fatal(err)
		}
		waitForSend(t, tr, 1, 2*time.Second)
		r.Shutdown()
		if len(c.commands) != 0 || pool.Stats().Size != 0 || !strings.Contains(tr.snapshot()[0].Text, "failed") {
			t.Fatalf("failure not contained: %v", tr.snapshot())
		}
	}
}
