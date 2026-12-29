import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import type { RuntimeHostSessionBackend } from "@pi-square/runtime-core";
import { observeDurable } from "../durable-diagnostics.js";
import {
	createDurablePeer,
	type DurableApproval,
	type DurableHandlers,
	type DurableParams,
	DurableProtocolError,
	type DurableTransport,
} from "../durable-protocol/index.js";
import {
	createDurableSupervisor,
	type DurableChildEntry,
	type DurableSupervisorOptions,
} from "../durable-supervisor/index.js";
import { channel } from "./channel.js";
import { identity, maxFamilies, type ResolveScope, resolveFamily } from "./children.js";
import { remotePorts } from "./control.js";
import type { ResolveExtensions } from "./extensions.js";
import type { Peer, Scope } from "./wire.js";

export { type HostConnection, serveDurableHost, serveDurableWorker } from "./children.js";

type Endpoint = { epoch: number; pipe: ReturnType<typeof channel>; root: Peer; exited: Promise<void> };
interface Binding {
	readonly index: number;
	readonly storage: string;
	readonly epoch: number;
	readonly workerExited: Promise<void>;
	rollbackPending: boolean;
	host: Peer;
	readonly scope: Scope;
	worker: Peer;
	current(): boolean;
	activeFamily: ReturnType<typeof remotePorts>["activeFamily"];
	matchesTurn: ReturnType<typeof remotePorts>["matchesTurn"];
	committedTools: ReturnType<typeof remotePorts>["committedTools"];
	startInternalInput(): Promise<void>;
	retire(): Promise<void>;
}
export function createDurableProcesses(options: {
	scope: Scope;
	resolveScope?: ResolveScope;
	workerCount?: number;
	/** 仅供受信的无模型账本组；Worker 必须独立声明相同授权。 */
	ledger?: true;
	sessionExtensions?: ResolveExtensions;
	/** 固定的受信存储族 ID。存在分支时，根及其所有分支必须映射至同一存储族。 */
	storageFamily?: (sessionId: string) => string;
	/** 受信控制端为本次挂接提供的授权寿命。撤销不转交写锁，仍须由原宿主 dispose。 */
	leaseSignal?: (scope: Readonly<Scope>) => AbortSignal;
	host: DurableChildEntry;
	worker: DurableChildEntry;
	hostInput?: DurableSupervisorOptions["hostInput"];
	workerInput?: DurableSupervisorOptions["workerInput"];
	interactions?: DurableHandlers;
}) {
	const ledger = options.ledger === true ? true : undefined;
	const sessions = new Map<string, Binding>();
	function forget(binding: Binding) {
		const { family } = binding.scope;
		if (sessions.get(family) === binding) sessions.delete(family);
	}
	let nextLease = 0;
	let host: Endpoint | undefined;
	const workerCount = options.workerCount ?? 1;
	const familyOf = options.storageFamily ?? ((id: string) => id);
	function route(id: string) {
		const storage = familyOf(id);
		if (typeof storage !== "string" || !storage || storage.trim() !== storage)
			throw new Error("Invalid storage family");
		const index = workerCount === 1 ? 0 : createHash("sha256").update(storage).digest().readUInt32BE() % workerCount;
		return { storage, index };
	}
	const workers = new Map<number, Endpoint>();
	const cleanup = new Map<number, Promise<void>>();
	const attached = (index: number) => [...sessions.values()].filter((binding) => binding.index === index);
	const supervisor = createDurableSupervisor({
		host: options.host,
		worker: options.worker,
		hostInput: options.hostInput,
		workerInput: options.workerInput,
		workerCount,
		async connect({ role, index, epoch, child, signal, exited }) {
			const pipe = channel(child);
			const root = createDurablePeer({
				...identity(options.scope, epoch),
				signal,
				role: "control",
				peer: role,
				transport: pipe.control,
				required: ["worker.attach", "worker.retire"],
			});
			const endpoint = { pipe, epoch, root, exited };
			if (role === "host") {
				host = endpoint;
				// Worker 失联时 Host 可能未能确认释放。两端都已退出才可丢弃残留归属，不能仅看断连。
				void exited.then(() => {
					if (host !== endpoint) return;
					for (const binding of sessions.values()) void binding.workerExited.then(() => forget(binding));
				});
			} else {
				// 异常退出先通过唯一 Host 退休此槽的旧绑定；不可证明时只封住本槽，不关闭共享 Host。
				await cleanup.get(index);
				signal.throwIfAborted();
				await Promise.all(attached(index).map((binding) => binding.retire()));
				signal.throwIfAborted();
				workers.set(index, endpoint);
				signal.addEventListener(
					"abort",
					() => {
						const old = attached(index);
						// 失败绑定不删除，下次显式换代前必须重新取得交接确认。
						cleanup.set(
							index,
							Promise.allSettled(old.map((binding) => binding.retire())).then(() => undefined),
						);
					},
					{ once: true },
				);
			}
			await root.connect();
		},
		async drain({ role, index, epoch }) {
			const endpoint = role === "host" ? host : workers.get(index);
			if (endpoint?.epoch !== epoch) throw new Error("Unknown process generation");
			const peer = endpoint.root;
			if (role === "worker") await Promise.all(attached(index).map((binding) => binding.retire()));
			if (!peer || !(await peer.request("drain", {})).accepted || !(await peer.request("close", {})).accepted)
				throw new Error("Unconfirmed process drain");
		},
	});
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			const owner = host;
			const family = request.sessionId;
			if (!family) throw new Error("Session slot unavailable");
			const { storage, index } = route(family);
			const executor = workers.get(index);
			const mode = request.sessionPath === undefined ? "create" : "resume";
			// 只有装配失败且未交付句柄的绑定由进程组接管清理。并发重开共用原租约的释放，
			// 确认后再检查进程代次、槽位与授权，不重发上次的打开请求。
			const rollback = [...sessions.values()].find((item) => item.storage === storage && item.rollbackPending);
			if (rollback) await rollback.retire();
			if (
				!owner ||
				!executor ||
				supervisor.current("worker", index)?.epoch !== executor.epoch ||
				supervisor.current("host")?.epoch !== owner.epoch
			) {
				observeDurable({ event: "open_blocked", mode, index, epoch: executor?.epoch ?? 0, reason: "not_ready" });
				throw new Error("Worker unavailable");
			}
			const occupied = sessions.has(family) || [...sessions.values()].some((binding) => binding.storage === storage);
			if (occupied || sessions.size >= maxFamilies) {
				observeDurable({
					event: "open_blocked",
					mode,
					index,
					epoch: executor.epoch,
					reason: occupied ? "occupied" : "capacity",
				});
				throw new Error("Session slot unavailable");
			}
			const scope = resolveFamily(options.scope, family, options.resolveScope);
			if (
				request.executionMode !== "sandbox" ||
				request.cwd !== scope.cwd ||
				(request.agent && request.agent.id !== scope.agentId) ||
				request.env ||
				request.model ||
				request.thinkingLevel
			)
				throw new Error("Unsupported session binding");
			const { leaseSignal } = options;
			const signal = leaseSignal?.(Object.freeze(scope));
			if (leaseSignal && (!(signal instanceof AbortSignal) || signal.aborted))
				throw new Error("Session lease revoked");
			const extensions = options.sessionExtensions?.(Object.freeze(scope));
			const lease = ++nextLease;
			const { epoch, root: workerRoot, exited } = executor;
			const target = owner.pipe.session(lease);
			const source = executor.pipe.session(lease);
			const interactions = createDurablePeer({
				...identity(scope, owner.epoch, lease),
				role: "control",
				peer: "host",
				transport: target.control,
				handlers: options.interactions,
			});
			const session = createDurablePeer({
				...identity(scope, epoch, lease),
				role: "control",
				peer: "worker",
				transport: source.control,
				required: [
					"open",
					"observe",
					"session.command",
					"session.view",
					"control",
					"session.compact",
					"session.summarize",
					"session.cancelWait",
					...(extensions ? ["session.extension" as const] : []),
					...(extensions?.startInternalInput ? ["session.startInternalInput" as const] : []),
				],
				onGap: () => ports.onGap(),
				onEvent: (e) => ports.onEvent(e),
			});
			const canPreview = (id: string, root: string) => {
				if (!signal || signal.aborted || root !== storage || familyOf(id) !== storage) return false;
				const target = resolveFamily(options.scope, id, options.resolveScope);
				return (
					target.revision === scope.revision &&
					target.agentId === scope.agentId &&
					leaseSignal?.(Object.freeze(target)) === signal
				);
			};
			const ports = remotePorts(
				scope,
				session,
				current,
				!!signal || workerCount > 1,
				extensions,
				canPreview,
				ledger,
			);
			const relay = (to: DurableTransport) => (frame: unknown) => {
				if (signal?.aborted || typeof frame !== "string") return session.close();
				try {
					to.send(frame);
				} catch {
					session.close();
				}
			};
			const down = target.capabilities.listen(relay(source.capabilities), session.close);
			const up = source.capabilities.listen(relay(target.capabilities), session.close);
			let closing: Promise<void> | undefined;
			function current() {
				return (
					!signal?.aborted &&
					!closing &&
					!binding.rollbackPending &&
					sessions.get(scope.family) === binding &&
					supervisor.current("worker", index)?.epoch === epoch &&
					supervisor.current("host")?.epoch === owner?.epoch &&
					!interactions.signal.aborted &&
					!session.signal.aborted
				);
			}
			async function release() {
				for (const endpoint of [executor, owner]) {
					if (!endpoint || endpoint.root.signal.aborted) continue;
					if (!(await endpoint.root.request("worker.retire", { epoch, lease })).accepted)
						throw new Error("Session release not confirmed");
				}
				interactions.close();
				// IPC 断开时 Worker 可能仍持有 SQLite 写锁。先让 Host 封住能力，再等待真实退出。
				if (workerRoot.signal.aborted) await exited;
				forget(binding);
			}
			const binding: Binding = {
				index,
				storage,
				epoch,
				workerExited: exited,
				rollbackPending: false,
				host: interactions,
				scope,
				worker: session,
				activeFamily: ports.activeFamily,
				matchesTurn: ports.matchesTurn,
				committedTools: ports.committedTools,
				startInternalInput: ports.startInternalInput,
				current,
				retire: () => {
					// Host 失联会同步封存 Worker；待两端完成本拍的 abort 后再区分存活端与已失联端。
					closing ??= Promise.resolve()
						.then(release)
						.catch((error) => {
							closing = undefined;
							throw error;
						});
					return closing;
				},
			};
			sessions.set(family, binding);
			// 撤销只关该租约的业务口；Host 从 control.signal 立即取消静默模型请求。
			// 监督口与租约独立，挂接回滚及显式释放仍能确认两端已交锁。
			const subscription = signal && addAbortListener(signal, interactions.close);
			interactions.signal.addEventListener(
				"abort",
				() => {
					subscription?.[Symbol.dispose]();
					down();
					up();
					session.close();
				},
				{ once: true },
			);
			if (signal || workerCount > 1) session.signal.addEventListener("abort", interactions.close, { once: true });
			try {
				// 两条监督口按相同顺序签发槽。每个业务口仍单独握手，版本/主体不匹配不得 open。
				const replies = await Promise.all(
					[owner, executor].map((endpoint) => endpoint.root.request("worker.attach", { family, epoch, lease })),
				);
				if (replies.some((r) => !r.accepted)) throw new Error("Session binding rejected");
				await Promise.all([interactions.connect(), session.connect()]);
				if (!current()) throw new Error("Retired session");
				const assembly = await ports.backend.createAssembly(request);
				if (!current()) throw new Error("Retired session");
				const queue = assembly.queueController?.readQueueState();
				observeDurable({
					event: "opened",
					mode,
					index,
					epoch,
					queued: queue?.entries.length ?? 0,
					paused: queue?.paused ?? false,
				});
				let disposed: Promise<void> | undefined;
				async function dispose() {
					if (closing) return closing;
					// 交锁未确认时仍由原句柄重试，不能在 finally 补发一次清理并丢掉归属。
					try {
						await assembly.lifecycle.dispose();
					} catch (error) {
						// 撤权可能中断已发出的 session.release，此时只能以监督口的释放回执为准。
						if (!signal?.aborted) throw error;
					}
					await binding.retire();
				}
				return {
					...assembly,
					lifecycle: {
						...assembly.lifecycle,
						dispose: () => {
							disposed ??= dispose().catch((error) => {
								disposed = undefined;
								throw error;
							});
							return disposed;
						},
					},
				};
			} catch (error) {
				observeDurable({
					event: "open_blocked",
					mode,
					index,
					epoch,
					reason: error instanceof DurableProtocolError ? error.code : "local",
				});
				try {
					await binding.retire();
				} catch (failure) {
					binding.rollbackPending = true;
					throw new AggregateError([error, failure], "Session rollback failed");
				}
				throw error;
			}
		},
	};
	async function resolveApproval(
		item: DurableApproval,
		allowed: boolean,
		hostEpoch: number,
		family = options.scope.family,
	) {
		const binding = sessions.get(family);
		if (!binding?.current() || host?.epoch !== hostEpoch) throw new Error("Retired approval");
		if (allowed) {
			try {
				const active = resolveFamily(options.scope, family, options.resolveScope);
				allowed =
					active.revision === item.revision &&
					identity(active, hostEpoch).subject === identity(binding.scope, hostEpoch).subject;
			} catch {
				// 父端在等待期间撤销或无法核实绑定时，向仍存活的原审批返回拒绝。
				allowed = false;
			}
		}
		return binding.host.request("approval.resolve", { ...item, allowed });
	}
	async function reconcile(
		workerEpoch: number,
		acknowledge?: DurableParams<"session.reconcile">["acknowledge"],
		family = options.scope.family,
	) {
		const binding = sessions.get(family);
		if (!binding?.current() || binding.epoch !== workerEpoch) throw new Error("Retired Worker");
		const { receipt } = await binding.worker.request("session.reconcile", acknowledge ? { acknowledge } : {});
		if (
			!binding.current() ||
			(acknowledge && (receipt?.operationId !== acknowledge.operationId || receipt.status !== acknowledge.status))
		)
			throw new Error("Unverified operation confirmation");
		if (receipt) {
			// 受理票据不等同于任务执行成功；只报告核账阶段，不能从诊断反推物理结果。
			observeDurable({
				event: acknowledge ? "receipt_confirmed" : "receipt_pending",
				index: binding.index,
				epoch: binding.epoch,
				status: receipt.acceptance ? "accepted" : receipt.status === "cancelled" ? "cancelled" : "other",
			});
		}
		return receipt ?? undefined;
	}
	function activeFamilies() {
		return [...sessions.values()].flatMap((binding) => binding.activeFamily() ?? []);
	}
	function workerStatus() {
		return Array.from({ length: workerCount }, (_, index) => {
			const current = supervisor.current("worker", index);
			return {
				index,
				epoch: workers.get(index)?.epoch ?? 0,
				pid: current?.child.pid,
				ready: !!current,
				bindings: attached(index).length,
			};
		});
	}
	return {
		...supervisor,
		backend,
		resolveApproval,
		reconcile,
		activeFamilies,
		// 仅限受信控制端按对象引用核对挂接代次；不得通过会话 ID 在换代后自动续签。
		async startInternalInput(family: string, connection: AbortSignal) {
			const slot = sessions.get(family);
			if (!slot?.current() || slot.host.signal !== connection) throw new Error("Retired internal input binding");
			await slot.startInternalInput();
		},
		async committedTools(family: string, connection: AbortSignal, turnId: string) {
			const slot = sessions.get(family);
			if (!slot?.current() || slot.host.signal !== connection) throw new Error("Retired tool binding");
			const committed = await slot.committedTools(turnId);
			if (!slot.current()) throw new Error("Retired tool binding");
			return committed;
		},
		async matchesTurn(family: string, connection: AbortSignal, turnId: string, modelKey: string) {
			const slot = sessions.get(family);
			return (
				!!slot?.current() &&
				slot.host.signal === connection &&
				(await slot.matchesTurn(turnId, modelKey)) &&
				slot.current()
			);
		},
		async commandTask<M extends "command.output" | "command.stop" | "command.clear" | "command.inspect">(
			family: string,
			connection: AbortSignal,
			method: M,
			params: DurableParams<M>,
		) {
			const slot = sessions.get(family);
			if (!slot?.current() || slot.host.signal !== connection) throw new Error("Retired command binding");
			const result = await slot.host.request(method, params);
			if (!slot.current()) throw new Error("Retired command binding");
			return result;
		},
		hostConnection(family: string) {
			const slot = sessions.get(family);
			return slot?.current() ? slot.host.signal : undefined;
		},
		workerIndex: (sessionId: string) => route(sessionId).index,
		workerStatus,
	};
}
