import { fork } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { observeDurable } from "../durable-diagnostics.js";
import { createChildInputWriter } from "./host-input.js";
import type { DurableChild, DurableChildRole, DurableSupervisor, DurableSupervisorOptions } from "./types.js";

export { readDurableHostInput, readDurableWorkerInput } from "./host-input.js";
export type * from "./types.js";

function positiveTimeout(ms: number): number {
	if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error("Invalid supervision timeout");
	return ms;
}

/** 握手前注册父 IPC 断连清理。进程被操作系统直接终止时不保证执行，不能据此判断外部效果。 */
export function guardDurableParent(cleanup?: () => Promise<void>, timeoutMs = 5_000): void {
	positiveTimeout(timeoutMs);
	if (!process.send || !process.connected) throw new Error("Missing durable parent IPC");
	process.once("disconnect", () => {
		setTimeout(() => process.exit(1), timeoutMs);
		void Promise.resolve()
			.then(cleanup)
			.then(
				() => process.exit(0),
				() => process.exit(1),
			);
	});
}

async function bounded(work: Promise<void>, ms: number, phase: string, signal?: AbortSignal): Promise<void> {
	let fail!: (error: Error) => void;
	const deadline = new Promise<never>((_, reject) => {
		fail = reject;
	});
	const timer = setTimeout(() => fail(new Error(`Durable ${phase} timed out`)), ms);
	const cancel = () => fail(new Error(`Durable ${phase} interrupted`));
	if (signal?.aborted) cancel();
	else signal?.addEventListener("abort", cancel, { once: true });
	try {
		await Promise.race([work, deadline]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
	}
}

type SlotKey = "host" | number;
interface Slot {
	binding: DurableChild;
	ready: boolean;
	retire(): void;
}

/** 仅监督私有 fork；是否可接管原会话和外部操作仍由原租约、Backend 与 Host 收据判定。 */
export function createDurableSupervisor(options: DurableSupervisorOptions): DurableSupervisor {
	const timeout = positiveTimeout(options.timeoutMs ?? 15_000);
	const backoff = positiveTimeout(options.backoffMs ?? 100);
	const maximum = options.maxRestarts ?? 3;
	if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error("Invalid restart limit");
	const writeInput = createChildInputWriter();
	const inputs = { host: options.hostInput, worker: options.workerInput };
	const count = options.workerCount ?? 1;
	if (!Number.isSafeInteger(count) || count < 1 || count > 8) throw new Error("Invalid worker count");
	const order: SlotKey[] = ["host", ...Array.from({ length: count }, (_, i) => i)];
	const slots = new Map<SlotKey, Slot>();
	const epochs = { host: 0, worker: 0 };
	const shutdown = new AbortController();
	let started = false;
	const restarts = new Map<SlotKey, number>();
	const pending = new Map<SlotKey | "start", Promise<void>>();
	let closing: Promise<void> | undefined;
	let retiringHost: Slot | undefined;

	function ready(key: SlotKey) {
		const slot = slots.get(key);
		if (slot?.ready && !shutdown.signal.aborted && !slot.binding.signal.aborted) return slot.binding;
	}
	function validSlot(role: DurableChildRole, index: number) {
		return role === "host"
			? index === 0
			: role === "worker" && Number.isSafeInteger(index) && index >= 0 && index < count;
	}
	function current(role: DurableChildRole, index = 0) {
		if (!validSlot(role, index)) return;
		// 换代请求返回前封住旧句柄。已就绪的新 Host 可供 Worker 握手；Worker 等全池就绪再发布。
		if (role === "host") return slots.get("host") !== retiringHost ? ready("host") : undefined;
		if (pending.has("host") || pending.has("start")) return;
		if (!pending.has(index)) return ready(index);
	}

	async function launch(key: SlotKey) {
		shutdown.signal.throwIfAborted();
		const role = key === "host" ? "host" : "worker";
		if (slots.has(key) || (role === "worker" && !ready("host"))) throw new Error("Durable role unavailable");
		const spec = options[role];
		const entry = typeof spec.entry === "string" ? spec.entry : fileURLToPath(spec.entry);
		if (!isAbsolute(entry)) throw new Error("Expected absolute durable entry");
		const epoch = ++epochs[role];
		const provide = inputs[role];
		const child = fork(entry, [...(spec.args?.(epoch) ?? [])], {
			// 反复重开会短时分配整段历史；限制每个私有进程的新生代，不压低长期存活对象的上限。
			execArgv: ["--max-semi-space-size=8"],
			stdio: [provide ? "pipe" : "ignore", "ignore", "ignore", "ipc"],
			env: {
				SystemRoot: process.env.SystemRoot,
				...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }),
				PI_SQUARE_DURABLE_ROLE: role,
				PI_SQUARE_DURABLE_EPOCH: String(epoch),
			},
		});
		const lease = new AbortController();
		let confirmExit!: () => void;
		const exited = new Promise<void>((resolve) => {
			confirmExit = resolve;
		});
		const binding: DurableChild = {
			role,
			index: key === "host" ? 0 : key,
			epoch,
			child,
			signal: lease.signal,
			exited,
		};
		let force: NodeJS.Timeout | undefined;
		function lost() {
			const unexpected = slot.ready && !lease.signal.aborted && !shutdown.signal.aborted;
			retire();
			// Host 失联会级联退休 Worker；只有原始失联计一次，不把主动关闭当作崩溃。
			if (unexpected) observeDurable({ event: "lost", role, index: binding.index, epoch });
		}
		function retire() {
			if (lease.signal.aborted) return;
			if (key === "host" && slots.get(key) === slot) {
				for (const [other, worker] of slots) if (other !== "host") worker.retire();
			}
			lease.abort();
			child.stdin?.destroy();
			if (child.connected) child.disconnect();
			// 失联时即使控制端尚未请求重启，也要收回不响应 IPC 的进程。
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				force = setTimeout(() => child.kill("SIGKILL"), timeout);
			}
		}
		function died() {
			lost();
			clearTimeout(force);
			confirmExit();
		}
		const slot = { binding, ready: false, retire };
		slots.set(key, slot);
		child.once("exit", died);
		child.once("disconnect", lost);
		// spawn 失败没有 exit；已有 PID 时 error 只撤销连接，不证明进程已退出。
		child.on("error", () => (child.pid === undefined ? died() : lost()));
		const signal = AbortSignal.any([lease.signal, shutdown.signal]);
		async function connect() {
			if (provide) await writeInput(role, provide, child.stdin, epoch, signal);
			signal.throwIfAborted();
			await options.connect(binding);
		}
		try {
			await bounded(connect(), timeout, `${role} handshake`, signal);
			signal.throwIfAborted();
		} catch (error) {
			if (!shutdown.signal.aborted) observeDurable({ event: "handshake_failed", role, index: binding.index, epoch });
			throw error;
		}
		slot.ready = true;
		observeDurable({ event: "ready", role, index: binding.index, epoch });
	}

	async function stopChild(key: SlotKey) {
		const slot = slots.get(key);
		if (!slot) return;
		const { binding } = slot;
		const { role } = binding;
		const draining = slot.ready && !binding.signal.aborted;
		slot.ready = false;
		try {
			if (draining) await bounded(options.drain(binding), timeout, `${role} drain`);
		} finally {
			slot.retire();
			// 只有 exit（或未产生 PID）允许清槽。kill、disconnect 和超时均不是死亡证明。
			await bounded(binding.exited, Math.min(timeout * 2, 2_147_483_647), `${role} exit`);
			slots.delete(key);
		}
		if (draining && binding.child.exitCode !== 0) throw new Error(`Durable ${role} shutdown unconfirmed`);
	}

	async function stop(roles: readonly SlotKey[]) {
		const failures: unknown[] = [];
		for (const role of [...roles].reverse()) {
			try {
				await stopChild(role);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length) throw new AggregateError(failures, "Durable shutdown failed");
	}

	async function run(kind: SlotKey | "start", roles: readonly SlotKey[]) {
		if (kind !== "start") {
			if (!started || (typeof kind === "number" && !current("host"))) throw new Error("Durable host unavailable");
			// 旧单 Worker 合同共用重启预算，多槽则各自退避，避免一槽故障耗尽其他槽的接管额度。
			const budget = count === 1 ? "host" : kind;
			const attempts = restarts.get(budget) ?? 0;
			const role = kind === "host" ? "host" : "worker";
			const index = kind === "host" ? 0 : kind;
			if (attempts >= maximum) {
				observeDurable({ event: "circuit_open", role, index, attempt: attempts });
				throw new Error("Durable restart circuit open");
			}
			observeDurable({ event: "restart", role, index, attempt: attempts + 1 });
			restarts.set(budget, attempts + 1);
			const pause = Math.min(backoff * 2 ** attempts, 30_000);
			await stop(roles);
			await delay(pause, undefined, { signal: shutdown.signal });
		} else if (epochs.host !== 0) {
			throw new Error("Durable supervisor already started");
		}
		try {
			for (const role of roles) await launch(role);
			if (!ready("host") || roles.some((key) => !ready(key))) throw new Error("Durable startup interrupted");
			started = true;
		} catch (failure) {
			try {
				await stop(roles);
			} catch (rollback) {
				throw new AggregateError([failure, rollback], "Durable startup rollback failed");
			}
			throw failure;
		}
	}

	function transition(kind: SlotKey | "start"): Promise<void> {
		if (shutdown.signal.aborted) return Promise.reject(new Error("Durable supervisor closed"));
		const same = pending.get(kind);
		if (same) return same;
		if (pending.size && (typeof kind !== "number" || pending.has("start") || pending.has("host")))
			return Promise.reject(new Error("Durable supervisor busy"));
		const task = Promise.resolve()
			.then(() => run(kind, typeof kind === "number" ? [kind] : order))
			.finally(() => {
				pending.delete(kind);
				if (kind === "host") retiringHost = undefined;
			});
		if (kind === "host") retiringHost = slots.get("host");
		pending.set(kind, task);
		return task;
	}

	function close() {
		if (closing) return closing;
		shutdown.abort();
		// 并发启动的异常通过原任务报告；关闭仍需尝试释放所有残留角色。
		closing = Promise.allSettled(pending.values()).then(() => stop(order));
		return closing;
	}
	return {
		start: () => transition("start"),
		current,
		restart(role, index = 0) {
			if (!validSlot(role, index)) return Promise.reject(new Error("Invalid durable slot"));
			return transition(role === "host" ? "host" : index);
		},
		close,
		terminate() {
			const done = close();
			// 必须同步撤掉全组，再由 close 等待 exit。仅 kill Host 会与 Worker 排空竞争。
			for (const slot of slots.values()) {
				slot.retire();
				const { child } = slot.binding;
				if (child.pid && !child.killed && child.exitCode === null && child.signalCode === null)
					child.kill("SIGKILL");
			}
			// 已开始的 drain 仍须向 close 调用者报错；terminate 只证明所有槽已确认退出。
			return done.catch((error) => {
				if (slots.size !== 0) throw error;
			});
		},
	};
}
