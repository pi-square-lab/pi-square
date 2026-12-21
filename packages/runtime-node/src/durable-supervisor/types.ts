import type { ChildProcess } from "node:child_process";

export const startupOrder = ["host", "worker"] as const;
export type DurableChildRole = (typeof startupOrder)[number];

export interface DurableChild {
	readonly role: DurableChildRole;
	/** 每个角色从 1 开始；派生失败也不复用代次。 */
	readonly epoch: number;
	readonly child: ChildProcess;
	/** 传给该代的 createDurablePeer；断连或退出即撤销。 */
	readonly signal: AbortSignal;
}

export interface DurableChildEntry {
	readonly entry: string | URL;
	/** 只允许可信的启动参数，不传凭证。子进程另可读取 TENGEN_DURABLE_ROLE 和 TENGEN_DURABLE_EPOCH。 */
	args?(epoch: number): readonly string[];
}

export interface DurableSupervisorOptions {
	readonly host: DurableChildEntry;
	readonly worker: DurableChildEntry;
	/** 每代 Host 独占的新输入（1–65536 字节）。交付后由监督器清零，调用方不得复用。 */
	readonly hostInput?: (epoch: number, signal: AbortSignal) => Promise<Uint8Array>;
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
	current(role: DurableChildRole): DurableChild | undefined;
	/** 显式恢复；同角色合并，Host 换代同时重新启动 Worker。 */
	restart(role: DurableChildRole): Promise<void>;
	/** 明确硬撤权：同步退休两端，跳过尚未开始的排空；退出确认不代表外部操作取消成功。 */
	terminate(): Promise<void>;
	close(): Promise<void>;
}
