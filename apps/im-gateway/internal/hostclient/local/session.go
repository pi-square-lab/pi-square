// Package local implements hostclient.HostClient by spawning the
// `pi-square --mode rpc` binary as a subprocess and speaking the
// JSON-line protocol documented in packages/coding-agent/docs/rpc.md.
//
// Lifecycle (one HostSession = one subprocess = one session.sqlite file):
//
//	OpenSession:
//	    1. exec.Command("pi-square", "--mode", "rpc", "--session", path)
//	    2. Pipe stdin / stdout / stderr.
//	    3. Start the reader goroutine that consumes stdout JSON lines and
//	       routes them to either the responses or events channel.
//	    4. Handshake: send a get_state command and wait for the matching
//	       response within HandshakeTimeout. If the process exits first,
//	       inspect early stdout / stderr for the structured startup lock
//	       error emitted by main.ts and return ErrSessionLocked.
//	    5. Return the live session.
//
//	Send:
//	    Register the pending ID, write one JSON line, then wait on its channel.
//
//	Events:
//	    Returned to the bridge as a read-only channel. The reader goroutine
//	    closes the channel on subprocess exit.
//
//	Close:
//	    Send abort (ignoring errors) → close stdin → wait for subprocess
//	    exit up to CloseTimeout → SIGKILL fallback → drain reader goroutine.
package local

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"pi-square-im-gateway/internal/config"
	"pi-square-im-gateway/internal/hostclient"
)

// session implements hostclient.HostSession backed by one coding-agent
// subprocess.
type session struct {
	cwd         string
	sessionPath string

	// resolvedSessionPath is the session.sqlite file the agent actually ended up
	// using. Captured from the handshake get_state response. May differ from
	// sessionPath when the caller passed empty (signaling "let agent create
	// a fresh session"). SessionPath() returns this when set, falling back
	// to the original input.
	resolvedMu          sync.Mutex
	resolvedSessionPath string

	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stderr *bytes.Buffer // captured for error reporting on early exit

	// pending request correlation
	pendingMu sync.Mutex
	pending   map[string]chan hostclient.Response
	nextID    atomic.Uint64

	// events delivered to the bridge
	events chan hostclient.AgentEvent

	// reader goroutine signals exit + final exit error here
	exited chan struct{}
	exitMu sync.Mutex
	exitOK bool

	writeOnce   sync.Once
	writeGate   chan struct{}
	brokenInput bool // 仅在持有 writeGate 时访问；半帧后连退出命令也不能追加。
	closing     atomic.Bool
	closeOnce   sync.Once
	closeErr    error

	closeTimeout time.Duration
}

// Compile-time check that *session satisfies the public interface.
var _ hostclient.HostSession = (*session)(nil)

// SessionPath implements hostclient.HostSession. Returns the agent's
// real session file (captured from get_state during handshake) when known,
// otherwise the input path passed to OpenSession.
func (s *session) SessionPath() string {
	s.resolvedMu.Lock()
	defer s.resolvedMu.Unlock()
	if s.resolvedSessionPath != "" {
		return s.resolvedSessionPath
	}
	return s.sessionPath
}

// setResolvedSessionPath records the agent's actual session file path.
// Called from the handshake after parsing the get_state response.
func (s *session) setResolvedSessionPath(path string) {
	s.resolvedMu.Lock()
	defer s.resolvedMu.Unlock()
	s.resolvedSessionPath = path
}

// Events implements hostclient.HostSession.
func (s *session) Events() <-chan hostclient.AgentEvent { return s.events }

// Send implements hostclient.HostSession. Generates an ID if cmd.ID is empty.
func (s *session) Send(ctx context.Context, cmd hostclient.Command) (hostclient.Response, error) {
	if err := ctx.Err(); err != nil {
		return hostclient.Response{}, contextFailure(err, cmd.Type)
	}
	if cmd.ID == "" {
		cmd.ID = "im-" + strconv.FormatUint(s.nextID.Add(1), 10)
	}

	respCh := make(chan hostclient.Response, 1)
	s.pendingMu.Lock()
	if s.pending == nil || s.closing.Load() {
		s.pendingMu.Unlock()
		return hostclient.Response{}, newHostFailure(
			hostclient.FailureCodeClientClosed,
			commandPhase(cmd.Type),
			hostclient.FailureUserAction,
			"hostclient/local: session is closed",
			nil,
		)
	}
	if _, exists := s.pending[cmd.ID]; exists {
		s.pendingMu.Unlock()
		return hostclient.Response{}, newHostFailure(hostclient.FailureCodeInvalidRequest, commandPhase(cmd.Type), hostclient.FailureUserAction, "hostclient/local: command ID already pending", nil)
	}
	s.pending[cmd.ID] = respCh
	s.pendingMu.Unlock()

	defer func() {
		s.pendingMu.Lock()
		delete(s.pending, cmd.ID)
		s.pendingMu.Unlock()
	}()

	if err := s.writeCommand(ctx, cmd, false); err != nil {
		return hostclient.Response{}, err
	}

	select {
	case resp := <-respCh:
		if !resp.Success {
			return resp, failureFromResponse(resp, commandPhase(cmd.Type))
		}
		return resp, nil
	case <-s.exited:
		return hostclient.Response{}, newHostFailure(
			hostclient.FailureCodeProcessExited,
			commandPhase(cmd.Type),
			hostclient.FailureRestartSession,
			fmt.Sprintf("hostclient/local: subprocess exited before response (id=%s, type=%s): %s", cmd.ID, cmd.Type, s.tailStderr()),
			nil,
		)
	case <-ctx.Done():
		return hostclient.Response{}, contextFailure(ctx.Err(), cmd.Type)
	}
}

func (s *session) writeCommand(ctx context.Context, cmd hostclient.Command, shutdown bool) error {
	if err := ctx.Err(); err != nil {
		return contextFailure(err, cmd.Type)
	}
	if !shutdown && s.closing.Load() {
		return closedInput(cmd.Type)
	}
	payload := map[string]any{
		"id":   cmd.ID,
		"type": cmd.Type,
	}
	for k, v := range cmd.Data {
		// Don't let Data clobber the protocol's reserved keys.
		if k == "id" || k == "type" {
			continue
		}
		payload[k] = v
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return newHostFailure(
			hostclient.FailureCodeInvalidRequest,
			commandPhase(cmd.Type),
			hostclient.FailureUserAction,
			fmt.Sprintf("hostclient/local: marshal command: %v", err),
			err,
		)
	}
	raw = append(raw, '\n')

	// 在管道外排队，避免调用方已取消却仍在另一次长写入之后派发。
	s.writeOnce.Do(func() { s.writeGate = make(chan struct{}, 1) })
	select {
	case s.writeGate <- struct{}{}:
		defer func() { <-s.writeGate }()
	case <-ctx.Done():
		return contextFailure(ctx.Err(), cmd.Type)
	case <-s.exited:
		return closedInput(cmd.Type)
	}
	if err := ctx.Err(); err != nil {
		return contextFailure(err, cmd.Type)
	}
	if s.brokenInput || (!shutdown && s.closing.Load()) {
		return closedInput(cmd.Type)
	}
	select {
	case <-s.exited:
		return closedInput(cmd.Type)
	default:
	}
	// 普通文件管道不一定支持写截止时间。只在已经进入写入且取消后仍不返回时
	// 退休进程；部分帧不能安全重试。回调退出前不允许下一条命令占用该管道。
	finished := make(chan struct{})
	stopped := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(stopped)
		select {
		case <-finished:
		case <-time.After(s.closeTimeout):
			s.closing.Store(true)
			if s.cmd != nil && s.cmd.Process != nil {
				_ = s.cmd.Process.Kill()
			}
		}
	})
	n, err := s.stdin.Write(raw)
	close(finished)
	if !stop() {
		<-stopped
	}
	if n != len(raw) && err == nil {
		err = io.ErrShortWrite
	}
	if err != nil {
		s.brokenInput = true
		s.closing.Store(true)
		return newHostFailure(
			hostclient.FailureCodeProcessIOFailed,
			commandPhase(cmd.Type),
			hostclient.FailureRestartSession,
			fmt.Sprintf("hostclient/local: write stdin: %v", err),
			err,
		)
	}
	return nil
}

// SendNoReply implements hostclient.HostSession. Writes the command to
// stdin and returns immediately without registering a pending channel.
// Used for fire-and-forget host→agent commands like `host_response`,
// which the agent consumes but does not echo back as a `response`.
func (s *session) SendNoReply(ctx context.Context, cmd hostclient.Command) error {
	return s.writeCommand(ctx, cmd, false)
}

func closedInput(command string) error {
	return newHostFailure(hostclient.FailureCodeClientClosed, commandPhase(command), hostclient.FailureRestartSession, "hostclient/local: session input closed", nil)
}

// Close implements hostclient.HostSession.
func (s *session) Close() error {
	s.closeOnce.Do(func() {
		s.closing.Store(true)
		// 写满的管道可能连 abort 都无法接收。先启动截止计时，再尝试正常退出；
		// 强制终止只作用于本会话的子进程，仍须等待 Wait 的实际退出证据。
		fired := make(chan struct{})
		timer := time.AfterFunc(s.closeTimeout, func() {
			defer close(fired)
			if s.cmd != nil && s.cmd.Process != nil {
				_ = s.cmd.Process.Kill()
			}
		})
		_ = s.writeCommand(context.Background(), hostclient.Command{ID: "im-close-abort", Type: hostclient.CommandTypeAbort}, true)
		_ = s.stdin.Close()
		<-s.exited
		forcedKill := !timer.Stop()
		if forcedKill {
			<-fired
		}

		// 进程退出后不再接收新请求。
		s.pendingMu.Lock()
		s.pending = nil
		s.pendingMu.Unlock()

		s.exitMu.Lock()
		ok := s.exitOK
		s.exitMu.Unlock()
		if forcedKill {
			s.closeErr = newHostFailure(
				hostclient.FailureCodeShutdownTimeout,
				hostclient.FailurePhaseShutdown,
				hostclient.FailureRestartSession,
				fmt.Sprintf("hostclient/local: shutdown timed out after %v", s.closeTimeout),
				nil,
			)
		} else if !ok {
			s.closeErr = newHostFailure(
				hostclient.FailureCodeProcessExited,
				hostclient.FailurePhaseShutdown,
				hostclient.FailureRestartSession,
				fmt.Sprintf("hostclient/local: subprocess exited non-zero: %s", s.tailStderr()),
				nil,
			)
		}
	})
	return s.closeErr
}

// readerLoop runs in its own goroutine consuming stdout. It dispatches each
// JSON line to either the pending-response map (for `{type:"response", id}`)
// or to the events channel (for everything else, including responses without
// an id which are treated as out-of-band events).
//
// The loop terminates when stdout closes (subprocess exited or pipe closed).
func (s *session) readerLoop(stdout io.ReadCloser) {
	defer close(s.events)

	// Optional debug tee: if PI_SQUARE_IM_GATEWAY_DEBUG_AGENT_STDOUT is set, mirror
	// every line we read to that file BEFORE parsing. Used for diagnosing
	// "agent only emitted N tokens then stopped" type bugs without having
	// to instrument the bridge or guess at the JSON shapes.
	var debugTee *os.File
	if path := os.Getenv("PI_SQUARE_IM_GATEWAY_DEBUG_AGENT_STDOUT"); path != "" {
		root, err := config.GatewayRoot()
		if err == nil {
			err = config.ValidatePath(root, path, false)
		}
		var f *os.File
		if err == nil {
			f, err = os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		}
		if err == nil {
			debugTee = f
			defer debugTee.Close()
			fmt.Fprintf(debugTee, "\n=== session opened: cwd=%s sessionPath=%s pid=%d ===\n",
				s.cwd, s.sessionPath, os.Getpid())
		} else {
			fmt.Fprintf(os.Stderr, "im-gateway debug tee open failed: %v\n", err)
		}
	}

	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024) // allow large lines

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		if debugTee != nil {
			_, _ = debugTee.Write(line)
			_, _ = debugTee.Write([]byte{'\n'})
		}

		// Peek at type / id without fully decoding the payload twice.
		var head struct {
			Type           string                           `json:"type"`
			ID             string                           `json:"id"`
			Command        string                           `json:"command"`
			Success        *bool                            `json:"success"`
			Error          string                           `json:"error"`
			ErrorCode      hostclient.FailureCode           `json:"errorCode"`
			Phase          hostclient.FailurePhase          `json:"phase"`
			Recoverability hostclient.FailureRecoverability `json:"recoverability"`
			Data           json.RawMessage                  `json:"data"`
		}
		if err := json.Unmarshal(line, &head); err != nil {
			// Malformed line: surface as an error event but keep the loop
			// alive — coding-agent might recover.
			s.deliverEvent(hostclient.AgentEvent{
				Type: hostclient.AgentEventTypeError,
				Raw:  json.RawMessage(line),
			})
			continue
		}

		if head.Type == "response" && head.ID != "" {
			s.deliverResponse(head.ID, hostclient.Response{
				ID:             head.ID,
				Command:        head.Command,
				Success:        head.Success != nil && *head.Success,
				Error:          head.Error,
				ErrorCode:      head.ErrorCode,
				Phase:          head.Phase,
				Recoverability: head.Recoverability,
				Data:           decodeData(head.Data),
			})
			continue
		}

		// Treat everything else as a forward-only event. The bridge
		// switches on Type and ignores anything it doesn't understand.
		// This includes startup-time error responses without an id (e.g.
		// the structured lock error emitted by main.ts before runRpcMode).
		raw := make(json.RawMessage, len(line))
		copy(raw, line)
		s.deliverEvent(hostclient.AgentEvent{
			Type: head.Type,
			Raw:  raw,
		})
	}
}

func (s *session) deliverResponse(id string, resp hostclient.Response) {
	s.pendingMu.Lock()
	ch, ok := s.pending[id]
	s.pendingMu.Unlock()
	if !ok {
		return // late or duplicate; drop
	}
	select {
	case ch <- resp:
	default:
		// Receiver gone; drop.
	}
}

func (s *session) deliverEvent(ev hostclient.AgentEvent) {
	// 正常运行保留背压。进程已退出且 stdout 排空超时后，消费者可能已经退休。
	select {
	case s.events <- ev:
	case <-s.exited:
	}
}

func (s *session) markExited(err error) {
	s.exitMu.Lock()
	s.exitOK = err == nil
	s.exitMu.Unlock()
	close(s.exited)

	// Wake any in-flight Send calls.
	s.pendingMu.Lock()
	for id, ch := range s.pending {
		select {
		case ch <- hostclient.Response{
			ID:             id,
			Success:        false,
			Error:          "subprocess exited",
			ErrorCode:      hostclient.FailureCodeProcessExited,
			Recoverability: hostclient.FailureRestartSession,
		}:
		default:
		}
	}
	s.pendingMu.Unlock()
}

func (s *session) tailStderr() string {
	if s.stderr == nil {
		return ""
	}
	out := s.stderr.String()
	const limit = 2048
	if len(out) > limit {
		out = "..." + out[len(out)-limit:]
	}
	return out
}

func decodeData(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

// envWithoutDuplicates merges os.Environ with extra entries, last-write-wins.
// Reserved for future use; placeholder so cmd construction stays explicit.
func envWithoutDuplicates(extra map[string]string) []string {
	out := os.Environ()
	for k, v := range extra {
		out = append(out, k+"="+v)
	}
	return out
}
