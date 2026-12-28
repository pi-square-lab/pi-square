import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	GenerationTask,
	ROOT_CONVERSATION_ID,
	type Storage,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { check, type DurableChildPolicy, grantOf, isRound, master, proof, type Round, taskName } from "./contracts.js";
import { fitsPrior, manualPair, maxPrior } from "./projection.js";
import { requestId } from "./round.js";

function invalid(): never {
	throw new Error("Unverified Durable child link or receipt");
}
function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
async function parentTool(storage: Storage, owner: ConversationId, id: TaskId, entryId: EntryId, callId: string) {
	const tool = await storage.task(id, ctx);
	const input = tool?.input;
	if (
		tool?.kind !== ToolTask.definition.name ||
		tool.conversationId !== owner ||
		tool.state.status !== "terminal" ||
		tool.state.outcome.status !== "completed" ||
		!object(input) ||
		input.kind !== "model" ||
		typeof input.assistant !== "number"
	)
		invalid();
	const source = (await storage.entry(owner, input.assistant as EntryId, ctx))?.entry;
	if (source?.conversationId !== owner) invalid();
	const assistant = source.model?.[0];
	if (
		assistant?.role !== "assistant" ||
		!assistant.content.some((part) => part.type === "toolCall" && part.name === master && part.id === input.callId)
	)
		invalid();
	const result = tool.state.outcome.result;
	if (!object(result) || result.kind !== "model" || result.entryId !== entryId || input.callId !== callId) invalid();
}

async function receipts(storage: Storage, child: ConversationId, history: Round[], manual: boolean) {
	const prior: { prompt: string; answer: string }[] = [];
	let last = 0;
	const remaining = new Set(
		history
			.filter((r) => r.state.outcome?.status === "completed" || r.state.checkpoint?.phase === "receipt")
			.map((r) => r.id),
	);
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanSubmissions({ conversationId: child }, 128, cursor, ctx);
		for (const record of page.items) {
			const round = history.find((r) => r.id === record.notify?.taskId);
			if (
				!round ||
				record.requestId !== requestId(round.id) ||
				record.notify?.key !== "child-settled" ||
				record.type !== "input" ||
				(record.status !== "done" && record.status !== "unanswered")
			)
				invalid();
			if (round.state.status !== "terminal") {
				const checkpoint = round.state.checkpoint;
				if (
					checkpoint?.phase !== "receipt" ||
					checkpoint.child !== child ||
					checkpoint.submission !== record.id ||
					!remaining.delete(round.id)
				)
					invalid();
			} else if (round.state.outcome.status === "completed") {
				if (record.status !== "done" || record.id !== round.state.outcome.result || !remaining.delete(round.id))
					invalid();
			}
			if (record.status !== "done") continue;
			const answer = (await storage.entry(child, record.answer, ctx))?.entry;
			if (manual && round.state.outcome?.status === "completed") {
				const input = (await storage.entry(child, record.entry, ctx))?.entry;
				const pair = manualPair(round, input, answer);
				if (!pair || record.entry <= last || record.answer <= record.entry || history[prior.length] !== round)
					invalid();
				if (round !== history.at(-1)) prior.push(pair);
				last = record.answer;
			}
			const generation = answer?.byTaskId && (await storage.task(answer.byTaskId, ctx));
			if (
				answer?.model?.[0]?.role !== "assistant" ||
				generation?.kind !== GenerationTask.definition.name ||
				generation.conversationId !== child ||
				generation.state.status !== "terminal" ||
				generation.state.outcome.status !== "completed"
			)
				invalid();
		}
		cursor = page.next;
	} while (cursor);
	if (remaining.size || (manual && history.length > 1 && (prior.length !== history.length - 1 || !fitsPrior(prior))))
		invalid();
}

/** 仅恢复已验证的后台排队或待认领终态；不能把在途模型、工具或父调用当成可重放。 */
export async function preflightChildren(
	storage: Storage,
	policy?: DurableChildPolicy,
	forks?: ReadonlySet<ConversationId>,
	background?: Set<TaskId>,
	selected = ROOT_CONVERSATION_ID,
): Promise<Set<ConversationId>> {
	const children = new Set<ConversationId>();
	const groups = new Map<number, { owner: ConversationId; child: ConversationId; history: Round[] }>();
	let cursor: Cursor | undefined;
	let root = false;
	do {
		const page = await storage.scanConversations({}, 128, cursor, ctx);
		for (const row of page.items) {
			if (forks?.has(row.id)) continue;
			if (row.id === ROOT_CONVERSATION_ID && !row.parent && !row.owner) {
				root = true;
				continue;
			}
			const owner = row.owner?.conversationId;
			if (
				row.parent ||
				!row.owner ||
				owner === undefined ||
				groups.has(row.owner.taskId) ||
				(owner !== ROOT_CONVERSATION_ID && !(policy?.manual && forks?.has(owner)))
			)
				invalid();
			children.add(row.id);
			groups.set(row.owner.taskId, { owner, child: row.id, history: [] });
		}
		cursor = page.next;
	} while (cursor);
	if (!root) invalid();
	const seen = new Map<TaskId, ConversationId>();
	const approved = new Set<TaskId>();
	const parents = new Map<TaskId, { owner: ConversationId; proofs: string[] }>();
	do {
		const page = await storage.scanTasks({ kind: taskName, order: "ascending" }, 128, cursor, ctx);
		for (const task of page.items) {
			if (!policy || !object(task.input)) invalid();
			const initialId = task.input.origin ?? task.id;
			if (typeof initialId !== "number") invalid();
			const group = groups.get(initialId);
			if (!group || !isRound(task, group.owner)) invalid();
			const { origin, parent, revision } = task.input;
			if (policy.manual) {
				// 只读旧审阅终态：验权时沿用原修订，后续 proof 仍由未改写的原始 input 计算。
				const oldReview =
					policy.revision === "manual-team-v1" &&
					revision === "manual-review-v1" &&
					task.state.status === "terminal" &&
					task.input.type === "reviewer";
				if (
					(origin !== undefined &&
						(revision !== "manual-team-v1" ||
							group.history.length > maxPrior ||
							group.history[0]?.input.revision !== revision ||
							group.history.at(-1)?.state.outcome?.status !== "completed" ||
							task.input.modelPolicy !== group.history[0].input.modelPolicy ||
							task.input.mode !== "queue")) ||
					task.input.after !== undefined ||
					task.input.prompt.length > 4096 ||
					task.input.summary.length > 120 ||
					task.input.batch !== undefined ||
					!check(oldReview ? { ...policy, revision } : policy, task.input)
				)
					invalid();
			} else if (revision !== policy.revision) invalid();
			const { child, history } = group;
			const initial = history[0];
			if (
				origin !== initial?.id ||
				(task.input.after !== undefined && task.input.after !== history.at(-1)?.id) ||
				(initial &&
					(!isDeepStrictEqual(grantOf(task.input), grantOf(initial.input)) ||
						initial.input.name !== task.input.name ||
						initial.input.parent === parent))
			)
				invalid();
			if (task.state.status !== "terminal") {
				const checkpoint = task.state.checkpoint;
				if (
					!background ||
					task.conversationId !== selected ||
					!check(policy, task.input) ||
					!checkpoint ||
					task.abortRequested ||
					(checkpoint.phase !== "admit" && checkpoint.child !== child)
				)
					invalid();
				if (task.state.status === "sleeping" && checkpoint.phase !== "receipt") invalid();
				if (
					task.state.status === "waiting" &&
					// waiting 可短暂指向已终态前驱，但必须由同支先前轮派发。
					(checkpoint.phase !== "admit" ||
						!task.state.on.length ||
						task.state.on.some((id) => seen.get(id) !== group.owner))
				)
					invalid();
				approved.add(task.id);
			}
			seen.set(task.id, group.owner);
			const batch = parents.get(parent) ?? { owner: group.owner, proofs: [] };
			if (batch.owner !== group.owner) invalid();
			batch.proofs.push(proof(task.input, child, task.id));
			parents.set(parent, batch);
			history.push({ ...task, child });
		}
		cursor = page.next;
	} while (cursor);
	// 即使整条子链（Task 和 Conversation）同时丢失，也不能将成功派发的父 Entry 当作未派发。
	if (policy)
		for (const conversationId of [ROOT_CONVERSATION_ID, ...(forks ?? [])]) {
			do {
				const page = await storage.scanEntries({ conversationId, order: "descending" }, 128, cursor, ctx);
				for (const entry of page.items) {
					// Pi 逆序扫描会继续进入继承前缀。前缀已在原支核实，不能再核销一次。
					if (entry.conversationId !== conversationId) break;
					const value = entry.model?.[0];
					if (
						value?.role !== "toolResult" ||
						value.toolName !== master ||
						!object(value.details) ||
						!("children" in value.details)
					)
						continue;
					if (
						!entry.byTaskId ||
						value.isError ||
						parents.get(entry.byTaskId)?.owner !== conversationId ||
						!isDeepStrictEqual(parents.get(entry.byTaskId)?.proofs, value.details.children)
					)
						invalid();
					await parentTool(storage, conversationId, entry.byTaskId, entry.id, value.toolCallId);
					parents.delete(entry.byTaskId);
				}
				cursor = page.items.at(-1)?.conversationId === conversationId ? page.next : undefined;
			} while (cursor);
		}
	if (parents.size) invalid();
	for (const { child, history } of groups.values()) {
		if (!history.length) invalid();
		await receipts(storage, child, history, !!policy?.manual);
		const live = ["pending", "running", "waiting", "sleeping", "completing"] as const;
		for (const status of live)
			if ((await storage.scanTasks({ conversationId: child, status }, 1, undefined, ctx)).items.length) invalid();
	}
	for (const id of approved) background?.add(id);
	return children;
}
