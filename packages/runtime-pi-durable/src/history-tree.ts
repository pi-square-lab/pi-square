import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { ContextEdit, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import {
	applyConversationDocumentCommand,
	assertConversationDocumentGraph,
	type ConversationDocument,
	type ConversationDocumentCommand,
	type ConversationDocumentCommandResult,
	conversationDocumentEntry,
	extractConversationEntryText,
	resolveConversationUserTurnTip,
	selectConversationDocumentEntries,
} from "@pi-square/runtime-core/conversation";
import { sessionBusyError } from "@pi-square/runtime-core/failures";
import { inspectInbox } from "./admission.js";
import type { DurableSession } from "./session.js";

export const historyKind = "pi-square.history";
type Operation = Extract<
	ConversationDocumentCommand,
	{ type: "active_leaf.set" | "branch.select" | "message.delete" | "user_turn.replace" | "branch_summary.append" }
>;

// 不接收任意文档命令，尤其不能用历史记录伪造消息、模型输入或工具结果。
function decode(
	value: JsonValue | undefined,
	revision: number,
): Operation | { type: "fork"; entryId: string; leafId?: string } {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(value.version !== 1 && value.version !== 2) ||
		value.revision !== revision
	)
		throw new Error("Invalid Durable history revision");
	const { type, entryId } = value;
	if (value.version === 2) {
		if (
			type !== "fork" ||
			typeof entryId !== "string" ||
			!entryId ||
			typeof value.leafId !== "string" ||
			!value.leafId
		)
			throw new Error("Invalid Durable fork point");
		return { type, entryId, leafId: value.leafId };
	}
	if (type === "active_leaf.set" && entryId === null) return { type, entryId };
	if (typeof entryId !== "string" || !entryId) throw new Error("Invalid history identity");
	if (
		type === "fork" ||
		type === "active_leaf.set" ||
		type === "branch.select" ||
		type === "message.delete" ||
		type === "user_turn.replace"
	)
		return { type, entryId };
	if (type === "branch_summary.append") {
		const { parentId, summary, details, fromHook, timestamp } = value;
		if (
			entryId.startsWith("branch-summary-") &&
			(parentId === null || (typeof parentId === "string" && parentId.length > 0)) &&
			typeof summary === "string" &&
			(fromHook === undefined || typeof fromHook === "boolean") &&
			typeof timestamp === "string" &&
			Number.isFinite(Date.parse(timestamp))
		)
			return { type, entryId, parentId, summary, details, fromHook, timestamp };
	}
	throw new Error("Invalid Durable history operation");
}

// 同一提问之后可以有多条状态链。先确定所选路径，再截到下一条用户消息之前，不能拼入旁支元数据。
export function selectedTurnTip(document: ConversationDocument, entryId: string) {
	let entries = selectConversationDocumentEntries(document);
	if (!entries.some((row) => row.id === entryId)) {
		const branch = applyConversationDocumentCommand(document, { type: "branch.select", entryId });
		entries = selectConversationDocumentEntries(branch.document);
	}
	return resolveConversationUserTurnTip({ ...document, entries }, entryId);
}

// v1 必须沿用历史算法，不能在升级后重新解释旧分叉。
function forkPrefix(
	document: ConversationDocument,
	entryId: string,
	selected?: string,
): ConversationDocumentCommandResult {
	const leafId =
		selected === undefined ? resolveConversationUserTurnTip(document, entryId) : selectedTurnTip(document, entryId);
	if (selected !== undefined && selected !== leafId) throw new Error("Inconsistent Durable fork point");
	const path = selectConversationDocumentEntries(document, leafId);
	const retained = new Set<string>();
	const entries = [];
	let parentId: string | null = null;
	for (const row of path) {
		// 标签可以从当前叶指向另一版本，不把目标所在的旁支拖进来。
		if (row.type === "label" && !retained.has(row.targetId)) continue;
		entries.push(row.parentId === parentId ? row : { ...row, parentId });
		retained.add(row.id);
		parentId = row.id;
	}
	assertConversationDocumentGraph(entries, leafId);
	return {
		changed: true,
		leafId,
		document: {
			identity: { ...document.identity, parentEntryId: entryId },
			journalVersion: 0,
			entries,
			activeLeafId: leafId,
			revision: document.revision + 1,
		},
	};
}

// 原消息仍属于原 Submission。只对离开或重返活动支线的消息追加 Pi 原生上下文编辑。
export function planHistory(
	document: ConversationDocument,
	data: JsonValue | undefined,
	source: (id: string) => Pick<EntryRecord, "id" | "model">,
) {
	const command = decode(data, document.revision);
	const target = command.type === "branch_summary.append" ? command.parentId : command.entryId;
	if (target) {
		const entry = conversationDocumentEntry(document, target);
		if (entry.type === "message" && entry.origin?.kind === "continuation")
			throw new Error("Hidden Durable history target");
	}
	const result =
		command.type === "fork"
			? forkPrefix(document, command.entryId, command.leafId)
			: applyConversationDocumentCommand(document, command);
	const prior = selectConversationDocumentEntries(document);
	const next = selectConversationDocumentEntries(result.document);
	const hasModel = (entry: ConversationDocument["entries"][number]) =>
		entry.type === "message" || (entry.type === "custom_message" && entry.modelVisible === true);
	const before = new Set(prior.filter(hasModel).map((e) => e.id));
	const after = new Set(next.filter(hasModel).map((e) => e.id));
	const edits: ContextEdit[] = [];
	for (const id of before) if (!after.has(id)) edits.push({ action: "omit", target: source(id).id });
	for (const id of after)
		if (!before.has(id)) {
			const row = source(id);
			if (!row.model) throw new Error("Missing original Durable message");
			edits.push({ action: "replace", target: row.id, messages: row.model });
		}
	// 最新 head 决定有效压缩边界。切回未压缩的支线时不能沿用另一支的摘要。
	const compact = [...next].reverse().find((e) => e.type === "compaction");
	const start = compact?.firstKeptEntryId ?? next.find(hasModel)?.id;
	const head: EntryId | "self" = start ? source(start).id : "self";
	const model = compact && source(compact.id).model;
	return { result, command, head, model, edits };
}

async function mutate(session: DurableSession, operation: Operation) {
	session.assertOpen();
	if (!session.binding.historyTree) throw new Error("Unsupported isolated Durable operation: history");
	const { projection, root } = session;
	const revision = projection.document.revision;
	const data = copyJson({ version: 1, revision, ...operation }, { omitUndefinedProperties: true });
	await session.participants?.flush();
	const result = await root.commit(async (tx) => {
		await tx.scanEntries({ conversationId: root.id, order: "descending" }, 1);
		const { live, state, inbox } = await inspectInbox(tx, root.id);
		session.assertOpen();
		if (
			session.busy ||
			live.run ||
			state.operations?.length ||
			state.operation ||
			state.barrier ||
			state.compact ||
			state.clearing ||
			state.withdrawing ||
			inbox.items.length
		)
			throw sessionBusyError();
		const { result, head, model, edits } = projection.planHistory(data);
		if (result.changed) {
			state.historyChanged = true;
			if (live.runFailure) state.editedFailure = live.runFailure.taskId;
			await tx.appendEntry(root.id, { kind: historyKind, data, head, model, edits });
		}
		return result;
	}, ctx);
	if (result.changed) await session.participants?.notify(projection.document);
	return { leafId: result.leafId };
}

export function historyCommands(session: DurableSession) {
	return {
		async navigateForEdit(entryId: string) {
			const entry = conversationDocumentEntry(session.projection.document, entryId);
			const editable =
				entry.type === "custom_message" ||
				(entry.type === "message" &&
					entry.message &&
					typeof entry.message === "object" &&
					"role" in entry.message &&
					entry.message.role === "user");
			const text = extractConversationEntryText(entry);
			await mutate(session, { type: "active_leaf.set", entryId: editable ? entry.parentId : entry.id });
			return { text, cancelled: false };
		},
		async switchBranch(entryId: string) {
			const { leafId } = await mutate(session, { type: "branch.select", entryId });
			if (!leafId) throw new Error("Missing branch leaf");
			return { leafId };
		},
		async appendBranchSummary(parentId: string | null, summary: string, details?: unknown, fromHook?: boolean) {
			const entryId = `branch-summary-${randomUUID()}`;
			await mutate(session, {
				type: "branch_summary.append",
				entryId,
				parentId,
				summary,
				details,
				fromHook,
				timestamp: new Date().toISOString(),
			});
			return { entryId };
		},
		deleteMessage: (entryId: string) => mutate(session, { type: "message.delete", entryId }),
		replaceLastUserMessage: (entryId: string) => mutate(session, { type: "user_turn.replace", entryId }),
	};
}
