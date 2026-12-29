import { createHash, randomUUID } from "node:crypto";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import {
	ConversationBusy,
	type ConversationId,
	defineDoc,
	defineDocFamily,
	type EntryId,
	type EntryRecord,
	type HarnessOptions,
	InboxDoc,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type TaskId,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@pi-square/runtime-core";
import { sessionBusyError } from "@pi-square/runtime-core/failures";
import { isInputMetadata, isQueuedModelSelection } from "./input.js";
import type { OperationKey } from "./operation.js";
import { type DurableHostBinding, type InputModes, unsupported } from "./ports.js";
import type { DurableSession } from "./session.js";

export const owner = defineDoc<{
	sessionId: string;
	agentId: string;
	cwd: string;
	revision: string;
	createdAt: number;
	/** 仅记录会话选择。旧隔离库缺失此字段时使用受信宿主初始值。 */
	defaultModelKey?: string;
	historyTree?: 1;
	forkPoint?: { marker: EntryId; entryId: string };
	internalInput?: 1;
	contextDelivery?: 1;
	forks?: { sessionId: string; path: string; id: ConversationId; at: number }[];
}>({
	kind: "pi-square.owner",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ sessionId: "", agentId: "", cwd: "", revision: "", createdAt: 0 }),
	checkpointWhen: () => true,
});

export const controls = defineDoc<{
	paused: boolean;
	revision?: number;
	order?: number[];
	// Pi 放置策略只提供 ID 与模式。这里只标记必须独立绑定的 ID，模型键仍只随原输入保存。
	modelInputs?: Record<string, true>;
	withdrawing?: number;
	clearing?: SubmissionId[];
	/** 仅保留待认领的物理身份。Pi 的终态会删除 memo，不能把 aborted 当作物理取消。 */
	operations?: OperationKey[];
	/** 早期隔离库只允许一个未决键，读取后归入同一集合。 */
	operation?: OperationKey;
	resumedFailure?: number;
	editedFailure?: number;
	historyChanged?: true;
	continuations?: Record<string, number>;
	compact?: { id: string; before: number[]; instructions?: string };
	barrier?: { task?: TaskId; previous: number };
	// 只记录合并进入同一 Run 的额外输入与首个 Submission 的关系。
	joined: Record<string, number>;
}>({
	kind: "pi-square.inbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ paused: false, joined: {} }),
	checkpointWhen: () => true,
});

export const receipt = defineDocFamily<{ digest: string; id: number }, null>({
	kind: "pi-square.receipt",
	version: 1,
	family: true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ digest: "", id: 0 }),
	checkpointWhen: () => true,
});

export function canonical(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

export function prepare(request: RuntimeTurnPrompt, sessionId: string) {
	const messageId = request.messageId ?? randomUUID();
	if (
		typeof messageId !== "string" ||
		!messageId.trim() ||
		messageId.startsWith("pi:") ||
		typeof request.text !== "string"
	)
		throw new Error("Invalid Durable message");
	const input = Object.fromEntries(
		Object.entries({ ...request, sessionId, messageId }).filter(([, v]) => v !== undefined),
	);
	if (!isJsonValue(input)) throw new Error("Invalid Durable request data");
	const digest = createHash("sha256").update(canonical(input)).digest("hex");
	const key = `user:${messageId}`;
	const content: UserInput = [{ type: "text", text: request.text }, ...structuredClone(request.images ?? [])];
	const { attachments, context, promptRef, metadata } = request;
	const extra = Object.fromEntries(
		Object.entries({ attachments, context, promptRef, metadata }).filter(([, v]) => v !== undefined),
	);
	if (!isJsonValue(extra) || typeof extra !== "object" || Array.isArray(extra) || !isInputMetadata(extra))
		throw new Error("Invalid Durable input metadata");
	const data: Record<string, JsonValue> = extra;
	return { key, digest, messageId, content, extra: data, kind: "pi-square.user" as const };
}

export const internalPrefix = "pi:internal:goal:";
export const internalKind = "pi-square.internal";

export async function prepareInternal(port: NonNullable<DurableHostBinding["internalInput"]>, sessionId: string) {
	const value = await port.resolve();
	if (
		value?.source !== "goal" ||
		typeof value.id !== "string" ||
		!value.id.trim() ||
		typeof value.text !== "string" ||
		!value.text.trim()
	)
		throw new Error("Missing or invalid Durable internal input");
	const { source, id, text } = value;
	const key = internalPrefix + id;
	const extra = { version: 1, source, id };
	const digest = createHash("sha256")
		.update(canonical({ ...extra, sessionId, text }))
		.digest("hex");
	const content: UserInput = [{ type: "text", text }];
	return { key, digest, messageId: key, content, extra, kind: internalKind, text } as const;
}

export function checkQueueBytes(limit: number | undefined, value: unknown) {
	if (limit === undefined) return;
	if (!Number.isSafeInteger(limit) || limit < 1 || Buffer.byteLength(JSON.stringify(value)) > limit)
		throw new Error("Durable queue capacity exceeded");
}

export async function admit(
	tx: Tx,
	{ root, projection }: Pick<DurableSession, "root" | "projection">,
	request: RuntimeTurnPrompt,
	input: ReturnType<typeof prepare> | Awaited<ReturnType<typeof prepareInternal>>,
	mode: "prompt" | "queue" | "wait" | "replay",
	start: (id?: SubmissionId) => Promise<void>,
	product: boolean | "implicit" | "direct",
	maxQueueBytes?: number,
	queuedReasoning?: true,
) {
	const { digest, key, content } = input;
	const prior = await tx.submissionByRequest(root.id, key);
	if (!prior && mode === "replay") return undefined;
	const record = await tx.doc(receipt, root.id, key, null);
	if (prior) {
		if (prior.type !== "input" || record.id !== prior.id || record.digest !== digest)
			throw new Error("Durable request conflict");
		return { id: prior.id, queued: prior.status === "queued", existing: true };
	}
	if (record.digest || record.id) throw new Error("Orphan Durable receipt");
	if (projection.inheritedKeys.has(key)) throw new Error("Conflicting inherited message ID");
	const { live, state, inbox } = await inspectInbox(tx, root.id);
	if (mode === "queue" && !live.run) return undefined;
	if (mode === "wait" && live.run) throw new ConversationBusy(root.id);
	if (!product && Object.keys(input.extra).some((k) => k !== "metadata"))
		unsupported("product context and file references");
	if (state.barrier && !state.compact) unsupported("admission during compaction");
	const queued = Boolean(live.run || state.paused || state.compact || inbox.items.length);
	if (input.kind === internalKind && queued) throw sessionBusyError();
	// 先核对已有收据。没有绑定版本的产品输入不能滞留 Inbox 或并入别的 Run。
	if (queued && product === "direct") throw new Error("Unsupported queued product input");
	let data = input.extra;
	const { modelKey, reasoning } = request;
	if (queued && (modelKey !== undefined || reasoning !== undefined)) {
		if (
			product !== true ||
			(reasoning !== undefined && queuedReasoning !== true) ||
			!isQueuedModelSelection(modelKey, reasoning)
		)
			unsupported("queued model override");
		data = { ...data, modelKey, ...(reasoning !== undefined && { reasoning }) };
	}
	if (!live.run && state.operations?.length)
		throw new Error(`operation_unconfirmed:${state.operations[0].operationId}`);
	if (state.withdrawing || state.clearing) throw new Error("Withdrawal in progress");
	if (queued && maxQueueBytes !== undefined) {
		// 原键命中不重复扣费。仅以此事务内的 Inbox 为准，不能用上一次 queue.changed 快照准入。
		// 每项另预留显示字段、十进制 ID、顺序和检查点标记，控制项不携带用户正文。
		const pending = inbox.items.filter((item) => item.mode !== "write");
		checkQueueBytes(maxQueueBytes - 128 * (pending.length + 1), [
			...pending.map((item) => item.content),
			{ ...request, messageId: input.messageId },
		]);
	}
	if (!queued && !product) await start();
	// 终态提交与显式 releaseInbox 之间的新输入不能抢先放置、沿用已释放的绑定。
	const defer = queued && !live.run && !state.paused;
	if (defer) state.paused = true;
	const id = await root.admit(tx, {
		type: "input",
		content,
		requestId: key,
		...(product && { entry: { kind: input.kind, data } }),
		onAbort: "keep",
		whenBusy: mode === "wait" ? "reject" : (request.streamingBehavior ?? (mode === "queue" ? "followUp" : "reject")),
	});
	if (defer) state.paused = false;
	const pending = inbox.items.some((item) => item.id === id);
	if (input.kind === internalKind && pending) throw sessionBusyError();
	if (!queued && product) await start(id);
	if (pending) {
		state.revision = (state.revision ?? 0) + 1;
		if (queued && modelKey) {
			state.modelInputs ??= {};
			state.modelInputs[String(id)] = true;
		}
	}
	record.digest = digest;
	record.id = id;
	return { id, queued: pending, existing: false };
}

export async function committedOperation(
	reader: Pick<Tx, "task"> & { entry(id: EntryId): Promise<EntryRecord | undefined> },
	id: ConversationId,
	key: OperationKey,
) {
	const task = await reader.task(Number(key.taskId) as TaskId);
	// 同库各支共用 Task ID 空间；父支的已提交结果不是本支的收据。
	if (task?.conversationId !== id) throw new Error("Unverified Durable operation owner");
	if (task.state.status !== "terminal" || task.state.outcome.status !== "completed") return false;
	const result = task.state.outcome.result;
	if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.entryId !== "number")
		return false;
	const entry = await reader.entry(result.entryId as EntryId);
	if (entry && entry.conversationId !== id) throw new Error("Unverified Durable operation owner");
	const message = entry?.model?.[0];
	if (entry?.byTaskId !== task.id || message?.role !== "toolResult" || message.toolCallId !== key.callId) return false;
	const details = message.details;
	return (
		!!details &&
		typeof details === "object" &&
		"operationId" in details &&
		details.operationId === key.operationId &&
		"digest" in details &&
		details.digest === key.digest
	);
}

export async function inspectInbox(tx: Tx, id: ConversationId) {
	const state = await tx.doc(controls, id);
	const live = await tx.doc(LiveDoc, id);
	const inbox = await tx.doc(InboxDoc, id);
	if (state.operation) {
		if (state.operations) throw new Error("Conflicting operation references");
		state.operations = [state.operation];
		delete state.operation;
	}
	if (!live.run && state.operations?.length) {
		const remaining: OperationKey[] = [];
		for (const key of state.operations) if (!(await committedOperation(tx, id, key))) remaining.push({ ...key });
		if (remaining.length) {
			state.operations = remaining;
			state.paused = true;
		} else delete state.operations;
	}
	if (
		!live.run &&
		live.runFailure &&
		state.resumedFailure !== live.runFailure.taskId &&
		(state.compact || inbox.items.some((item) => item.mode !== "write"))
	)
		state.paused = true;
	return { state, live, inbox };
}

export function orderItems<T extends { id: number }>(items: readonly T[], order?: readonly number[]) {
	const ranks = new Map(order?.map((id, i) => [id, i]));
	return [...items].sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size));
}
export type Intent = {
	run?: number;
	stop?: boolean;
	priorities?: SubmissionId[];
	continuation?: string;
	internalContinuation?: true;
};

export function policy(
	modes: InputModes,
	intent: () => Intent | undefined,
	activeConversation: ConversationId = ROOT_CONVERSATION_ID,
	isolateInput?: () => boolean,
): NonNullable<HarnessOptions["inboxPolicy"]> {
	return async ({ phase, conversationId, runId, items }, docs) => {
		if (conversationId !== activeConversation) return undefined;
		const state = await docs.doc(controls, conversationId);
		const current = intent();
		const active = current?.run === runId ? current : undefined;
		if (runId && active?.stop) {
			state.paused = state.paused || !!state.compact || items.length > 0 || phase === "settle";
			return "stop";
		}
		// Pi 在 final 之前判定是否接纳续跑。此处只返回 [] 不能阻止已提出的续跑。
		if (
			phase === "final" &&
			active?.internalContinuation &&
			(state.paused || state.compact || state.barrier || state.withdrawing || state.clearing)
		)
			return "stop";
		// Pi 仅在最终边界无用户项且没有停止时追加 onYield 输入。摘要键和该 Entry 同事务。
		if (phase === "final" && runId && active?.continuation && !items.length) {
			state.continuations ??= {};
			state.continuations[active.continuation] = runId;
		}
		// 下一轮由宿主在旧绑定已释放后原位放置，不能在 final 内沿用旧模型。
		if (
			state.paused ||
			state.withdrawing ||
			state.clearing ||
			state.barrier ||
			(phase !== "idle" && phase !== "request")
		)
			return [];
		if (runId && isolateInput?.()) return [];
		const candidates = orderItems(items, state.order).filter(
			(item) => !state.compact || state.compact.before.includes(item.id),
		);
		const selectedIds = active?.priorities ?? [];
		const priorities = orderItems(
			candidates.filter((item) => selectedIds.includes(item.id)),
			selectedIds,
		);
		const eligible = priorities.length
			? priorities
			: candidates.filter((item) => phase === "idle" || item.mode === "steer");
		// 指定优先和 steer 也不能借用在途模型；all 只合并首个独立输入之前的普通消息。
		const bound = eligible.findIndex((item) => state.modelInputs?.[String(item.id)]);
		if (runId && bound === 0) return [];
		const all = (phase === "idle" ? modes.followUp : modes.steering) === "all";
		const selected = eligible.slice(0, !all || bound === 0 ? 1 : bound > 0 ? bound : undefined);
		if (selected.length) {
			state.revision = (state.revision ?? 0) + 1;
			if (state.order) state.order = state.order.filter((id) => !selected.some((item) => item.id === id));
			if (bound === 0 && state.modelInputs) delete state.modelInputs[String(selected[0].id)];
		}
		const leader = runId ?? selected[0]?.id;
		for (const { id } of selected) if (id !== leader) state.joined[String(id)] = leader;
		return selected.map((item) => item.id);
	};
}
