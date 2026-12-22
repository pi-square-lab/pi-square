import type { ConversationDocument } from "@tengen/runtime-core";
import { projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";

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
	if (document.entries.length <= tail || !isSingleChain(document))
		return projectConversationDocumentHistory(document).slice(-tail);
	// 一条输入可能不可见或产生多行；仅接受一一对应的尾部，避免截断标记或工具关联。
	const entries = document.entries.slice(-tail);
	if (entries.every((entry) => entry.type === "message" || entry.type === "compaction")) {
		const page = projectConversationDocumentHistory({ ...document, entries });
		if (page.length === tail) return page;
	}
	return projectConversationDocumentHistory(document).slice(-tail);
}
