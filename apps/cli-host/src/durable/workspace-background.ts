import { randomUUID } from "node:crypto";
import {
	createOperationHost,
	type DurableHandlers,
	type DurableParams,
	type DurablePeer,
	type DurableReply,
	type OperationHostOptions,
	type OperationIdentity,
	type OperationOutcome,
	type OperationResult,
	operationDigest,
} from "@pi-square/runtime-node/durable";

type State = DurableParams<"command.changed">;
type Job = { state: State; stop: AbortController; done?: Promise<void>; output?: string };
type Inspection = DurableReply<"command.inspect">;

function physicalKey(key: OperationIdentity) {
	const inner = `background:${operationDigest([key.operationId, key.target])}`;
	return { ...key, operationId: inner, taskId: inner, target: inner };
}
function clearKey(id: string) {
	const key = `clear:${id}`;
	return { operationId: key, taskId: key, target: key, callId: id, digest: operationDigest({}) };
}
function terminal(status: string): Inspection["status"] {
	return status === "succeeded" ? "completed" : status === "failed" ? "failed" : "unconfirmed";
}
const ticket = (id: string, startedAt: number) =>
	`Background command accepted: ${id} at ${startedAt}. Execution outcome not yet confirmed. Output is only available to the local user.`;

// 受理是模型可见的唯一结果；内层派发键、清除标记及明文输出不交给 Worker。
export function backgroundCommands(target: string) {
	const sessions = new WeakMap<AbortSignal, ReturnType<typeof attach>>();
	function current(connection?: AbortSignal) {
		const session = connection && !connection.aborted && sessions.get(connection);
		if (!session) throw new Error("Retired command session");
		return session;
	}
	const handlers: DurableHandlers = {
		"command.inspect": (key, context) => current(context.connection).inspect(key),
		"command.output"({ id }, context) {
			const job = current(context.connection).jobs.get(id);
			if (!job || job.output === undefined || (job.state.status !== "completed" && job.state.status !== "failed"))
				return {};
			return { output: job.output };
		},
		async "command.stop"({ id }, context) {
			const job = current(context.connection).jobs.get(id);
			if (!job || job.state.status !== "running") return { accepted: false };
			job.stop.abort();
			await job.done;
			return { accepted: true };
		},
		async "command.clear"({ ids }, context) {
			const session = current(context.connection);
			for (const id of ids) await session.clear(id);
			return { accepted: true };
		},
	};
	function attach(
		control: DurablePeer,
		options: OperationHostOptions,
		lookup: (key: OperationIdentity) => Promise<OperationResult>,
	) {
		const jobs = new Map<string, Job>();
		const known = new Set<string>();
		// 只读核账，唯一可写入的是另一个幂等命名空间的清除标记。
		const records = createOperationHost({
			...options,
			approve: undefined,
			authorize: (key, action) =>
				action === "get" ||
				(action === "start" && known.has(key.callId) && key.target === clearKey(key.callId).target),
			async execute() {
				return { status: "succeeded" };
			},
		});
		async function notify(job: Job) {
			if (control.signal.aborted) return;
			const { accepted } = await control.request("command.changed", job.state);
			if (!accepted) throw new Error("Command observation retired");
		}
		async function receipt(ref: DurableParams<"command.inspect">) {
			const key = { ...ref, target };
			const original = await lookup(key);
			const match = original.output?.match(/^Background command accepted: ([0-9a-f-]{36}) at ([0-9]+)\./);
			if (original.status !== "succeeded" || !match || original.output !== ticket(match[1], Number(match[2])))
				throw new Error("Unverified background receipt");
			const result = await records.get(physicalKey(key));
			return { id: match[1], startedAt: Number(match[2]), result };
		}
		const session = {
			jobs,
			async settled(ref: DurableParams<"command.settled">) {
				const { id, result } = await receipt(ref);
				return { accepted: jobs.get(id)?.state.status !== "running" && terminal(result.status) !== "unconfirmed" };
			},
			async inspect(ref: DurableParams<"command.inspect">): Promise<Inspection> {
				const { id, startedAt, result } = await receipt(ref);
				const cleared = (await records.get(clearKey(id))).status === "succeeded";
				if (!cleared) known.add(id);
				return {
					id,
					operationId: ref.operationId,
					startedAt,
					status: terminal(result.status),
					cleared,
					...(result.output && { endedAt: Number(result.output) }),
				};
			},
			async clear(id: string) {
				if (!known.has(id) || jobs.get(id)?.state.status === "running") return;
				if ((await records.start(clearKey(id), {})).status !== "succeeded")
					throw new Error("Command cleanup unconfirmed");
				jobs.delete(id);
				known.delete(id);
			},
			async start(
				key: OperationIdentity,
				command: string,
				input: unknown,
				execute: (signal: AbortSignal) => Promise<OperationOutcome>,
			): Promise<OperationOutcome> {
				if (key.target !== target || control.signal.aborted) return { status: "failed" };
				if (jobs.size >= 32 || [...jobs.values()].some((job) => job.state.status === "running"))
					return { status: "failed", output: "Background command capacity reached" };
				const id = randomUUID();
				const job: Job = {
					state: {
						id,
						operationId: key.operationId,
						callId: key.callId,
						command,
						startedAt: Date.now(),
						status: "running",
					},
					stop: new AbortController(),
				};
				const signal = AbortSignal.any([control.signal, job.stop.signal]);
				const inner = physicalKey(key);
				const physical = createOperationHost({
					...options,
					signal,
					approve: undefined,
					authorize: (actual) => actual.operationId === inner.operationId && options.authorize(key, "start"),
					async execute(_, __, active) {
						const result = await execute(active);
						if (result.status === "succeeded" || result.status === "failed") job.output = result.output;
						// 物理收据只持久化状态与结束时间，绝不包含输出。
						return { status: result.status, output: String(Date.now()) };
					},
				});
				jobs.set(id, job);
				known.add(id);
				job.done = (async () => {
					let status: Inspection["status"] = "unconfirmed";
					try {
						await notify(job);
						signal.throwIfAborted();
						status = terminal((await physical.start(inner, input)).status);
					} catch {
						// 取消与断连不是未发生副作用的证明，不得重派或伪造退出码。
						if (!signal.aborted) console.warn("Background command outcome unconfirmed");
					} finally {
						physical.close();
					}
					if (status === "unconfirmed") job.output = undefined;
					job.state = { ...job.state, status, endedAt: Date.now() };
					await notify(job);
				})().catch(() => control.close());
				return { status: "succeeded", output: ticket(id, job.state.startedAt) };
			},
			async close() {
				sessions.delete(control.signal);
				for (const job of jobs.values()) job.stop.abort();
				await Promise.all([...jobs.values()].map((job) => job.done));
				jobs.clear();
				records.close();
			},
		};
		sessions.set(control.signal, session);
		return session;
	}
	return { handlers, attach };
}
