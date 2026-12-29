import {
	type BackgroundCommandHost,
	type BackgroundCommandProcess,
	type BackgroundCommandProcessOperations,
	type BackgroundCommandTaskStore,
	createNodeTemporaryBackgroundCommandOutputStore,
	createTerminalOutputStreamNormalizer,
	type SpawnBackgroundCommandProcessOptions,
} from "@pi-square/runtime-node/coding";
import { type SshConnection, type SshHelperClient, SshHelperClosedError } from "@pi-square/ssh-transport";

/**
 * 远端后台任务（dev server、watcher 等）。
 *
 * 输出落在**本地**：它已经跨过 SSH 到了本机，再往远端写一份只是多一次往返，而且读取还要
 * 再跨一次。前台命令写本机临时文件；给了 `taskStore` 时，后台任务的输出和快照写进本机的
 * 持久任务存储，pi-square 重启后仍能按原任务 id 读取。
 *
 * helper 托管的远端任务独立于连接存活；没有 helper 时，只能跟踪本次 SSH 通道的生命周期。
 */
export function createSshBackgroundCommandHost(
	connection: SshConnection,
	taskStore?: BackgroundCommandTaskStore,
): BackgroundCommandHost {
	return {
		processOperations: createSshBackgroundProcessOperations(connection),
		outputStore: localBackgroundCommandOutputStore,
		...(taskStore ? { taskStore } : {}),
	};
}

interface HelperTaskStatus {
	readonly id: string;
	readonly command: string;
	readonly cwd: string;
	readonly pid: number;
	readonly startedMs: number;
	readonly outputSize: number;
	readonly state: "live" | "exited";
	readonly exitCode?: number;
}

const HELPER_RECONNECT_DELAY_MS = 2_000;
const HELPER_READ_WAIT_MS = 20_000;
const SPAWN_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;
// 超时不能丢弃 spawn 回执，否则无法清理迟到的进程。按共享通道限制这些未决调用。
const pendingSpawns = new WeakMap<SshHelperClient, number>();
const MAX_PENDING_SPAWNS = 16;

function unverifiable(): Error {
	return new Error("The remote task status is unverifiable. The command may still be running.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function assertStatus(
	value: unknown,
	expected: Pick<HelperTaskStatus, "command" | "cwd"> | HelperTaskStatus,
): asserts value is HelperTaskStatus {
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		!/^[a-z0-9]{8,32}$/.test(value.id) ||
		value.command !== expected.command ||
		value.cwd !== expected.cwd ||
		typeof value.pid !== "number" ||
		!Number.isSafeInteger(value.pid) ||
		value.pid <= 1 ||
		typeof value.startedMs !== "number" ||
		!Number.isSafeInteger(value.startedMs) ||
		value.startedMs <= 0 ||
		typeof value.outputSize !== "number" ||
		!Number.isSafeInteger(value.outputSize) ||
		value.outputSize < 0 ||
		("id" in expected &&
			(value.id !== expected.id || value.pid !== expected.pid || value.startedMs !== expected.startedMs)) ||
		!(
			(value.state === "live" && value.exitCode === undefined) ||
			(value.state === "exited" && Number.isSafeInteger(value.exitCode))
		)
	)
		throw unverifiable();
}

function createSshBackgroundProcessOperations(connection: SshConnection): BackgroundCommandProcessOperations {
	return {
		spawn(options) {
			let running: BackgroundCommandProcess | undefined;
			let cancelled = false;
			// 只有派发前确定 helper 不可用才走普通 SSH。放弃探测不关闭共享连接。
			void connection.helper().then(
				(helper) => {
					if (cancelled) return;
					running = helper
						? superviseThroughHelper(connection, helper, options)
						: runOnChannel(connection, options);
				},
				(error: unknown) => {
					if (cancelled) return;
					cancelled = true;
					options.onError(error instanceof Error ? error : new Error(String(error)));
				},
			);
			return {
				stop() {
					if (cancelled) return;
					cancelled = true;
					if (running) running.stop();
					else options.onExit(undefined);
				},
			};
		},
	};
}

async function startRemoteTask(helper: SshHelperClient, options: SpawnBackgroundCommandProcessOptions) {
	const pending = pendingSpawns.get(helper) ?? 0;
	if (pending >= MAX_PENDING_SPAWNS) throw new Error("Remote command capacity exhausted.");
	pendingSpawns.set(helper, pending + 1);
	try {
		const status = await helper.call<unknown>("proc.spawn", {
			command: options.command,
			cwd: options.cwd,
			env: toStringRecord(options.env),
		});
		assertStatus(status, options);
		return status;
	} finally {
		pendingSpawns.set(helper, (pendingSpawns.get(helper) ?? 1) - 1);
	}
}

interface RemoteOutput {
	status: HelperTaskStatus;
	offset: number;
	readonly normalizer: ReturnType<typeof createTerminalOutputStreamNormalizer>;
}

function superviseThroughHelper(
	connection: SshConnection,
	initialHelper: SshHelperClient,
	options: SpawnBackgroundCommandProcessOptions,
): BackgroundCommandProcess {
	let output: RemoteOutput | undefined;
	let finishingOutput = false;
	let settled = false;
	const reading = new AbortController();
	const stopping = new AbortController();
	let deadline = setTimeout(() => finish(unverifiable()), SPAWN_TIMEOUT_MS);
	deadline.unref?.();

	function finish(error?: Error, exitCode?: number, evidence?: "before-stop") {
		if (settled) return;
		settled = true;
		clearTimeout(deadline);
		reading.abort();
		stopping.abort();
		if (error) options.onError(error);
		else if (evidence) options.onExit(exitCode, evidence);
		else options.onExit(exitCode);
	}

	async function terminate(progress: RemoteOutput) {
		// 超时后才拿到 id：仍按原身份尝试清理，但不能改写已经交付的失败。
		const signal = settled ? AbortSignal.timeout(STOP_TIMEOUT_MS) : stopping.signal;
		try {
			const prior = await stopRemoteTask(connection, initialHelper, progress.status, signal);
			if (!prior) return finish();
			if (settled || signal.aborted) return;
			progress.status = prior.status;
			// 旧读取已退休，只按最后实际交付的字节位置继续。未读完前不能删除日志。
			const code =
				progress.offset < prior.status.outputSize
					? await readRemoteTask(connection, prior.helper, progress, options.onOutput, signal)
					: completeOutput(prior.helper, progress, options.onOutput, signal);
			finish(undefined, code, "before-stop");
		} catch {
			finish(unverifiable());
		}
	}

	void startRemoteTask(initialHelper, options).then(
		(started) => {
			output = { status: started, offset: 0, normalizer: createTerminalOutputStreamNormalizer("ansi") };
			if (reading.signal.aborted) return terminate(output);
			clearTimeout(deadline);
			return readRemoteTask(connection, initialHelper, output, options.onOutput, reading.signal).then(
				(code) => {
					if (!reading.signal.aborted) finish(undefined, code, finishingOutput ? "before-stop" : undefined);
				},
				() => {
					if (!reading.signal.aborted) finish(unverifiable());
				},
			);
		},
		(error: unknown) =>
			finish(error instanceof SshHelperClosedError || !(error instanceof Error) ? unverifiable() : error),
	);

	return {
		stop() {
			if (settled || reading.signal.aborted || finishingOutput) return;
			clearTimeout(deadline);
			deadline = setTimeout(() => finish(unverifiable()), STOP_TIMEOUT_MS);
			deadline.unref?.();
			// 已核实退出后只剩日志收尾；沿用原读取和停止时限，不重新终止或从头读。
			if (output?.status.state === "exited") {
				finishingOutput = true;
				return;
			}
			reading.abort();
			if (output) void terminate(output);
		},
	};
}

async function reconnect(connection: SshConnection, previous: SshHelperClient, signal: AbortSignal) {
	while (!signal.aborted) {
		const helper = await connection.helper().catch(() => undefined);
		signal.throwIfAborted();
		if (helper && helper !== previous && !helper.isClosed) return helper;
		await delay(HELPER_RECONNECT_DELAY_MS);
	}
	throw unverifiable();
}

/** 终态已核实，清理日志失败不改变退出结果。 */
function removeRemoteTask(helper: SshHelperClient, id: string) {
	void helper.call("proc.remove", { id }, AbortSignal.timeout(STOP_TIMEOUT_MS)).catch(() => {
		console.warn("Failed to remove the completed remote task record.");
	});
}

async function stopRemoteTask(
	connection: SshConnection,
	initial: SshHelperClient,
	task: HelperTaskStatus,
	signal: AbortSignal,
) {
	let helper = initial;
	let killSent = false;
	let disconnected = initial.isClosed;
	const params = { id: task.id };
	while (!signal.aborted) {
		if (disconnected || helper.isClosed) {
			helper = await reconnect(connection, helper, signal);
			disconnected = true;
		}
		signal.throwIfAborted();
		// 新通道须先核实身份。kill 的回执丢失或仍为 live 时只能查状态，不补发。
		const method = disconnected || killSent || task.state === "exited" ? "proc.status" : "proc.kill";
		if (method === "proc.kill") killSent = true;
		try {
			const reply = await helper.call<unknown>(method, params, signal);
			signal.throwIfAborted();
			assertStatus(reply, task);
			if (reply.state === "exited") {
				if (reply.outputSize < task.outputSize || (task.state === "exited" && reply.exitCode !== task.exitCode))
					throw unverifiable();
				if (!killSent) return { helper, status: reply };
				removeRemoteTask(helper, task.id);
				return undefined;
			}
			if (task.state === "exited") throw unverifiable();
			disconnected = false;
			if (killSent) await delay(100);
		} catch (error) {
			if (!(error instanceof SshHelperClosedError)) throw error;
			disconnected = true;
		}
	}
	throw unverifiable();
}

function completeOutput(
	helper: SshHelperClient,
	progress: RemoteOutput,
	onOutput: (text: string) => void,
	signal: AbortSignal,
) {
	const trailing = progress.normalizer.flush();
	if (trailing) onOutput(trailing);
	signal.throwIfAborted();
	removeRemoteTask(helper, progress.status.id);
	return progress.status.exitCode;
}

async function readRemoteTask(
	connection: SshConnection,
	initial: SshHelperClient,
	progress: RemoteOutput,
	onOutput: (text: string) => void,
	signal: AbortSignal,
) {
	let helper = initial;
	const task = progress.status;
	while (!signal.aborted) {
		if (helper.isClosed) helper = await reconnect(connection, helper, signal);
		signal.throwIfAborted();
		const { offset, status: previous } = progress;
		let read: unknown;
		try {
			read = await helper.call<unknown>("proc.read", { id: task.id, offset, waitMs: HELPER_READ_WAIT_MS }, signal);
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof SshHelperClosedError) {
				helper = await reconnect(connection, helper, signal);
			} else {
				// 日志暂时不可读不是进程退出。仍存活时保留停止入口和配额，按原偏移重读。
				try {
					const status = await helper.call<unknown>("proc.status", { id: task.id }, signal);
					assertStatus(status, task);
					if (status.state !== "live") throw error;
					await delay(HELPER_RECONNECT_DELAY_MS);
				} catch (probeError) {
					if (!(probeError instanceof SshHelperClosedError)) throw probeError;
					helper = await reconnect(connection, helper, signal);
				}
			}
			continue;
		}
		signal.throwIfAborted();
		if (!isRecord(read)) throw unverifiable();
		assertStatus(read.status, task);
		if (
			typeof read.data !== "string" ||
			typeof read.nextOffset !== "number" ||
			!Number.isSafeInteger(read.nextOffset) ||
			read.nextOffset < offset ||
			read.nextOffset > read.status.outputSize ||
			read.status.outputSize < previous.outputSize ||
			(previous.state === "exited" && read.status.exitCode !== previous.exitCode) ||
			(read.data === "" && previous.outputSize > offset) ||
			read.nextOffset - offset > 1024 * 1024 ||
			(read.data === "") !== (read.nextOffset === offset) ||
			// Go 序列化 UTF-8 非法字节时会替换为 U+FFFD，不能按替换后的长度推算原偏移。
			(!read.data.includes("\uFFFD") && Buffer.byteLength(read.data) !== read.nextOffset - offset)
		)
			throw unverifiable();
		progress.offset = read.nextOffset;
		progress.status = read.status;
		if (read.data) {
			const normalized = progress.normalizer.push(read.data);
			if (normalized) onOutput(normalized);
		}
		// helper 先读日志再取状态，两次操作之间仍可能出现最后一段输出。
		if (read.status.state === "live" || read.data || progress.offset < read.status.outputSize) continue;
		return completeOutput(helper, progress, onOutput, signal);
	}
	throw unverifiable();
}

function runOnChannel(
	connection: SshConnection,
	{ command, cwd, env, onOutput, onExit, onError }: SpawnBackgroundCommandProcessOptions,
): BackgroundCommandProcess {
	const controller = new AbortController();
	const decoder = new TextDecoder();
	const normalizer = createTerminalOutputStreamNormalizer("ansi");
	const emit = (chunk: Uint8Array): void => {
		const normalized = normalizer.push(decoder.decode(chunk, { stream: true }));
		if (normalized) onOutput(normalized);
	};

	connection
		.exec(command, {
			cwd,
			env: toStringRecord(env),
			onStdout: emit,
			// 后台任务的报错和正常输出合成一条流：分开会让两者在时间上错位，
			// 而用户看的是一份滚动日志。
			onStderr: emit,
			signal: controller.signal,
		})
		.then((result) => {
			const trailing = normalizer.push(decoder.decode()) + normalizer.flush();
			if (trailing) onOutput(trailing);
			onExit(result.exitCode);
		})
		.catch((error: unknown) => {
			// 关闭本机 SSH 管道不构成远端进程组的退出回执，保留不确定性。
			if (controller.signal.aborted) {
				onError(unverifiable());
				return;
			}
			onError(error instanceof Error ? error : new Error(String(error)));
		});

	return { stop: () => controller.abort() };
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds).unref?.();
	});
}

function toStringRecord(env: NodeJS.ProcessEnv): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") result[key] = value;
	}
	return result;
}

const localBackgroundCommandOutputStore = createNodeTemporaryBackgroundCommandOutputStore("pi-square-remote-task");
