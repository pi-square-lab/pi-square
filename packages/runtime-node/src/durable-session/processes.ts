import type { RuntimeHostSessionBackend } from "@tengen/runtime-core";
import {
	createDurablePeer,
	type DurableApproval,
	type DurableHandlers,
	type DurableParams,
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
import type { Peer, Scope } from "./wire.js";

export { type HostConnection, serveDurableHost, serveDurableWorker } from "./children.js";

type Endpoint = { epoch: number; pipe: ReturnType<typeof channel>; root: Peer };
interface Binding {
	host: Peer;
	readonly scope: Scope;
	worker: Peer;
	current(): boolean;
	activeFamily: ReturnType<typeof remotePorts>["activeFamily"];
	retire(): Promise<void>;
}
export function createDurableProcesses(options: {
	scope: Scope;
	resolveScope?: ResolveScope;
	host: DurableChildEntry;
	worker: DurableChildEntry;
	hostInput?: DurableSupervisorOptions["hostInput"];
	interactions?: DurableHandlers;
}) {
	const sessions = new Map<string, Binding>();
	let nextLease = 0;
	let host: Endpoint | undefined;
	let worker: Endpoint | undefined;
	let cleanup = Promise.resolve();
	const supervisor = createDurableSupervisor({
		host: options.host,
		worker: options.worker,
		hostInput: options.hostInput,
		async connect({ role, epoch, child, signal }) {
			const pipe = channel(child);
			const root = createDurablePeer({
				...identity(options.scope, epoch),
				signal,
				role: "control",
				peer: role,
				transport: pipe.control,
				required: ["worker.attach", "worker.retire"],
			});
			const endpoint = { pipe, epoch, root };
			if (role === "host") host = endpoint;
			else {
				await cleanup;
				worker = endpoint;
				signal.addEventListener(
					"abort",
					() => {
						const owner = host;
						// 硬退出没有 session.release；必须撤掉旧 Host 绑定才允许下一代接管。
						cleanup = Promise.allSettled([...sessions.values()].map((s) => s.retire())).then((results) => {
							if (results.some((r) => r.status === "rejected")) owner?.root.close();
						});
					},
					{ once: true },
				);
			}
			await root.connect();
		},
		async drain({ role }) {
			const peer = (role === "host" ? host : worker)?.root;
			if (role === "worker") await Promise.all([...sessions.values()].map((s) => s.retire()));
			if (!peer || !(await peer.request("drain", {})).accepted || !(await peer.request("close", {})).accepted)
				throw new Error("Unconfirmed process drain");
		},
	});
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			const owner = host;
			const executor = worker;
			const family = request.sessionId;
			if (!owner || !executor || !supervisor.current("worker") || !supervisor.current("host"))
				throw new Error("Worker unavailable");
			if (!family || sessions.has(family) || sessions.size >= maxFamilies)
				throw new Error("Session slot unavailable");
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
			const lease = ++nextLease;
			const epoch = executor.epoch;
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
				required: ["open", "observe", "session.command", "session.view", "control"],
				onGap: () => ports.onGap(),
				onEvent: (e) => ports.onEvent(e),
			});
			const ports = remotePorts(scope, session, current);
			const relay = (to: DurableTransport) => (frame: unknown) => {
				if (typeof frame !== "string") return session.close();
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
					!closing &&
					sessions.get(scope.family) === binding &&
					supervisor.current("worker")?.epoch === epoch &&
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
				down();
				up();
				session.close();
				interactions.close();
				if (sessions.get(scope.family) === binding) {
					sessions.delete(scope.family);
				}
			}
			const binding: Binding = {
				host: interactions,
				scope,
				worker: session,
				activeFamily: ports.activeFamily,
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
			interactions.signal.addEventListener("abort", session.close, { once: true });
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
				let disposed: Promise<void> | undefined;
				async function dispose() {
					if (closing) return closing;
					// 交锁未确认时仍由原句柄重试，不能在 finally 补发一次清理并丢掉归属。
					await assembly.lifecycle.dispose();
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
				try {
					await binding.retire();
				} catch (failure) {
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
		if (!binding?.current() || worker?.epoch !== workerEpoch) throw new Error("Retired Worker");
		const { receipt } = await binding.worker.request("session.reconcile", acknowledge ? { acknowledge } : {});
		if (
			!binding.current() ||
			(acknowledge && (receipt?.operationId !== acknowledge.operationId || receipt.status !== acknowledge.status))
		)
			throw new Error("Unverified operation confirmation");
		return receipt ?? undefined;
	}
	function activeFamilies() {
		return [...sessions.values()].flatMap((binding) => binding.activeFamily() ?? []);
	}
	return { ...supervisor, backend, resolveApproval, reconcile, activeFamilies };
}
