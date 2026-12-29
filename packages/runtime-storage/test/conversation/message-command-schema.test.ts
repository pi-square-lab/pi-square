import {
	applyConversationDocumentCommand,
	createEmptyConversationDocument,
} from "@pi-square/runtime-core/conversation";
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import {
	ConversationDocumentEntrySchema,
	isConversationDocumentCommand,
	isStoredSessionEvent,
} from "../../src/conversation/index.js";

describe("conversation message command schema", () => {
	it("追加带附件的消息后保留条目身份，允许独立输入 ID，拒绝空 ID", () => {
		const command: unknown = {
			type: "message.append",
			record: {
				kind: "user",
				id: "entry-1",
				turnId: "turn-1",
				timestamp: 1,
				author: { kind: "user", id: "self" },
				message: { role: "user", content: "image", timestamp: 1 },
				attachments: [{ kind: "image", path: "C:/photo.png" }],
			},
		};
		if (!isConversationDocumentCommand(command)) throw new Error("Invalid message command");
		const initial = createEmptyConversationDocument({ sessionId: "s", createdAt: 1 });
		const { document } = applyConversationDocumentCommand(initial, command);
		const entry = document.entries[0];
		expect(document.activeLeafId).toBe("entry-1");
		expect(entry).toMatchObject({ id: "entry-1", attachments: [{ kind: "image", path: "C:/photo.png" }] });
		expect(Value.Check(ConversationDocumentEntrySchema, entry)).toBe(true);
		expect(Value.Check(ConversationDocumentEntrySchema, { ...entry, messageId: "input-1" })).toBe(true);
		expect(Value.Check(ConversationDocumentEntrySchema, { ...entry, messageId: "" })).toBe(false);
	});

	it("仅接受带摘要和保留点的压缩事件，不接受旧计数记录或文件信封", () => {
		const event = {
			type: "context.compacted",
			sessionId: "s",
			timestamp: 1,
			record: {
				summary: "摘要",
				summaryMessage: { role: "user", content: "摘要", timestamp: 1 },
				firstKeptEntryId: "entry-1",
				tokensBefore: 150,
				reason: "manual",
			},
		};
		expect(isStoredSessionEvent(event)).toBe(true);
		expect(
			isStoredSessionEvent({ ...event, record: { id: "old", sourceMessageCount: 10, resultMessageCount: 3 } }),
		).toBe(false);
		for (const schemaVersion of [1, 2]) {
			expect(isStoredSessionEvent({ recordType: "conversation.event", schemaVersion, sequence: 1, event })).toBe(
				false,
			);
		}
	});

	it("accepts strict user records and rejects role-author mismatches", () => {
		const command = {
			type: "message.append",
			record: {
				kind: "user",
				id: "message-1",
				turnId: "turn-1",
				timestamp: 1,
				author: { kind: "user", id: "local-user" },
				message: { role: "user", content: "hello", timestamp: 1 },
				attachments: [{ kind: "file", path: "C:/workspace/brief.md" }],
			},
		};

		expect(isConversationDocumentCommand(command)).toBe(true);
		expect(
			isConversationDocumentCommand({
				...command,
				record: { ...command.record, author: { kind: "agent", id: "agent" } },
			}),
		).toBe(false);
	});
});
