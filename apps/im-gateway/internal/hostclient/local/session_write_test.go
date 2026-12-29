package local

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"pi-square-im-gateway/internal/hostclient"
)

func TestCanceledSessionWrites(t *testing.T) {
	w := &bufferWriteCloser{}
	s := &session{stdin: w, pending: make(map[string]chan hostclient.Response), exited: make(chan struct{})}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := s.Send(ctx, hostclient.Command{Type: "prompt"})
	assertTypedFailure(t, err, hostclient.FailureCodeRequestCancelled, hostclient.FailurePhaseTurn, hostclient.FailureContinueSession)
	err = s.SendNoReply(ctx, hostclient.Command{Type: "host_response", ID: "old"})
	if !errors.Is(err, context.Canceled) || w.Len() != 0 || len(s.pending) != 0 {
		t.Fatalf("after cancellation: err=%v bytes=%d pending=%d", err, w.Len(), len(s.pending))
	}
}

func TestDuplicateRequestKeepsOriginalResponse(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := &bufferWriteCloser{}
		s := &session{stdin: w, pending: make(map[string]chan hostclient.Response), exited: make(chan struct{})}
		done := make(chan error, 1)
		cmd := hostclient.Command{Type: "prompt", ID: "one"}
		go func() { _, err := s.Send(t.Context(), cmd); done <- err }()
		synctest.Wait()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		_, err := s.Send(ctx, cmd)
		s.deliverResponse(cmd.ID, hostclient.Response{ID: cmd.ID, Success: true})
		synctest.Wait()
		if len(done) == 0 {
			s.markExited(nil)
		}
		if firstErr := <-done; firstErr != nil || strings.Count(w.String(), "\n") != 1 {
			t.Errorf("first=%v commands=%d", firstErr, strings.Count(w.String(), "\n"))
		}
		assertTypedFailure(t, err, hostclient.FailureCodeInvalidRequest, hostclient.FailurePhaseTurn, hostclient.FailureUserAction)
	})
}

type shortInput struct {
	bufferWriteCloser
	closed chan struct{}
}

func (w *shortInput) Close() error { close(w.closed); return nil }
func (w *shortInput) Write(data []byte) (int, error) {
	return w.bufferWriteCloser.Write(data[:len(data)-1])
}

func TestPartialFramePreventsFurtherWrites(t *testing.T) {
	w := &shortInput{}
	s := &session{stdin: w, pending: make(map[string]chan hostclient.Response), exited: make(chan struct{})}
	err := s.SendNoReply(t.Context(), hostclient.Command{Type: "host_response", ID: "one"})
	if !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
	n := w.Len()
	if err := s.SendNoReply(t.Context(), hostclient.Command{Type: "host_response", ID: "two"}); err == nil || w.Len() != n {
		t.Fatal("appended frame after broken input")
	}
	started := make(chan struct{})
	w.closed = started
	s.closeTimeout = time.Second
	go func() { <-started; s.markExited(nil) }()
	if err := s.Close(); err != nil || w.Len() != n {
		t.Fatalf("appended shutdown frame to broken input: %v", err)
	}
}

type gatedInput struct {
	once    sync.Once
	entered chan struct{}
	resume  chan struct{}
	writes  chan string
}

func (w *gatedInput) Write(data []byte) (int, error) {
	first := false
	w.once.Do(func() { first = true; close(w.entered) })
	if first {
		<-w.resume
	}
	w.writes <- string(data)
	return len(data), nil
}
func (w *gatedInput) Close() error { return nil }

func TestQueuedSessionWriteCancelled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := &gatedInput{entered: make(chan struct{}), resume: make(chan struct{}), writes: make(chan string, 2)}
		s := &session{stdin: w, pending: make(map[string]chan hostclient.Response), exited: make(chan struct{})}
		first := make(chan error, 1)
		go func() { first <- s.SendNoReply(t.Context(), hostclient.Command{Type: "host_response", ID: "first"}) }()
		<-w.entered
		ctx, cancel := context.WithCancel(t.Context())
		second := make(chan error, 1)
		go func() { second <- s.SendNoReply(ctx, hostclient.Command{Type: "host_response", ID: "second"}) }()
		synctest.Wait()
		cancel()
		synctest.Wait()
		completed := len(second) > 0
		close(w.resume)
		if err := <-first; err != nil {
			t.Fatal(err)
		}
		if err := <-second; !completed || !errors.Is(err, context.Canceled) || len(w.writes) != 1 {
			t.Fatalf("cancel returned=%v err=%v writes=%d", completed, err, len(w.writes))
		}
	})
}

func TestClosingSessionRejectsNewCommands(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := &gatedInput{entered: make(chan struct{}), resume: make(chan struct{}), writes: make(chan string, 2)}
		s := &session{stdin: w, pending: make(map[string]chan hostclient.Response), exited: make(chan struct{}), closeTimeout: time.Second}
		done := make(chan error, 1)
		go func() { done <- s.Close() }()
		<-w.entered
		result := make(chan error, 1)
		go func() { result <- s.SendNoReply(t.Context(), hostclient.Command{Type: "host_response", ID: "late"}) }()
		synctest.Wait()
		promptRejection := len(result) == 1
		close(w.resume)
		s.markExited(nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if err := <-result; !promptRejection || err == nil || len(w.writes) != 1 {
			t.Fatalf("prompt rejection=%v err=%v frames=%d", promptRejection, err, len(w.writes))
		}
	})
}

// 子进程只完成握手，不再读 stdin。超时是清理兜底，不用作测试同步点。
func TestStopReadingAgent(t *testing.T) {
	if os.Getenv("PI_SQUARE_TEST_STOP_READING") != "1" {
		return
	}
	var request struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&request); err != nil {
		os.Exit(2)
	}
	fmt.Printf(`{"type":"response","command":"get_state","success":true,"id":%q}`+"\n", request.ID)
	<-time.After(30 * time.Second)
}

type observedInput struct {
	io.WriteCloser
	once    sync.Once
	entered chan struct{}
}

func (w *observedInput) Write(data []byte) (int, error) {
	w.once.Do(func() { close(w.entered) })
	return w.WriteCloser.Write(data)
}

func blockedInput(t *testing.T) (*session, context.CancelFunc, <-chan error) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	c := New(Options{Bin: exe, BinPrefixArgs: []string{"-test.run=^TestStopReadingAgent$", "--"}, ExtraEnv: map[string]string{"PI_SQUARE_TEST_STOP_READING": "1", "PI_SQUARE_IM_GATEWAY_DEBUG_AGENT_STDOUT": ""}, CloseTimeout: 150 * time.Millisecond})
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	h, err := c.OpenSession(ctx, root, filepath.Join(root, "fixture.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	s := h.(*session)
	w := &observedInput{WriteCloser: s.stdin, entered: make(chan struct{})}
	s.stdin = w
	write := make(chan error, 1)
	writeCtx, stop := context.WithCancel(ctx)
	go func() {
		write <- s.SendNoReply(writeCtx, hostclient.Command{Type: "host_response", ID: "large", Data: map[string]any{"data": strings.Repeat("a", 2<<20)}})
	}()
	<-w.entered
	return s, stop, write
}

func TestCanceledBlockedCommandRetiresSession(t *testing.T) {
	s, stop, write := blockedInput(t)
	stop()
	select {
	case err := <-write:
		assertTypedFailure(t, err, hostclient.FailureCodeProcessIOFailed, hostclient.FailurePhaseCommand, hostclient.FailureRestartSession)
	case <-time.After(3 * time.Second):
		_ = s.Close()
		t.Fatal("blocked command still writing after cancellation")
	}
	if err := s.Close(); err == nil {
		t.Fatal("forced retirement reported graceful close")
	}
}

func TestCloseCoversBlockedPipe(t *testing.T) {
	s, cancel, write := blockedInput(t)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.Close() }()
	select {
	case err := <-done:
		assertTypedFailure(t, err, hostclient.FailureCodeShutdownTimeout, hostclient.FailurePhaseShutdown, hostclient.FailureRestartSession)
	case <-time.After(3 * time.Second):
		_ = s.cmd.Process.Kill()
		<-done
		t.Fatal("close timeout did not cover blocked stdin")
	}
	if err := <-write; err == nil {
		t.Fatal("blocked input reported success")
	}
	select {
	case <-s.exited:
	default:
		t.Fatal("reported closure before physical exit")
	}
}
