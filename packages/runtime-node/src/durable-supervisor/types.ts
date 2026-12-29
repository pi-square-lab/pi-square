import type { ChildProcess } from "node:child_process";

export const startupOrder = ["host", "worker"] as const;
export type DurableChildRole = (typeof startupOrder)[number];

export interface DurableChild {
	readonly role: DurableChildRole;
	/** 同角色内的固定进程槽，Host 始终为 0。 */
	readonly index: number;
	/** 每个角色从 1 开始；派生失败也不复用代次。 */
	readonly epoch: number;
	readonly child: ChildProcess;
	/** 已观察到进程 exit（或未能产生 PID），不同于连接撤权。 */
	readonly exited: Promise<void>;
	/** 传给该代的 createDurablePeer；断连或退出即撤销。 */
	readonly signal: AbortSignal;
}

export interface DurableChildEntry {
	readonly entry: string | URL;
	/** 只允许可信的启动参数，不传凭证。子进程另可读取 PI_SQUARE_DURABLE_ROLE 和 PI_SQUARE_DURABLE_EPOCH。 */
	args?(epoch: number): readonly string[];
}

export interface DurableSupervisorOptions {
	readonly host: DurableChildEntry;
	readonly worker: DurableChildEntry;
	/** 默认 1；预热 Worker 共享唯一 Host 与同一套握手。 */
	readonly workerCount?: number;
	/** 每代 Host 独占的新输入（1–65536 字节）。交付后由监督器清零，调用方不得复用。 */
	readonly hostInput?: (epoch: number, signal: AbortSignal) => Promise<Uint8Array>;
	/** 每代 Worker 独占的新输入，不继承 Host 的数据；仅用于受信装配。 */
	readonly workerInput?: (epoch: number, signal: AbortSignal) => Promise<Uint8Array>;
	/** 各角色依次握手，Worker 可在这里连接已就绪的 Host。 */
	connect(process: DurableChild): Promise<void>;
	/** 暂停业务准入后按 Worker → Host 调用，负责 S4 drain、close 和存储交接。 */
	drain(process: DurableChild): Promise<void>;
	readonly timeoutMs?: number;
	readonly maxRestarts?: number;
	readonly backoffMs?: number;
}

export interface DurableSupervisor {
	start(): Promise<void>;
	/** 只返回已就绪且未退休的子进程。 */
	current(role: DurableChildRole, index?: number): DurableChild | undefined;
	/** 仅显式恢复；同槽请求合并，Host 换代重新启动整个 Worker 池。 */
	restart(role: DurableChildRole, index?: number): Promise<void>;
	/** 明确硬撤权：同步退休两端，跳过尚未开始的排空；退出确认不代表外部操作取消成功。 */
	terminate(): Promise<void>;
	close(): Promise<void>;
}
