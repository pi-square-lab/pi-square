import type { ConversationDocument } from "@pi-square/runtime-core";
import { iterateConversationHistory, projectConversationDocumentHistory } from "@pi-square/runtime-core/conversation";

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
