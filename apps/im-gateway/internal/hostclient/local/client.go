package local

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"pi-square-im-gateway/internal/config"
	"pi-square-im-gateway/internal/hostclient"
)

// Options configures a Client. Zero values are replaced with the documented
// defaults from internal/config.
type Options struct {
	// 只在 Desktop 对照父进程环境验证随包规格后设置；独立模式固定使用 pi-square。
	Bin string

	// HandshakeTimeout bounds OpenSession.
	HandshakeTimeout time.Duration

	// CloseTimeout bounds Session.Close.
	CloseTimeout time.Duration

	ExtraEnv map[string]string

	// Durable scope 同时绑定固定的 cwd 和会话目录。
	SessionDir string

	BinPrefixArgs []string

	// EnableHostBridge appends `--enable-host-bridge` to the spawned
	// coding-agent subprocess argv. The flag tells coding-agent to
	// register the `im_send_attachment` tool and to accept `host_response`
	// commands on stdin (see packages/coding-agent/docs/rpc.md and
	// ADR-0006). Without it the agent has no way to call back into the
	// IM transport — the tool is invisible to the LLM.
	EnableHostBridge bool
}

const (
	defaultBin              = "pi-square"
	defaultHandshakeTimeout = 30 * time.Second
	defaultCloseTimeout     = 5 * time.Second
	// After the child exits, how long the reader gets to finish what is still
	// in the stdout pipe before exit is announced anyway. Normally EOF arrives
	// at once; this only bounds the case where something else holds the pipe.
	stdoutDrainTimeout = 2 * time.Second
)

// Client implements hostclient.HostClient by spawning coding-agent subprocesses.
type Client struct {
	opts Options
}

// New constructs a Client with the given options. Defaults are applied for
// any zero-valued fields.
func New(opts Options) *Client {
	if opts.Bin == "" {
		opts.Bin = defaultBin
	}
	if opts.HandshakeTimeout == 0 {
		opts.HandshakeTimeout = defaultHandshakeTimeout
	}
	if opts.CloseTimeout == 0 {
		opts.CloseTimeout = defaultCloseTimeout
	}
	return &Client{opts: opts}
}

// Compile-time interface conformance.
var _ hostclient.HostClient = (*Client)(nil)

// 两种启动方式都要过滤父环境和显式覆盖；其余变量仍由 os/exec 按平台规则取最后一项。
func cliEnvironment(extra map[string]string) []string {
	env := os.Environ()
	for name, value := range extra {
		env = append(env, name+"="+value)
	}
	return slices.DeleteFunc(env, func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		name = strings.ToUpper(name)
		return strings.HasPrefix(name, "TENGEN_") || strings.HasPrefix(name, "TENGEN2_")
	})
}

// OpenSession spawns the coding-agent subprocess and performs the handshake.
//
// Handshake protocol:
//  1. Spawn pi-square --mode rpc with cmd.Dir set to the conversation root.
//  2. Start the reader goroutine.
//  3. Send a get_state command and wait for the matching response within
//     HandshakeTimeout.
//  4. If the subprocess exits before the handshake completes, scan its
//     early output for the structured startup lock-error response emitted
//     by main.ts and return ErrSessionLocked. Otherwise return a generic
//     error wrapping the captured stderr.
func (c *Client) OpenSession(ctx context.Context, cwd, sessionPath string) (hostclient.HostSession, error) {
	if c.opts.EnableHostBridge {
		root, err := config.GatewayRoot()
		if err != nil {
			return nil, err
		}
		if cwd != filepath.Join(root, "conversation") || c.opts.SessionDir != filepath.Join(cwd, ".pi-square", "sessions") {
			return nil, errors.New("unexpected IM workspace")
		}
		if err := config.ValidateIMSession(c.opts.SessionDir, sessionPath); err != nil {
			return nil, err
		}
		if c.opts.ExtraEnv["ELECTRON_RUN_AS_NODE"] == "1" {
			if err := config.RequireExecutable(c.opts.Bin); err != nil {
				return nil, err
			}
			if err := config.RequireRegularFile(c.opts.BinPrefixArgs[0]); err != nil {
				return nil, err
			}
		}
		if err := os.MkdirAll(cwd, 0700); err != nil {
			return nil, err
		}
	}
	args := make([]string, 0, len(c.opts.BinPrefixArgs)+10)
	args = append(args, c.opts.BinPrefixArgs...)
	args = append(args, "--mode", "rpc")
	// Empty sessionPath means "create a new session in this cwd". coding-agent
	// expects --session to be omitted entirely in that case (passing it as
	// empty string causes argument parsing errors). We capture the actual
	// session file path the agent ends up using during the handshake's
	// get_state response, see session.handshake / session.resolvedSessionPath.
	if sessionPath != "" {
		args = append(args, "--session", sessionPath)
	}
	if c.opts.SessionDir != "" {
		args = append(args, "--session-dir", c.opts.SessionDir)
	}
	if c.opts.EnableHostBridge {
		args = append(args, "--scenario", "im-claw", "--enable-host-bridge")
	}
	cmd := exec.CommandContext(ctx, c.opts.Bin, args...)
	// cmd.Dir 也是 Durable 身份的一部分，不能再传第二套 cwd。
	cmd.Dir = cwd
	cmd.Env = cliEnvironment(c.opts.ExtraEnv)
	if c.opts.EnableHostBridge {
		cmd.Env = append(cmd.Env, "PI_SQUARE_HOME="+filepath.Dir(filepath.Dir(cwd)), "PI_SQUARE_CODING_AGENT_DIR=", "ELECTRON_RUN_AS_NODE="+c.opts.ExtraEnv["ELECTRON_RUN_AS_NODE"], "NODE_OPTIONS=", "NODE_PATH=", "PI_SQUARE_IM_DESKTOP_BIN=", "PI_SQUARE_IM_DESKTOP_PACKAGE_DIR=")
	}
	// Run in its own process group so SIGINT to the gateway doesn't
	// directly hit the subprocess (we use Close() to bring it down cleanly).
	prepareSysProcAttr(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, newHostFailure(hostclient.FailureCodeProcessIOFailed, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: stdin pipe: %v", err), err)
	}
	// Not cmd.StdoutPipe(): Wait closes that pipe as soon as the child exits,
	// discarding whatever the reader hasn't consumed yet — notably the
	// startup lock error, which the agent prints right before exiting. With
	// our own pipe the reader always reads to EOF, and exit is announced only
	// after it has (see the Wait goroutine below).
	stdout, stdoutW, err := os.Pipe()
	if err != nil {
		return nil, newHostFailure(hostclient.FailureCodeProcessIOFailed, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: stdout pipe: %v", err), err)
	}
	cmd.Stdout = stdoutW
	stderrBuf := &bytes.Buffer{}
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stdoutW.Close()
		return nil, newHostFailure(hostclient.FailureCodeProcessSpawnFailed, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: spawn coding-agent (%s): %v", c.opts.Bin, err), err)
	}
	// The child holds its own copy of the write end; ours would keep the
	// reader from ever seeing EOF.
	_ = stdoutW.Close()

	s := &session{
		cwd:          cwd,
		sessionPath:  sessionPath,
		cmd:          cmd,
		stdin:        stdin,
		stderr:       stderrBuf,
		pending:      make(map[string]chan hostclient.Response),
		events:       make(chan hostclient.AgentEvent, 256),
		exited:       make(chan struct{}),
		closeTimeout: c.opts.CloseTimeout,
	}

	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		defer func() { _ = stdout.Close() }()
		s.readerLoop(stdout)
	}()
	go func() {
		err := cmd.Wait()
		// Announce exit only once stdout is drained, so anything the child
		// printed before exiting is already in s.events / delivered to Send.
		select {
		case <-readerDone:
		case <-time.After(stdoutDrainTimeout):
			_ = stdout.Close()
		}
		s.markExited(err)
	}()

	err = s.handshake(ctx, c.opts.HandshakeTimeout)
	if err == nil && c.opts.EnableHostBridge {
		resolved := s.resolvedSessionPath
		if resolved == "" || sessionPath != "" && resolved != sessionPath {
			err = errors.New("pi-square did not confirm IM session identity")
		} else {
			err = config.ValidateIMSession(c.opts.SessionDir, resolved)
		}
	}
	if err != nil {
		// Bring the subprocess down so we don't leak.
		_ = stdin.Close()
		select {
		case <-s.exited:
		case <-time.After(2 * time.Second):
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			<-s.exited
		}
		return nil, err
	}

	return s, nil
}

// handshake sends get_state and waits for the response. If the subprocess
// exits before responding, the events channel is drained non-blockingly to
// look for the structured startup lock-error emitted by main.ts:
//
//	{"type":"response","command":"startup","success":false,"lockHolder":{...}}
//
// The lock error arrives BEFORE the process exits, and s.exited is only
// closed after stdout has been read to EOF, so by the time Send fails the
// event is already buffered.
//
// On a lock-error path the caller never gets a session and therefore
// never reads from events; draining is safe.
func (s *session) handshake(ctx context.Context, timeout time.Duration) error {
	handshakeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	resp, err := s.Send(handshakeCtx, hostclient.Command{
		Type: hostclient.CommandTypeGetState,
	})
	if err != nil {
		// Send already converted a correlated success:false response into a
		// TypedFailure. Preserve its wire code/phase/recoverability instead of
		// replacing it with a generic handshake failure.
		if resp.ID != "" && resp.Command != "" && !resp.Success {
			return err
		}
		if lockErr := s.detectStartupLockError(); lockErr != nil {
			return lockErr
		}
		select {
		case <-s.exited:
			return newHostFailure(hostclient.FailureCodeProcessExited, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: subprocess exited during handshake: %s", s.tailStderr()), err)
		default:
		}
		if errors.Is(err, context.DeadlineExceeded) {
			// The subprocess is still alive (otherwise the s.exited branch
			// above would have fired) but never answered get_state in time.
			// Its stderr is the only window into why — surface it instead of
			// swallowing it, so a child that hangs in startup (e.g. Electron
			// sandbox/GPU init on Linux) is diagnosable without re-spawning.
			if tail := s.tailStderr(); tail != "" {
				return newHostFailure(hostclient.FailureCodeHandshakeTimeout, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: handshake timed out after %v; subprocess stderr: %s", timeout, tail), err)
			}
			return newHostFailure(hostclient.FailureCodeHandshakeTimeout, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: handshake timed out after %v", timeout), err)
		}
		return newHostFailure(hostclient.FailureCodeCommandFailed, hostclient.FailurePhaseStartup, hostclient.FailureRetrySafe, fmt.Sprintf("hostclient/local: handshake failed: %v", err), err)
	}
	if !resp.Success {
		return failureFromResponse(resp, hostclient.FailurePhaseStartup)
	}
	// Capture the session file path the agent ended up using. This is
	// either the explicit --session we passed or, when we passed nothing,
	// the fresh path the agent generated. The router needs this so it can
	// persist a stable (user, project) → sessionPath mapping after the
	// first message.
	if resp.Data != nil {
		if sf, ok := resp.Data["sessionFile"].(string); ok && sf != "" {
			s.setResolvedSessionPath(sf)
		}
	}
	return nil
}

// detectStartupLockError scans the events channel (non-blockingly) for the
// structured startup lock error emitted before the Runtime accepts commands.
// The shape is:
//
//	{"type":"response","command":"startup","success":false,
//	 "error":"...","lockHolder":{"pid":...,"hostname":"...","openedAt":"..."}}
//
// Because main.ts emits this BEFORE runRpcMode and s.exited waits for the
// reader to reach EOF, by the time handshake's Send fails the line is
// already in the events channel (the reader goroutine routes id-less
// responses to events).
func (s *session) detectStartupLockError() *hostclient.ErrSessionLocked {
	// Drain whatever's currently in the events channel non-blockingly.
	for {
		select {
		case ev, ok := <-s.events:
			if !ok {
				return nil
			}
			if lockErr := parseStartupLockError(ev); lockErr != nil {
				lockErr.SessionPath = s.sessionPath
				return lockErr
			}
		default:
			return nil
		}
	}
}

func parseStartupLockError(ev hostclient.AgentEvent) *hostclient.ErrSessionLocked {
	if ev.Type != "response" {
		return nil
	}
	var raw struct {
		Type       string `json:"type"`
		Command    string `json:"command"`
		Success    bool   `json:"success"`
		LockHolder *struct {
			PID      int    `json:"pid"`
			Hostname string `json:"hostname"`
			OpenedAt string `json:"openedAt"`
		} `json:"lockHolder"`
	}
	if err := json.Unmarshal(ev.Raw, &raw); err != nil {
		return nil
	}
	if raw.Command != "startup" || raw.Success || raw.LockHolder == nil {
		return nil
	}
	return &hostclient.ErrSessionLocked{
		Holder: hostclient.LockHolder{
			PID:      raw.LockHolder.PID,
			Hostname: raw.LockHolder.Hostname,
			OpenedAt: raw.LockHolder.OpenedAt,
		},
	}
}
