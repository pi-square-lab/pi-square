package router

import (
	"context"
	"strings"
	"testing"
	"time"

	"pi-square-im-gateway/internal/command"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/transport"
)

type firstChatGate struct {
	streamingFakeClient
	entered chan struct{}
	resume  chan struct{}
	closed  chan struct{}
}

type firstChatSession struct {
	hostclient.HostSession
	closed chan struct{}
}

func (s *firstChatSession) Close() error {
	err := s.HostSession.Close()
	close(s.closed)
	return err
}

func (c *firstChatGate) OpenSession(ctx context.Context, cwd, path string) (hostclient.HostSession, error) {
	select {
	case <-c.entered:
		return c.streamingFakeClient.OpenSession(ctx, cwd, path)
	default:
		close(c.entered)
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.resume:
	}
	s, err := c.streamingFakeClient.OpenSession(ctx, cwd, path)
	return &firstChatSession{s, c.closed}, err
}

func TestRouterSingleSlotConcurrentChats(t *testing.T) {
	client := &firstChatGate{entered: make(chan struct{}), resume: make(chan struct{}), closed: make(chan struct{})}
	pool := hostclient.NewProcessPool(client, 0)
	pool.SetCloseOnIdle(true)
	tr, st := newFakeTransport(), newFakeStore()
	r := New(tr, command.NewRouter(), st, pool, testCwd)
	defer r.Shutdown()
	send := func(chat, text string) {
		t.Helper()
		if err := r.HandleInbound(t.Context(), transport.InboundMessage{UserID: "user", ChatID: chat, Text: text}); err != nil {
			t.Fatal(err)
		}
	}
	send("one", "first")
	<-client.entered
	send("two", "second")
	waitForSend(t, tr, 1, 2*time.Second)
	if got := tr.snapshot()[0]; got.ChatID != "two" || !strings.Contains(got.Text, "pool full") {
		t.Fatalf("second chat exceeded single slot: %+v", got)
	}
	if _, ok, _ := st.GetSession(t.Context(), "user", "two"); ok {
		t.Fatal("busy chat bound to session")
	}
	close(client.resume)
	select {
	case <-client.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("first chat not closed")
	}
	// 用同一聊天的本地命令确认上一轮已完成 Release。
	send("one", "/help")
	waitForSend(t, tr, 3, 2*time.Second)
	send("two", "retry")
	waitForSend(t, tr, 4, 2*time.Second)
	got := tr.snapshot()
	if got[1].ChatID != "one" || !strings.Contains(got[1].Text, "first") || got[3].ChatID != "two" || !strings.Contains(got[3].Text, "retry") || strings.Contains(got[3].Text, "second") {
		t.Fatalf("wrong deliveries: %+v", got)
	}
	one, ok1, _ := st.GetSession(t.Context(), "user", "one")
	two, ok2, _ := st.GetSession(t.Context(), "user", "two")
	if !ok1 || !ok2 || one.SessionPath == two.SessionPath {
		t.Fatal("chats did not retain independent bindings")
	}
}
