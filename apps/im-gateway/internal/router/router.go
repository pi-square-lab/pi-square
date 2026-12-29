package router

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"pi-square-im-gateway/internal/bridge"
	"pi-square-im-gateway/internal/command"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/state"
	"pi-square-im-gateway/internal/transport"
)

// Router is the gateway's central message dispatcher. It implements
// transport.MessageHandler so transports can hand it inbound messages
// directly. The router decides whether each message is a slash-command
// (delegated to command.Router) or a normal prompt (forwarded to the
// agent via hostclient + bridge).
//
// All sessions live in conversationCwd (desktop-app's virtual "对话"
// project). Per-(user, chatID) goroutine: each unique conversation gets
// its own processing goroutine, so messages from the same user in the
// same chat are handled in arrival order without holding a global lock.
// Messages from different conversations run in parallel.
type Router struct {
	tr              transport.Transport
	ctx             context.Context
	cancel          context.CancelFunc
	commands        *command.Router
	state           state.Store
	pool            *hostclient.ProcessPool
	conversationCwd string

	mu     sync.Mutex
	queues map[string]chan transport.InboundMessage
	closed bool
	// onDeliveryChat reports chats proposed as the automation delivery target
	// (see SetDeliveryChatHandler).
	onDeliveryChat DeliveryChatHandler

	wg sync.WaitGroup
}

// New constructs a Router. None of the arguments may be nil; conversationCwd
// must be an absolute path (the cwd of desktop-app's default "对话" project).
func New(
	tr transport.Transport,
	commands *command.Router,
	st state.Store,
	pool *hostclient.ProcessPool,
	conversationCwd string,
) *Router {
	ctx, cancel := context.WithCancel(context.Background())
	return &Router{
		ctx:             ctx,
		cancel:          cancel,
		tr:              tr,
		commands:        commands,
		state:           st,
		pool:            pool,
		conversationCwd: conversationCwd,
		queues:          make(map[string]chan transport.InboundMessage),
	}
}

// Compile-time interface conformance.
var _ transport.MessageHandler = (*Router)(nil)

// HandleInbound enqueues the message onto the per-conversation goroutine.
// Returns immediately; processing is asynchronous.
func (r *Router) HandleInbound(ctx context.Context, msg transport.InboundMessage) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return fmt.Errorf("router: shut down")
	}

	key := convKey(msg.UserID, msg.ChatID)
	// Every private message is proposed, not only the first: the host ignores
	// proposals while a target is set, and after the user clears it the next
	// private message must be able to fill it again.
	onDeliveryChat := r.onDeliveryChat
	offer := onDeliveryChat != nil && msg.Private && msg.ActionID == "" && msg.ChatID != ""
	q, ok := r.queues[key]
	if !ok {
		q = make(chan transport.InboundMessage, 32)
		r.queues[key] = q
		r.wg.Add(1)
		// SDK 单条消息的回调可能先于本轮结束，不能用它管理后续会话。
		go r.processConversation(r.ctx, q)
	}
	r.mu.Unlock()

	if offer {
		onDeliveryChat(msg.ChatID, msg.UserID, false)
	}

	if err := r.ctx.Err(); err != nil {
		return err
	}
	select {
	case q <- msg:
		return r.ctx.Err()
	case <-r.ctx.Done():
		return r.ctx.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Shutdown 取消本连接的在途工作并等待交锁。入队者可能仍在锁外，不能关闭其发送通道。
func (r *Router) Shutdown() {
	r.mu.Lock()
	r.closed = true
	r.queues = nil
	r.mu.Unlock()
	r.cancel()
	r.wg.Wait()
}

func convKey(userID, chatID string) string {
	return userID + "::" + chatID
}

// processConversation drains one queue, implementing the live-turn state
// machine (ADR-0010). A message received while no turn is active (IDLE) is
// either a slash-command (handled inline, no turn) or the seed of a new turn.
// Messages that arrive while a turn is live fold into it — merged into the
// initial prompt during the acquire window, or steered into the running agent
// afterwards. The turn ends at agent_end; the next message starts a fresh one.
func (r *Router) processConversation(ctx context.Context, queue chan transport.InboundMessage) {
	defer r.wg.Done()

	// pending carries a message that was dequeued but turned out to belong to
	// the next turn — set by runTurn when a turn ends in the narrow window
	// between dequeue and fold. nil the rest of the time.
	var pending *transport.InboundMessage
	for {
		var seed transport.InboundMessage
		if pending != nil {
			seed, pending = *pending, nil
		} else {
			select {
			case <-ctx.Done():
				return
			case seed = <-queue:
			}
		}

		if ctx.Err() != nil {
			return
		}
		// IDLE: a slash-command is handled here and does not start a turn.
		handled, err := r.tryCommand(ctx, seed)
		if err != nil {
			r.replyError(ctx, seed.ChatID, err)
			continue
		}
		if handled {
			continue
		}

		next, err := r.runTurn(ctx, queue, seed)
		if err != nil {
			r.replyError(ctx, seed.ChatID, err)
		}
		pending = next
	}
}

// tryCommand dispatches msg through the command router. handled=true means it
// was a slash-command (already executed, reply sent); handled=false means it's
// a normal prompt that should seed or fold into a turn. Slash-commands are only
// recognized in IDLE — messages folded into a live turn are never dispatched
// here (ADR-0010), they go to the agent as plain text.
func (r *Router) tryCommand(ctx context.Context, msg transport.InboundMessage) (bool, error) {
	env := command.Env{
		UserID:          msg.UserID,
		ChatID:          msg.ChatID,
		ConversationCwd: r.conversationCwd,
		State:           r.state,
		HostPool:        r.pool,
	}
	r.mu.Lock()
	if onDeliveryChat := r.onDeliveryChat; onDeliveryChat != nil {
		env.ChooseDeliveryChat = func() { onDeliveryChat(msg.ChatID, msg.UserID, true) }
	}
	r.mu.Unlock()
	res, err := r.commands.Dispatch(ctx, env, msg.Text)
	if err != nil {
		return false, err
	}
	if res.Reply.Text != "" || len(res.Reply.Blocks) > 0 {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if _, err := r.tr.SendMessage(ctx, msg.ChatID, res.Reply); err != nil {
			return false, err
		}
	}
	return !res.NotACommand, nil
}

// runTurn drives one live turn (ADR-0010): look up the (user, chat) session,
// acquire a HostSession, send the seed prompt (merging any messages that
// arrived during the acquire window), run the Bridge in its own goroutine, and
// fold any further inbound messages into the running agent via steer until the
// agent reaches agent_end. Returns a non-nil *message when a dequeued message
// turned out to belong to the next turn (the turn ended before it could be
// folded), so the caller seeds the next turn with it instead of losing it.
func (r *Router) runTurn(
	ctx context.Context,
	queue chan transport.InboundMessage,
	seed transport.InboundMessage,
) (*transport.InboundMessage, error) {
	entry, found, err := r.state.GetSession(ctx, seed.UserID, seed.ChatID)
	if err != nil {
		return nil, fmt.Errorf("load IM route: %w", err)
	}
	if found && (entry.UserID != seed.UserID || entry.ChatID != seed.ChatID) {
		return nil, errors.New("invalid IM route")
	}
	// /new 的空路径是显式重置，不是一次恢复请求。
	found = found && entry.SessionPath != ""
	acq, err := r.pool.Acquire(ctx, r.conversationCwd, entry.SessionPath)
	if err != nil {
		return nil, fmt.Errorf("acquire session: %w", err)
	}
	defer acq.Release()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	// 唯一可登记的路径来自首次握手；恢复必须精确命中，不能切族或迁移。
	real := acq.Session.SessionPath()
	if real == "" || found && entry.SessionPath != real {
		_ = acq.Discard()
		return nil, errors.New("IM session identity mismatch")
	}
	if !found {
		if err := r.state.SetSession(ctx, state.SessionEntry{
			UserID:      seed.UserID,
			ChatID:      seed.ChatID,
			SessionPath: real,
		}); err != nil {
			_ = acq.Discard()
			return nil, fmt.Errorf("save IM route: %w", err)
		}
	}
	// Acquire window (ADR-0010): cold-start latency is a free coalescing
	// window — no debounce timer. Drain whatever already queued during Acquire
	// and merge it into the seed prompt so a burst of messages becomes one.
	prompt := buildPromptMessage(seed)
	// 每条有平台 ID 的来件单独持有 Durable 收据，不能与同批其他消息共用防重键。
	messageID := receiptID(seed)
	var next *transport.InboundMessage
drain:
	for messageID == "" {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case m := <-queue:
			if receiptID(m) != "" {
				next = &m
				break drain
			}
			prompt += "\n" + buildPromptMessage(m)
		default:
			break drain
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data := map[string]any{"message": prompt}
	if messageID != "" {
		data["messageId"] = messageID
	}
	if _, err := acq.Session.Send(ctx, hostclient.Command{Type: hostclient.CommandTypePrompt, Data: data}); err != nil {
		discardRestartRequiredSession(acq, err)
		return next, fmt.Errorf("send prompt: %w", err)
	}

	br := bridge.New(r.tr, seed.ChatID)
	// Reply anchoring + status reactions target the message that triggered
	// the turn (best-effort; only used on platforms that support it).
	br.SetInboundRef(seed.MessageID)
	// host_request → host_response reverse RPC. The bridge invokes this
	// when the agent's `im_send_attachment` tool fires; we route the
	// command back to the same coding-agent subprocess via the session's
	// stdin. SendNoReply because the agent never echoes a `response`
	// frame for host_response — registering a pending entry would leak.
	session := acq.Session
	br.SetHostResponder(func(rctx context.Context, cmd hostclient.Command) error {
		return session.SendNoReply(rctx, cmd)
	})
	if messageID != "" || next != nil {
		err := br.Run(ctx, session.Events())
		discardRestartRequiredSession(acq, err)
		return next, err
	}
	// The bridge consumes events until agent_end (then returns). Running it in
	// its own goroutine lets this loop keep draining the queue and steering
	// folds into the still-streaming agent — a steered message defers agent_end
	// so the bridge keeps producing into the same turn (one reply).
	done := make(chan error, 1)
	bridgeCtx, stopBridge := context.WithCancel(ctx)
	defer stopBridge()
	go func() { done <- br.Run(bridgeCtx, session.Events()) }()

	for {
		select {
		case err := <-done:
			discardRestartRequiredSession(acq, err)
			return nil, err
		case <-ctx.Done():
			<-done
			return nil, ctx.Err()
		case m := <-queue:
			// A message arrived during the live turn. If the turn just ended,
			// hand it back as the next turn's seed rather than steering it into
			// an agent that is no longer listening.
			select {
			case err := <-done:
				discardRestartRequiredSession(acq, err)
				return &m, err
			default:
			}
			if ctx.Err() != nil {
				<-done
				return nil, ctx.Err()
			}
			if receiptID(m) != "" {
				err := <-done
				discardRestartRequiredSession(acq, err)
				return &m, err
			}
			if err := r.steer(ctx, session, m); err != nil && discardRestartRequiredSession(acq, err) {
				stopBridge()
				<-done
				return nil, err
			}
		}
	}
}

// steer folds a message into the running agent. Sent as a prompt with
// streamingBehavior "steer" so coding-agent queues it as a steering message
// while streaming, or — if the turn ended in the meantime — runs it as a fresh
// prompt (see rpc-mode.ts). A failed fold is non-fatal and intentionally not
// surfaced to the user: it only happens on a dead session, which the bridge's
// done error reports anyway.
func (r *Router) steer(ctx context.Context, session hostclient.HostSession, msg transport.InboundMessage) error {
	_, err := session.Send(ctx, hostclient.Command{
		Type: hostclient.CommandTypePrompt,
		Data: map[string]any{
			"message":           buildPromptMessage(msg),
			"streamingBehavior": "steer",
		},
	})
	return err
}

func discardRestartRequiredSession(acquired *hostclient.Acquired, err error) bool {
	if err == nil {
		return false
	}
	var failure hostclient.TypedFailure
	if !errors.As(err, &failure) || failure.FailureRecoverability() != hostclient.FailureRestartSession {
		return false
	}
	_ = acquired.Discard()
	return true
}

// 只绑定来源身份，不纳入正文；同 ID 不同正文必须由 Worker 拒绝。
func receiptID(msg transport.InboundMessage) string {
	if msg.MessageID == "" {
		return ""
	}
	identity, _ := json.Marshal([4]string{msg.Platform, msg.UserID, msg.ChatID, msg.MessageID})
	return fmt.Sprintf("im-%x", sha256.Sum256(identity))
}

// buildPromptMessage assembles the text the agent sees. Mirrors desktop-app's
// `mentionedFile` convention: each attachment becomes an `@<absolute-path>`
// line prepended to the user's text. Agent reads each path via its own Read
// tool — `resizeImageBuffer` handles image sizing automatically, see ADR-0006.
//
// Returns msg.Text unchanged when no attachments are present so plain text
// flows behave identically to before.
func buildPromptMessage(msg transport.InboundMessage) string {
	if len(msg.Attachments) == 0 {
		return msg.Text
	}
	var b strings.Builder
	for _, a := range msg.Attachments {
		if a.URL == "" {
			continue
		}
		b.WriteString("@")
		b.WriteString(a.URL)
		b.WriteString("\n")
	}
	b.WriteString(msg.Text)
	return b.String()
}

func (r *Router) replyError(ctx context.Context, chatID string, err error) {
	if ctx.Err() != nil {
		return
	}
	_, _ = r.tr.SendMessage(ctx, chatID, transport.OutboundMessage{
		Text: fmt.Sprintf("error: %v", err),
	})
}
