package hostclient

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type controlledClient struct {
	opened  chan struct{}
	resume  chan struct{}
	closing chan struct{}
	finish  chan struct{}
	opens   atomic.Int32
}

type controlledSession struct {
	*fakeSession
	client *controlledClient
}

func (c *controlledClient) OpenSession(_ context.Context, _ string, path string) (HostSession, error) {
	if c.opens.Add(1) == 1 && c.opened != nil {
		close(c.opened)
		<-c.resume
	}
	return &controlledSession{&fakeSession{path: path, events: make(chan AgentEvent)}, c}, nil
}

func (s *controlledSession) Close() error {
	if s.client.closing != nil && s.path == "/first" {
		close(s.client.closing)
		<-s.client.finish
	}
	return s.fakeSession.Close()
}

func TestPoolMissingOrDuplicateFreshIdentity(t *testing.T) {
	c := newFakeClient()
	pool := NewProcessPool(c, 2)
	pool.SetCloseOnIdle(true)
	if a, err := pool.Acquire(t.Context(), "/cwd", ""); err == nil || a != nil {
		t.Error("published unnamed session")
		a.Release()
	}
	c.resolveEmpty = "/resolved"
	first, err := pool.Acquire(t.Context(), "/cwd", "")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Release()
	if b, err := pool.Acquire(t.Context(), "/cwd", ""); err == nil || b != nil {
		t.Error("fresh chat inherited an existing session")
		b.Release()
	}
	if first.Session.(*fakeSession).closed.Load() || pool.Stats().InFlight != 1 {
		t.Fatal("original binding lost")
	}
}

func TestPoolHandshakeCapacity(t *testing.T) {
	c := &controlledClient{opened: make(chan struct{}), resume: make(chan struct{})}
	pool := NewProcessPool(c, 1)
	first := make(chan *Acquired, 1)
	go func() { a, _ := pool.Acquire(t.Context(), "/cwd", "/first"); first <- a }()
	<-c.opened
	second, err := pool.Acquire(t.Context(), "/cwd", "/second")
	close(c.resume)
	a := <-first
	if a == nil || err == nil || second != nil || c.opens.Load() != 1 {
		t.Fatalf("opened %d processes, second err=%v stats=%+v", c.opens.Load(), err, pool.Stats())
	}
	a.Release()
	b, err := pool.Acquire(t.Context(), "/cwd", "/second")
	if err != nil || !a.Session.(*controlledSession).closed.Load() {
		t.Fatalf("slot not reusable: %v", err)
	}
	b.Release()
	if err := pool.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestPoolLateReleaseDoesNotCloseReplacement(t *testing.T) {
	pool := NewProcessPool(newFakeClient(), 1)
	pool.SetCloseOnIdle(true)
	first, err := pool.Acquire(t.Context(), "/cwd", "/one")
	if err != nil {
		t.Fatal(err)
	}
	late, err := pool.Acquire(t.Context(), "/cwd", "/one")
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Discard(); err != nil {
		t.Fatal(err)
	}
	next, err := pool.Acquire(t.Context(), "/cwd", "/one")
	if err != nil {
		t.Fatal(err)
	}
	late.Release()
	if next.Session.(*fakeSession).closed.Load() || pool.Stats().InFlight != 1 {
		t.Fatalf("replacement lost: %+v", pool.Stats())
	}
	next.Release()
	if !next.Session.(*fakeSession).closed.Load() || pool.Stats().Size != 0 {
		t.Fatal("current release did not close session")
	}
}

func TestIMPoolOnlyClosesAfterLastBorrower(t *testing.T) {
	pool := NewIMProcessPool(newFakeClient(), 8)
	borrow := func(path string) *Acquired {
		a, err := pool.Acquire(t.Context(), "/cwd", path)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	first, second, other := borrow("/one"), borrow("/one"), borrow("/two")
	first.Release()
	if first.Session != second.Session || second.Session.(*fakeSession).closed.Load() || pool.Stats().InFlight != 2 {
		t.Fatal("early release interrupted an active borrower")
	}
	second.Release()
	if !second.Session.(*fakeSession).closed.Load() || other.Session.(*fakeSession).closed.Load() || pool.Stats().MaxSize != 8 {
		t.Fatal("idle handoff changed another active session or pool capacity")
	}
	other.Release()
	if !other.Session.(*fakeSession).closed.Load() || pool.Stats().Size != 0 {
		t.Fatal("idle writer still held")
	}
}

func TestPoolRetainsSlotUntilPhysicalClose(t *testing.T) {
	c := &controlledClient{closing: make(chan struct{}), finish: make(chan struct{})}
	pool := NewProcessPool(c, 1)
	pool.SetCloseOnIdle(true)
	a, err := pool.Acquire(t.Context(), "/cwd", "/first")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { a.Release(); close(done) }()
	<-c.closing
	other, err := pool.Acquire(t.Context(), "/cwd", "/other")
	close(c.finish)
	<-done
	if other != nil || err == nil || c.opens.Load() != 1 {
		t.Fatalf("opened %d while closing, err=%v", c.opens.Load(), err)
	}
	b, err := pool.Acquire(t.Context(), "/cwd", "/other")
	if err != nil {
		t.Fatal(err)
	}
	b.Release()
	if pool.Stats().Size != 0 {
		t.Fatal("slot not returned")
	}
}

func TestPoolCancelledAcquire(t *testing.T) {
	c := &controlledClient{opened: make(chan struct{}), resume: make(chan struct{})}
	pool := NewProcessPool(c, 2)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { _, err := pool.Acquire(ctx, "/cwd", "/first"); done <- err }()
	<-c.opened
	cancel()
	close(c.resume)
	if err := <-done; !errors.Is(err, context.Canceled) || pool.Stats().Size != 0 {
		t.Errorf("published after cancel: %v %+v", err, pool.Stats())
	}
	if _, err := pool.Acquire(ctx, "/cwd", "/other"); !errors.Is(err, context.Canceled) || c.opens.Load() != 1 {
		t.Errorf("started after cancel: %v opens=%d", err, c.opens.Load())
	}
}

func TestPoolCancelledWaiterDoesNotCancelOpener(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &controlledClient{opened: make(chan struct{}), resume: make(chan struct{})}
		pool := NewProcessPool(c, 1)
		first := make(chan *Acquired, 1)
		go func() { a, _ := pool.Acquire(t.Context(), "/cwd", "/first"); first <- a }()
		<-c.opened
		ctx, cancel := context.WithCancel(t.Context())
		result := make(chan error, 1)
		go func() { _, err := pool.Acquire(ctx, "/cwd", "/first"); result <- err }()
		synctest.Wait()
		cancel()
		err := <-result
		close(c.resume)
		a := <-first
		if !errors.Is(err, context.Canceled) || a == nil || c.opens.Load() != 1 {
			t.Fatalf("wait error=%v opens=%d", err, c.opens.Load())
		}
		a.Release()
		if err := pool.Shutdown(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

type cancelOpenClient struct {
	entered chan struct{}
	unblock chan struct{}
}

func (c *cancelOpenClient) OpenSession(ctx context.Context, _, _ string) (HostSession, error) {
	close(c.entered)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.unblock:
		return nil, errors.New("unexpected manual unblock")
	}
}

func TestPoolShutdownCancelsPendingHandshake(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &cancelOpenClient{make(chan struct{}), make(chan struct{})}
		pool := NewProcessPool(c, 1)
		done := make(chan error, 1)
		go func() { _, err := pool.Acquire(t.Context(), "/cwd", ""); done <- err }()
		<-c.entered
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		err := pool.Shutdown(ctx)
		close(c.unblock)
		if openErr := <-done; err != nil || !errors.Is(openErr, context.Canceled) {
			t.Fatalf("shutdown=%v handshake=%v", err, openErr)
		}
	})
}

func TestPoolShutdownWaitsForLateOpen(t *testing.T) {
	c := &controlledClient{opened: make(chan struct{}), resume: make(chan struct{}), closing: make(chan struct{}), finish: make(chan struct{})}
	pool := NewProcessPool(c, 1)
	done := make(chan error, 1)
	go func() { _, err := pool.Acquire(t.Context(), "/cwd", "/first"); done <- err }()
	<-c.opened
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	err := pool.Shutdown(ctx)
	close(c.resume)
	select {
	case <-c.closing:
	case <-time.After(2 * time.Second):
		t.Fatal("late session not closed")
	}
	close(c.finish)
	if openErr := <-done; openErr == nil {
		t.Fatal("late handshake was published")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("shutdown reported completion before handoff: %v", err)
	}
	if err := pool.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
}
