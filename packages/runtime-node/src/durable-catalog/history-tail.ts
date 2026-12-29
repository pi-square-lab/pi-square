import type { ConversationDocument, HistoryEntry } from "@pi-square/runtime-core";
import { iterateConversationHistory, projectConversationDocumentHistory } from "@pi-square/runtime-core/conversation";
import type { DurableHistoryWindowRequest, DurableHistoryWindowResult } from "./history-page.js";

export function checkHistoryTail(tail: number) {
	if (!Number.isSafeInteger(tail) || tail < 1 || tail > 128) throw new Error("Invalid Durable history limit");
}

// Worker 每次刷新都交付新的不可变文档。只记结构判定，不持有旧视图或正文。
const chains = new WeakMap<ConversationDocument, boolean>();

function isSingleChain(document: ConversationDocument) {
	const cached = chains.get(document);
	if (cached !== undefined) return cached;
	const seen = new Set<string>();
	let parent: string | null = null;
	const linear =
		document.entries.every((entry) => {
			if (!entry.id || entry.parentId !== parent || seen.has(entry.id)) return false;
			seen.add(entry.id);
			parent = entry.id;
			return true;
		}) && parent === document.activeLeafId;
	chains.set(document, linear);
	return linear;
}

export function projectHistoryTail(document: ConversationDocument, tail: number) {
	checkHistoryTail(tail);
	if (document.entries.length > tail && isSingleChain(document)) {
		const entries = document.entries.slice(-tail);
		if (entries.every((entry) => entry.type === "message" || entry.type === "compaction")) {
			const page = projectConversationDocumentHistory({ ...document, entries });
			if (page.length === tail) return page;
		}
	}
	const page = [];
	for (const { row } of iterateConversationHistory(document, "descending")) {
		page.push(row);
		if (page.length === tail) break;
	}
	return page.reverse();
}

// 只缓存文档结构，不保留消息副本。单链每个条目恰有一行时，下一页可直接切片。
const oneRowPerEntry = new WeakSet<ConversationDocument>();

export function projectHistoryWindow(
	document: ConversationDocument,
	request: DurableHistoryWindowRequest,
): DurableHistoryWindowResult {
	const { limit } = request;
	checkHistoryTail(limit);
	const { revision } = document;
	if (
		"offset" in request &&
		(request.revision !== revision || !Number.isSafeInteger(request.offset) || request.offset < 0)
	)
		throw new Error("Stale Durable history window");
	if (oneRowPerEntry.has(document)) {
		const total = document.entries.length;
		const start = "offset" in request ? request.offset : Math.max(0, total - limit);
		const slice = document.entries.slice(start, start + limit);
		const entries = projectConversationDocumentHistory({
			...document,
			entries: slice,
			activeLeafId: slice.at(-1)?.id ?? null,
		});
		return { revision, total, entries, deferred: [] };
	}
	// 首次必须统计可见总数。反向读尾页；正向读前页。隐藏行、兄弟版本和一条多行由 Core 裁决。
	const entries: HistoryEntry[] = [];
	const tail = "tail" in request;
	let total = 0;
	for (const { row } of iterateConversationHistory(document, tail ? "descending" : "ascending")) {
		if (entries.length < limit && (tail || total >= request.offset)) entries.push(row);
		total++;
	}
	if (
		total === document.entries.length &&
		isSingleChain(document) &&
		document.entries.every((entry) => entry.type === "message" || entry.type === "compaction")
	)
		oneRowPerEntry.add(document);
	return { revision, total, entries: tail ? entries.reverse() : entries, deferred: [] };
}
