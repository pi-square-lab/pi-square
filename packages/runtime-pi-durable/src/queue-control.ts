import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type EntryId, type TaskId, ToolTask, type Tx } from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@pi-square/runtime-core";
import { checkQueueBytes, inspectInbox, orderItems } from "./admission.js";
import { restoreInput } from "./input.js";
import { type OperationKey, object, operationReference, type Receipt, terminal } from "./operation.js";
import type { DurableSession } from "./session.js";

export type DurableQueueChange =
	| { kind: "pause" }
	| { kind: "recall"; id: string }
	| { kind: "remove"; id: string }
	| { kind: "order"; ids: readonly string[] }
	| { kind: "compact"; instructions?: string };

/** 同步 Kernel 端口无法确认落盘。仅隔离组合根持有这些异步命令，不把 Harness 交给调用者。 */
export interface DurableControl {
	read(): { revision: number; ids: string[] };
	change(revision: number, change: DurableQueueChange): Promise<RuntimeTurnPrompt | undefined>;
	forceStop(turnId: string): Promise<boolean>;
	/** 中断的工具不可回写。先展示原 Host 结果，再凭原 ID 和终态显式确认。 */
	reconcile(
		acknowledge?: Pick<Receipt, "operationId" | "status">,
	): Promise<
		(Receipt & { toolName?: string; acceptance?: { taskId: string; callId: string; digest: string } }) | undefined
	>;
}

export async function forceStop(session: DurableSession, id: string) {
	session.assertOpen();
	const { root, queue, harness } = session;
	const task = await root.commit(async (tx) => {
		const { live } = await inspectInbox(tx, root.id);
		if (!live.run || id !== session.readActiveTurnId() || !queue.intent?.stop) return;
		// Pi 只把已提交的进度转为中止记录。补齐节流窗口内的可见片段，不自行追加 Entry 或记账。
		const partial = session.bridge.readPartial(id);
		if (partial && live.generation)
			live.generation.message = copyJson(partial, {
				omitUndefinedProperties: true,
			}) as JsonRepresentation<AssistantMessage>;
		return live.run.taskId;
	}, ctx);
	if (!task) return false;
	await harness.abortTask(task, ctx);
	return true;
}

// 只为固定同步工具提供原名。操作摘要以 Host 实际批准的最终参数为准，不从历史文本反推。
async function interruptedTool(tx: Tx, session: DurableSession, key: OperationKey) {
	const { binding, root } = session;
	const tools = binding.operations?.tools.filter((tool) => tool.target === key.target);
	if (!tools?.some((tool) => tool.reconcileOnAbort)) return;
	const task = await tx.task(Number(key.taskId) as TaskId);
	const input = task?.input;
	if (
		tools.length !== 1 ||
		tools[0].plugin ||
		tools[0].acceptanceOnly ||
		task?.kind !== ToolTask.definition.name ||
		task.conversationId !== root.id ||
		String(task.id) !== key.taskId ||
		task.state.status !== "terminal" ||
		!object(input) ||
		input.kind !== "model" ||
		input.callId !== key.callId ||
		typeof input.assistant !== "number" ||
		key.operationId !== operationReference(binding, binding.operations?.subject, key.taskId, key.callId)
	)
		throw new Error("Unverified interrupted operation");
	const entry = await tx.entry(input.assistant as EntryId);
	const assistant = entry?.model?.[0];
	if (
		entry?.conversationId !== root.id ||
		!task.owner ||
		entry.byTaskId !== task.owner ||
		assistant?.role !== "assistant"
	)
		throw new Error("Unverified interrupted operation owner");
	const calls = assistant.content.filter((part) => part.type === "toolCall" && part.id === key.callId);
	if (calls.length !== 1 || calls[0].type !== "toolCall" || calls[0].name !== tools[0].name)
		throw new Error("Unverified interrupted call");
	return tools[0].name;
}

export function createControl(session: DurableSession, compactId?: string): DurableControl {
	const { root, queue, harness } = session;
	return {
		read: () => ({ revision: queue.revision, ids: queue.readQueueState().entries.map((e) => e.id) }),
		async reconcile(acknowledge) {
			session.assertOpen();
			const pending = await root.commit(async (tx) => {
				const { live, state } = await inspectInbox(tx, root.id);
				if (live.run) throw new Error("Durable session busy");
				const first = state.operations?.[0];
				return first && { key: { ...first }, toolName: await interruptedTool(tx, session, first) };
			}, ctx);
			if (!pending) return;
			const { key, toolName } = pending;
			const operations = session.binding.operations;
			if (!operations) throw new Error("Missing original operation binding");
			const result = await operations.get(key);
			if (result.operationId !== key.operationId) throw new Error("Operation identity mismatch");
			const accepted =
				result.status === "succeeded" &&
				operations.tools.some((tool) => tool.target === key.target && tool.acceptanceOnly);
			if (acknowledge) {
				if (
					acknowledge.operationId !== key.operationId ||
					acknowledge.status !== result.status ||
					!terminal(key, result)
				)
					throw new Error("Unverified operation outcome");
				if (accepted && !(await operations.isSettled?.(key)))
					throw new Error("Durable operation outcome unconfirmed");
				await root.commit(async (tx) => {
					session.assertOpen();
					const { live, state } = await inspectInbox(tx, root.id);
					if (live.run || !state.operations?.length || !isDeepStrictEqual({ ...state.operations[0] }, key))
						throw new Error("Stale operation confirmation");
					state.operations.shift();
					if (!state.operations.length) delete state.operations;
					await tx.appendEntry(root.id, { kind: "pi-square.reconciled", data: key.operationId });
				}, ctx);
			}
			if (accepted) {
				const { taskId, callId, digest } = key;
				return { ...result, acceptance: { taskId, callId, digest } };
			}
			if (toolName && (result.status === "succeeded" || result.status === "failed"))
				return { operationId: key.operationId, status: result.status, toolName };
			return result;
		},
		forceStop: (id) => forceStop(session, id),
		async change(expected, change) {
			session.assertOpen();
			const command = structuredClone(change);
			const recall = await root.commit(async (tx) => {
				session.assertOpen();
				const { state, inbox } = await inspectInbox(tx, root.id);
				if (expected !== (state.revision ?? 0) || state.withdrawing || state.clearing)
					throw new Error("Stale Durable queue revision");
				const users = orderItems(
					inbox.items.filter((item) => item.mode !== "write"),
					state.order,
				);
				state.revision = expected + 1;
				switch (command.kind) {
					case "pause":
						state.paused = true;
						break;
					case "compact": {
						if (state.compact || state.barrier) throw new Error("Compaction already queued");
						state.compact = {
							id: compactId ?? `compact:${randomUUID()}`,
							before: users.map((i) => i.id),
							...(command.instructions && { instructions: command.instructions }),
						};
						break;
					}
					case "order": {
						const ids = command.ids;
						const barrier = state.compact;
						const cut = barrier ? ids.indexOf(barrier.id) : ids.length;
						if (
							cut < 0 ||
							ids.length !== users.length + Number(Boolean(barrier)) ||
							new Set(ids).size !== ids.length ||
							users.some((item) => !ids.includes(String(item.id)))
						)
							throw new Error("Invalid Durable queue order");
						state.order = ids.filter((id) => id !== barrier?.id).map(Number);
						if (barrier) {
							if (state.barrier && cut !== 0) throw new Error("Compaction already running");
							barrier.before = state.order.slice(0, cut);
						}
						break;
					}
					case "remove":
					case "recall": {
						if (command.id === state.compact?.id && !state.barrier) {
							delete state.compact;
							break;
						}
						const user = users.find((i) => String(i.id) === command.id);
						if (!user) throw new Error("Input no longer queued");
						const record = await tx.submission(user.id);
						if (record?.status !== "queued" || !record.requestId?.startsWith("user:"))
							throw new Error("Unverified queued input");
						const input = restoreInput(user.content, record.requestId.slice(5), user.entry?.data);
						if (command.kind === "recall")
							checkQueueBytes(session.binding.maxQueueBytes, { ...input, id: command.id });
						// abortSubmission 不接受 tx。先封住放置窗口，最终裁决仍只认 Pi 的原 ID。
						state.withdrawing = user.id;
						return { id: user.id, input: command.kind === "recall" ? input : undefined };
					}
				}
			}, ctx);
			if (recall) {
				const status = await harness.abortSubmission(recall.id, ctx, root.id);
				if (status !== "aborted") throw new Error("Durable withdrawal not confirmed");
				await root.commit(async (tx) => {
					const { state } = await inspectInbox(tx, root.id);
					if (state.withdrawing !== recall.id) throw new Error("Lost Durable withdrawal");
					delete state.withdrawing;
					if (state.order) state.order = state.order.filter((id) => id !== recall.id);
					if (state.modelInputs) delete state.modelInputs[String(recall.id)];
				}, ctx);
			}
			queue.changed();
			if (!session.busy && command.kind !== "pause") session.scheduleRelease();
			return recall?.input;
		},
	};
}
