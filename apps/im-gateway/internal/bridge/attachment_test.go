package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/transport"
)

func attachmentEvent(id, path, kind string) hostclient.AgentEvent {
	raw, err := json.Marshal(map[string]any{
		"type": "host_request", "id": id, "method": "send_attachment",
		"params": map[string]string{"path": path, "kind": kind, "caption": "fixture"},
	})
	if err != nil {
		panic(err)
	}
	return hostclient.AgentEvent{Type: "host_request", Raw: raw}
}

func TestAttachmentReceiptLoss(t *testing.T) {
	for _, deferred := range []bool{false, true} {
		tr := newFakeTransport(transport.Capabilities{DeferUntilTurnEnd: deferred})
		b := New(tr, "chat")
		var replies []hostclient.Command
		b.SetHostResponder(func(_ context.Context, cmd hostclient.Command) error {
			replies = append(replies, cmd)
			if cmd.ID == "first" {
				return errors.New("response lost")
			}
			return nil
		})
		first := attachmentEvent("first", "/a.txt", "file")
		stream := make(chan hostclient.AgentEvent, 8)
		stream <- first
		stream <- first
		stream <- attachmentEvent("first", "/other.txt", "file")
		stream <- attachmentEvent("invalid", "/b.png", "unsupported")
		stream <- attachmentEvent("invalid", "/b.png", "image")
		stream <- attachmentEvent("second", "/a.txt", "file")
		stream <- assistantMessageEnd("done")
		stream <- plainEvent(hostclient.AgentEventTypeAgentEnd)
		close(stream)
		if err := b.Run(context.Background(), stream); err != nil {
			t.Fatal(err)
		}
		var sent []transportCall
		for _, c := range tr.snapshot() {
			if c.Action == "attachment" {
				sent = append(sent, c)
			}
		}
		if len(sent) != 2 || len(replies) != 3 {
			t.Fatalf("deferred=%t: sent=%v replies=%v", deferred, sent, replies)
		}
		for i, id := range []string{"first", "second"} {
			cmd := replies[i*2]
			data, ok := cmd.Data["data"].(map[string]any)
			if sent[i].ChatID != "chat" || sent[i].Text != "file:/a.txt" || cmd.ID != id || cmd.Type != "host_response" || cmd.Data["success"] != true || !ok || data["messageId"] != sent[i].MessageID {
				t.Fatalf("wrong delivery: %v, %v", sent[i], cmd)
			}
		}
		if cmd := replies[1]; cmd.ID != "invalid" || cmd.Type != "host_response" || cmd.Data["success"] != false || cmd.Data["errorCode"] != "bad_kind" {
			t.Fatalf("wrong refusal: %v", cmd)
		}
	}
}

func TestRetiredBridgeDoesNotStartNewOutput(t *testing.T) {
	for _, deferred := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		tr := newReactingTransport(transport.Capabilities{SupportsReactions: true, DeferUntilTurnEnd: deferred})
		b := New(tr, "chat")
		b.SetInboundRef("trigger")
		if err := b.Run(ctx, make(chan hostclient.AgentEvent)); !errors.Is(err, context.Canceled) {
			t.Fatalf("unexpected error: %v", err)
		}
		if got := tr.snapshot(); len(got) != 0 {
			t.Fatalf("retired bridge started output: %v", got)
		}
	}
}

func TestAttachmentRetiredBeforeDispatch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	tr := newFakeTransport(transport.Capabilities{})
	b := New(tr, "chat")
	b.SetHostResponder(func(context.Context, hostclient.Command) error { return nil })
	// select 可能同时读到已取消的上下文和缓冲事件，固定选择后者。
	if err := b.handle(ctx, attachmentEvent("late", "/a.txt", "file")); err != nil {
		t.Fatal(err)
	}
	if calls := tr.snapshot(); len(calls) != 0 {
		t.Fatalf("retired request sent: %v", calls)
	}
}
