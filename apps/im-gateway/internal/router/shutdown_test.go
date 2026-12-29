package router

import (
	"context"
	"errors"
	"testing"
	"time"

	"pi-square-im-gateway/internal/command"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/transport"
)

type blockingDelivery struct {
	*fakeTransport
	started chan struct{}
}

func (b *blockingDelivery) SendMessage(ctx context.Context, _ string, _ transport.OutboundMessage) (string, error) {
	close(b.started)
	<-ctx.Done()
	return "", ctx.Err()
}

func TestShutdownDuringDelivery(t *testing.T) {
	tr := &blockingDelivery{newFakeTransport(), make(chan struct{})}
	r := New(tr, command.NewRouter(), newFakeStore(), nil, testCwd)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- r.DeliverAutomationResult(ctx, "chat", "scheduled") }()
	<-tr.started
	r.Shutdown()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("delivery: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("retired delivery still pending")
	}
	if err := r.DeliverAutomationResult(ctx, "chat", "late"); !errors.Is(err, context.Canceled) {
		t.Fatalf("late delivery: %v", err)
	}
}

type closingSession struct {
	*streamingFakeSession
	prompts chan string
}

func (s *closingSession) OpenSession(context.Context, string, string) (hostclient.HostSession, error) {
	return s, nil
}

func (s *closingSession) Send(ctx context.Context, cmd hostclient.Command) (hostclient.Response, error) {
	select {
	case s.prompts <- cmd.Data["message"].(string):
	case <-ctx.Done():
		return hostclient.Response{}, ctx.Err()
	}
	return hostclient.Response{Success: true}, nil
}

func TestShutdownDuringTurn(t *testing.T) {
	s := &closingSession{&streamingFakeSession{path: "/session", events: make(chan hostclient.AgentEvent)}, make(chan string)}
	pool := hostclient.NewProcessPool(s, 1)
	pool.SetCloseOnIdle(true)
	r := New(newFakeTransport(), command.NewRouter(), newFakeStore(), pool, testCwd)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := r.HandleInbound(ctx, transport.InboundMessage{UserID: "u", ChatID: "c", Text: "first"}); err != nil {
		t.Fatal(err)
	}
	select {
	case msg := <-s.prompts:
		if msg != "first" {
			t.Fatalf("first prompt = %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing initial prompt")
	}
	done := make(chan struct{})
	go func() { r.Shutdown(); close(done) }()
	select {
	case extra := <-s.prompts:
		t.Fatalf("shutdown sent an extra prompt: %q", extra)
	case <-done:
		if stats := pool.Stats(); stats.Size != 0 || stats.InFlight != 0 {
			t.Fatalf("unreleased session: %+v", stats)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not release the active turn")
	}
}

func TestShutdownDuringInbound(t *testing.T) {
	r, tr := newDeliveryTestRouter(t)
	r.SetDeliveryChatHandler(func(string, string, bool) { r.Shutdown() })
	msg := transport.InboundMessage{UserID: "u", ChatID: "c", Private: true, Text: "/help"}
	if err := r.HandleInbound(context.Background(), msg); err == nil {
		t.Fatal("accepted message after shutdown")
	}
	if got := tr.snapshot(); len(got) != 0 {
		t.Fatalf("unexpected output: %v", got)
	}
}
