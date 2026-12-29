package hostclient

import (
	"container/list"
	"context"
	"errors"
	"sync"
)

// ProcessPool 以实际会话路径复用进程。容量包括握手、可用会话和正在交锁的进程；
// 没有空闲进程可淘汰时直接返回忙，不在进程池里排队用户消息。
type ProcessPool struct {
	client      HostClient
	maxSize     int
	closeOnIdle bool

	mu      sync.Mutex
	entries map[string]*list.Element
	lru     *list.List
	opening map[*openingSession]context.CancelFunc
	// 只有已知路径能合并握手。两个空路径代表不同聊天，不能共用进程。
	pending     map[string]*openingSession
	closing     map[string]struct{}
	closed      bool
	drained     chan struct{}
	shutdownErr error
}

type openingSession struct {
	done   chan struct{}
	actual string
	err    error
}

type pooledSession struct {
	cancel      context.CancelFunc
	sessionPath string
	session     HostSession
	inFlight    int
}

func NewProcessPool(client HostClient, maxSize int) *ProcessPool {
	return &ProcessPool{
		client:  client,
		maxSize: max(1, maxSize),
		entries: make(map[string]*list.Element),
		lru:     list.New(),
		opening: make(map[*openingSession]context.CancelFunc),
		pending: make(map[string]*openingSession),
		closing: make(map[string]struct{}),
		drained: make(chan struct{}),
	}
}

// NewIMProcessPool 让两种网关共用交锁策略。新建会话要核验整个目录，
// 任何空闲 CLI 持有的写锁都会阻塞 /new 或其他聊天的首轮。
func NewIMProcessPool(client HostClient, maxSize int) *ProcessPool {
	pool := NewProcessPool(client, maxSize)
	pool.SetCloseOnIdle(true)
	return pool
}

// SetCloseOnIdle 在首次使用前设置。最后一个借用归还后才关闭子进程。
func (p *ProcessPool) SetCloseOnIdle(enabled bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closeOnIdle = enabled
}

// Acquired 只持有本次借出的实例。旧句柄释放不能影响同一路径的新一代。
type Acquired struct {
	pool    *ProcessPool
	owner   *pooledSession
	once    sync.Once
	Session HostSession
}

func (a *Acquired) Release() {
	if a != nil && a.pool != nil {
		a.once.Do(func() { _ = a.pool.release(a.owner, false) })
	}
}

// Discard 退休故障进程。其后的 defer Release 不再归还第二次。
func (a *Acquired) Discard() (err error) {
	if a != nil && a.pool != nil {
		a.once.Do(func() { err = a.pool.release(a.owner, true) })
	}
	return err
}

func (p *ProcessPool) borrowLocked(elem *list.Element) *Acquired {
	ps := elem.Value.(*pooledSession)
	ps.inFlight++
	p.lru.MoveToFront(elem)
	return &Acquired{pool: p, owner: ps, Session: ps.session}
}

func (p *ProcessPool) occupiedLocked() int {
	return len(p.entries) + len(p.opening) + len(p.closing)
}

var errPoolClosed = errors.New("hostclient: pool is shut down")

// Acquire 成功后调用方必须 Release。耗时的握手和关闭均不占用全局锁。
func (p *ProcessPool) Acquire(ctx context.Context, cwd, sessionPath string) (*Acquired, error) {
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, errPoolClosed
		}
		if err := ctx.Err(); err != nil {
			p.mu.Unlock()
			return nil, err
		}
		if elem := p.entries[sessionPath]; elem != nil {
			a := p.borrowLocked(elem)
			p.mu.Unlock()
			return a, nil
		}
		if pending := p.pending[sessionPath]; pending != nil {
			p.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-pending.done:
				if pending.err != nil {
					return nil, pending.err
				}
				sessionPath = pending.actual
				continue
			}
		}
		if _, ok := p.closing[sessionPath]; ok {
			p.mu.Unlock()
			return nil, errors.New("hostclient: session is closing")
		}
		if p.occupiedLocked() >= p.maxSize {
			elem := p.lru.Back()
			for elem != nil && elem.Value.(*pooledSession).inFlight != 0 {
				elem = elem.Prev()
			}
			if elem == nil {
				p.mu.Unlock()
				return nil, errors.New("hostclient: pool full and no idle session to evict: all sessions in flight")
			}
			ps := p.retireLocked(elem)
			p.mu.Unlock()
			if err := p.closeRetired(ps); err != nil {
				return nil, err
			}
			continue
		}
		openCtx, cancel := context.WithCancel(ctx)
		pending := &openingSession{done: make(chan struct{})}
		p.opening[pending] = cancel
		if sessionPath != "" {
			p.pending[sessionPath] = pending
		}
		p.mu.Unlock()
		return p.open(openCtx, cwd, sessionPath, pending)
	}
}

func (p *ProcessPool) open(ctx context.Context, cwd, path string, pending *openingSession) (*Acquired, error) {
	session, err := p.client.OpenSession(ctx, cwd, path)
	actual := path
	if err == nil {
		// 首轮或旧格式导入可能改变路径，只能按握手报告的最终文件登记。
		if resolved := session.SessionPath(); resolved != "" {
			actual = resolved
		}
	}
	p.mu.Lock()
	if err == nil {
		_, closing := p.closing[actual]
		switch {
		case p.closed:
			err = errPoolClosed
		case ctx.Err() != nil:
			err = ctx.Err()
		case actual == "" || closing || p.entries[actual] != nil || (actual != path && p.pending[actual] != nil):
			err = errors.New("hostclient: missing or conflicting resolved session path")
		}
		if err != nil {
			// 即使已取消，也要等迟到进程真正关闭后才释放握手占用。
			p.mu.Unlock()
			closeErr := session.Close()
			p.mu.Lock()
			if closeErr != nil {
				err = errors.Join(err, closeErr)
				p.recordCloseLocked(closeErr)
			}
		}
	}
	defer p.mu.Unlock()
	cancel := p.opening[pending]
	delete(p.opening, pending)
	delete(p.pending, path)
	pending.actual, pending.err = actual, err
	close(pending.done)
	if err != nil {
		cancel()
		p.checkDrainedLocked()
		return nil, err
	}
	// 本地宿主用 CommandContext 启动，握手完成就取消会误杀仍在服务的子进程。
	elem := p.lru.PushFront(&pooledSession{sessionPath: actual, session: session, cancel: cancel})
	p.entries[actual] = elem
	return p.borrowLocked(elem), nil
}

func (p *ProcessPool) release(ps *pooledSession, discard bool) error {
	p.mu.Lock()
	elem := p.entries[ps.sessionPath]
	if elem == nil || elem.Value != ps {
		p.mu.Unlock()
		return nil
	}
	ps.inFlight--
	if !discard && (!p.closeOnIdle || ps.inFlight != 0) {
		p.lru.MoveToFront(elem)
		p.mu.Unlock()
		return nil
	}
	p.retireLocked(elem)
	p.mu.Unlock()
	return p.closeRetired(ps)
}

func (p *ProcessPool) retireLocked(elem *list.Element) *pooledSession {
	ps := p.lru.Remove(elem).(*pooledSession)
	delete(p.entries, ps.sessionPath)
	p.closing[ps.sessionPath] = struct{}{}
	return ps
}

func (p *ProcessPool) closeRetired(ps *pooledSession) error {
	err := ps.session.Close()
	ps.cancel()
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.closing, ps.sessionPath)
	p.recordCloseLocked(err)
	p.checkDrainedLocked()
	return err
}

func (p *ProcessPool) recordCloseLocked(err error) {
	if p.closed && p.shutdownErr == nil {
		p.shutdownErr = err
	}
}

func (p *ProcessPool) checkDrainedLocked() {
	if p.closed && p.occupiedLocked() == 0 {
		close(p.drained)
	}
}

// Stats 仅报告已发布的会话，不向调用者暴露未核实的握手路径。
type Stats struct {
	Size         int
	MaxSize      int
	InFlight     int
	SessionPaths []string
}

func (p *ProcessPool) Stats() Stats {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := Stats{Size: len(p.entries), MaxSize: p.maxSize, SessionPaths: make([]string, 0, len(p.entries))}
	for path, elem := range p.entries {
		out.SessionPaths = append(out.SessionPaths, path)
		out.InFlight += elem.Value.(*pooledSession).inFlight
	}
	return out
}

// Shutdown 同步封存准入。等待超时不会取消清理，后续调用仍等待同一次物理交接。
func (p *ProcessPool) Shutdown(ctx context.Context) error {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		for _, cancel := range p.opening {
			cancel()
		}
		for _, elem := range p.entries {
			ps := p.retireLocked(elem)
			go p.closeRetired(ps)
		}
		p.checkDrainedLocked()
	}
	p.mu.Unlock()
	select {
	case <-p.drained:
		return p.shutdownErr
	case <-ctx.Done():
		return ctx.Err()
	}
}
