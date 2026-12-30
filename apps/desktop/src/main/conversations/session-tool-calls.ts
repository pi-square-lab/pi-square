import type { HistoryEntry } from "@pi-square/runtime-core";
import type { ToolCallRecord } from "../../preload/api.js";
import { withSessionReview } from "./managed-session-review.js";

export function readSessionToolCalls(path: string): Promise<ToolCallRecord[]> {
	return withSessionReview(path, "read", async ({ pages }) => {
		// 读取从尾页向前，配对则必须从头开始；不保留无工具的历史或助手正文。
		const blocks: Extract<HistoryEntry, { type: "message" }>["message"][] = [];
		for await (const page of pages()) {
			for (let index = page.length - 1; index >= 0; index--) {
				const entry = page[index];
				if (entry.type !== "message") continue;
				const { message } = entry;
				if (message.role === "toolResult") blocks.push(message);
				if (message.role === "assistant") {
					const content = message.content.filter((block) => block.type === "toolCall");
					if (content.length) blocks.push({ ...message, content });
				}
			}
		}
		const pending = new Map<string, ToolCallRecord>();
		const results: ToolCallRecord[] = [];
		let nextId = 0;
		for (const message of blocks.reverse()) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type !== "toolCall" || !block.id || !block.name) continue;
					pending.set(block.id, {
						id: String(++nextId),
						toolName: block.name,
						toolCallId: block.id,
						timestamp: new Date(message.timestamp).toISOString(),
						args: block.arguments,
						isError: false,
					});
				}
			} else if (message.role === "toolResult") {
				const call = pending.get(message.toolCallId);
				if (!call) continue;
				results.push({ ...call, result: message.content, isError: message.isError });
				pending.delete(message.toolCallId);
			}
		}
		return [...results, ...pending.values()];
	});
}
