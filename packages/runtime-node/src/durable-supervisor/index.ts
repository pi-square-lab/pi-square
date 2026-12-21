import { fork } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHostInputWriter } from "./host-input.js";
import {
	type DurableChild,
	type DurableChildRole,
	type DurableSupervisor,
	type DurableSupervisorOptions,
	startupOrder,
} from "./types.js";

export { readDurableHostInput } from "./host-input.js";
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

interface Slot {
	binding: DurableChild;
	ready: boolean;
	retire(): void;
	exited: Promise<void>;
}

/** 仅监督私有 fork；是否可接管原会话和外部操作仍由原租约、Backend 与 Host 收据判定。 */
export function createDurableSupervisor(options: DurableSupervisorOptions): DurableSupervisor {
	const timeout = positiveTimeout(options.timeoutMs ?? 15_000);
	const backoff = positiveTimeout(options.backoffMs ?? 100);
	const maximum = options.maxRestarts ?? 3;
	if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error("Invalid restart limit");
	const writeHostInput = options.hostInput && createHostInputWriter(options.hostInput);
	const slots = new Map<DurableChildRole, Slot>();
	const epochs = { host: 0, worker: 0 };
	const shutdown = new AbortController();
	let started = false;
	let restarts = 0;
	let pending: { kind: DurableChildRole | "start"; task: Promise<void>; retiring: (Slot | undefined)[] } | undefined;
	let closing: Promise<void> | undefined;

	function current(role: DurableChildRole) {
		const slot = slots.get(role);
		if (!slot?.ready || shutdown.signal.aborted || slot.binding.signal.aborted) return;
		// 换代请求返回前就封住旧句柄，不能等异步 drain 开始后才停止准入。
		if (!pending?.retiring.includes(slot)) return slot.binding;
	}

	async function launch(role: DurableChildRole) {
		shutdown.signal.throwIfAborted();
		if (slots.has(role) || (role === "worker" && !current("host"))) throw new Error("Durable role unavailable");
		const spec = options[role];
		const entry = typeof spec.entry === "string" ? spec.entry : fileURLToPath(spec.entry);
		if (!isAbsolute(entry)) throw new Error("Expected absolute durable entry");
		const epoch = ++epochs[role];
		const writeInput = role === "host" ? writeHostInput : undefined;
		const child = fork(entry, [...(spec.args?.(epoch) ?? [])], {
			execArgv: [],
			stdio: [writeInput ? "pipe" : "ignore", "ignore", "ignore", "ipc"],
			env: {
				SystemRoot: process.env.SystemRoot,
				...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }),
				TENGEN_DURABLE_ROLE: role,
				TENGEN_DURABLE_EPOCH: String(epoch),
			},
		});
		const lease = new AbortController();
		const binding: DurableChild = { role, epoch, child, signal: lease.signal };
		let confirmExit!: () => void;
		const exited = new Promise<void>((resolve) => {
			confirmExit = resolve;
		});
		let force: NodeJS.Timeout | undefined;
		function retire() {
			if (lease.signal.aborted) return;
			if (role === "host" && slots.get(role) === slot) slots.get("worker")?.retire();
			lease.abort();
			child.stdin?.destroy();
			if (child.connected) child.disconnect();
			// 失联时即使控制端尚未请求重启，也要收回不响应 IPC 的进程。
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				force = setTimeout(() => child.kill("SIGKILL"), timeout);
			}
		}
		function died() {
			retire();
			clearTimeout(force);
			confirmExit();
		}
		const slot = { binding, ready: false, retire, exited };
		slots.set(role, slot);
		child.once("exit", died);
		child.once("disconnect", retire);
		// spawn 失败没有 exit；已有 PID 时 error 只撤销连接，不证明进程已退出。
		child.on("error", () => (child.pid === undefined ? died() : retire()));
		const signal = AbortSignal.any([lease.signal, shutdown.signal]);
		async function connect() {
			if (writeInput) await writeInput(child.stdin, epoch, signal);
			signal.throwIfAborted();
			await options.connect(binding);
		}
		await bounded(connect(), timeout, `${role} handshake`, signal);
		signal.throwIfAborted();
		slot.ready = true;
	}

	async function stopChild(role: DurableChildRole) {
		const slot = slots.get(role);
		if (!slot) return;
		const { binding } = slot;
		const draining = slot.ready && !binding.signal.aborted;
		slot.ready = false;
		try {
			if (draining) await bounded(options.drain(binding), timeout, `${role} drain`);
		} finally {
			slot.retire();
			// 只有 exit（或未产生 PID）允许清槽。kill、disconnect 和超时均不是死亡证明。
			await bounded(slot.exited, Math.min(timeout * 2, 2_147_483_647), `${role} exit`);
			slots.delete(role);
		}
		if (draining && binding.child.exitCode !== 0) throw new Error(`Durable ${role} shutdown unconfirmed`);
	}

	async function stop(roles: readonly DurableChildRole[]) {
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

	async function run(kind: DurableChildRole | "start", roles: readonly DurableChildRole[]) {
		if (kind !== "start") {
			if (!started || (kind === "worker" && !current("host"))) throw new Error("Durable host unavailable");
			if (restarts >= maximum) throw new Error("Durable restart circuit open");
			const pause = Math.min(backoff * 2 ** restarts++, 30_000);
			await stop(roles);
			await delay(pause, undefined, { signal: shutdown.signal });
		} else if (epochs.host !== 0) {
			throw new Error("Durable supervisor already started");
		}
		try {
			for (const role of roles) await launch(role);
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

	function transition(kind: DurableChildRole | "start"): Promise<void> {
		if (shutdown.signal.aborted) return Promise.reject(new Error("Durable supervisor closed"));
		if (pending?.kind === kind) return pending.task;
		if (pending) return Promise.reject(new Error("Durable supervisor busy"));
		const roles = kind === "start" ? startupOrder : startupOrder.slice(startupOrder.indexOf(kind));
		const task = Promise.resolve()
			.then(() => run(kind, roles))
			.finally(() => {
				pending = undefined;
			});
		pending = { kind, task, retiring: roles.map((role) => slots.get(role)) };
		return task;
	}

	function close() {
		if (closing) return closing;
		shutdown.abort();
		// 并发启动的异常通过原任务报告；关闭仍需尝试释放所有残留角色。
		const finish = () => stop(startupOrder);
		closing = (pending?.task ?? Promise.resolve()).then(finish, finish);
		return closing;
	}
	return {
		start: () => transition("start"),
		current,
		restart: transition,
		close,
		terminate() {
			const done = close();
			// 必须同步撤掉两个槽，再由 close 等待 exit。仅 kill Host 会与 Worker 排空竞争。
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
