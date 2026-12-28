import {
	CODING_AGENT_BACKGROUND_TASKS_READ,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_PLAN_MODE_STATE_READ,
	CODING_AGENT_SUBAGENTS_READ,
} from "@tengen/coding-agent/session-extensions";
import type { RuntimeHost } from "@tengen/runtime-core";
import type { ConversationDocumentEntry } from "@tengen/runtime-core/conversation";
import { expect, it, vi } from "vitest";
import { BROWSER_CAPTURE_CONTEXT } from "../../shared/browser-capture.js";
import { checkHandoffIdle, conversationExcerpt } from "./session-handoff.js";

vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));

const timestamp = new Date(1).toISOString();
function message(text: string) {
	return {
		type: "message" as const,
		id: "",
		parentId: null,
		timestamp,
		message: { role: "user", content: text, timestamp: 1 },
	};
}
function marker(customType: string, details?: unknown): ConversationDocumentEntry {
	return {
		type: "custom_message",
		id: "",
		parentId: null,
		timestamp,
		customType,
		content: "private",
		details,
		display: false,
	};
}
function excerpt(items: ConversationDocumentEntry[]) {
	return conversationExcerpt({
		identity: { sessionId: "old", createdAt: 1 },
		journalVersion: 0,
		revision: items.length,
		entries: items.map((entry, i) => ({ ...entry, id: String(i), parentId: i ? String(i - 1) : null })),
		activeLeafId: String(items.length - 1),
	});
}

it("只保留最近六条文本，截短不留下半个字符，空附件编辑仍可用", () => {
	const text = excerpt([
		...Array.from({ length: 7 }, (_, i) => message(`item-${i}`)),
		marker("prompt_attachment_reference", { attachments: [] }),
		message(`${"a".repeat(1999)}😀trailing`),
	]);
	expect(text).not.toMatch(/item-0|item-1|trailing|\uD83D/);
	expect(text).toContain("item-2");
	expect(text?.match(/runtime.handoffUser/g)).toHaveLength(6);
	expect(text?.endsWith("runtime.handoffTruncated\n\n")).toBe(true);
});

it("倒读到第六条时仍核对更早的标记，跳过带图输入和失败回复", () => {
	const text = excerpt([
		message("first"),
		marker(BROWSER_CAPTURE_CONTEXT),
		message("private capture"),
		{
			...message(""),
			type: "message",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "private image" },
					{ type: "image", data: "hidden" },
				],
			},
		},
		{
			...message(""),
			type: "message",
			message: {
				role: "assistant",
				stopReason: "aborted",
				content: [{ type: "text", text: "private interrupted" }],
			},
		},
		...Array.from({ length: 5 }, (_, i) => message(`visible-${i}`)),
	]);
	expect(text).toContain("first");
	expect(text).not.toMatch(/private|hidden/);
	expect(text).toMatch(/visible-0[\s\S]*visible-4/);
});

it("不把拒绝输入、附件、截图、工具引用、摘要或隐藏指令当成可续接正文", () => {
	expect(
		excerpt([
			{
				type: "custom",
				id: "",
				parentId: null,
				timestamp,
				customType: "prompt_rejected",
				data: { text: "rejected", error: "failed" },
			},
			marker("skill_expansion"),
			message("expanded"),
			marker("prompt_attachment_reference", { attachments: [{ kind: "file", path: "private.pdf" }] }),
			message("attachment"),
			marker(BROWSER_CAPTURE_CONTEXT),
			message("capture"),
			marker("settings_assist_instruction"),
			message("settings"),
			marker("prompt_resource_reference", { promptRef: { kind: "skill", name: "private" } }),
			message("skill"),
			message('/skill:name\n@"C:/private document"\n@skill:name\n@mcp:sample\n@/old.png'),
			{
				type: "compaction",
				id: "",
				parentId: null,
				timestamp,
				summary: "summary",
				firstKeptEntryId: "1",
				tokensBefore: 10,
			},
		]),
	).toBeUndefined();
});

it.each([
	[CODING_AGENT_BACKGROUND_TASKS_READ, [{ status: "running" }]],
	[CODING_AGENT_BACKGROUND_TASKS_READ, [{ status: "unconfirmed" }]],
	[CODING_AGENT_SUBAGENTS_READ, [{ status: "queued" }]],
	[CODING_AGENT_SUBAGENTS_READ, [{ status: "completed", queuedCount: 1 }]],
	[CODING_AGENT_GOAL_STATE_READ, { status: "active" }],
	[CODING_AGENT_PLAN_MODE_STATE_READ, { plan: { status: "pending-review" } }],
] as const)("有未结束的扩展工作时拒绝续接：%j %j", (token, snapshot) => {
	const runtime = {
		getActiveTurnId: () => undefined,
		getState: () => ({ isStreaming: false }),
		readSessionCompactionState: () => ({ isCompacting: false }),
		getQueueState: () => ({ entries: [] }),
		getRunningSessionPaths: () => [],
		hasSessionExtension: (_: string, requested: unknown) => requested === token,
		invokeSessionExtensionSync: () => snapshot,
	} as unknown as RuntimeHost;
	expect(() => checkHandoffIdle(runtime, "old", "old.jsonl")).toThrow("handoffUnavailable");
});
