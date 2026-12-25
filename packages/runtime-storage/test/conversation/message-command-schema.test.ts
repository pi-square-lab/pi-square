import { describe, expect, it } from "vitest";
import {
	CONVERSATION_SCHEMA_VERSION,
	isConversationDocumentCommand,
	isConversationSeedRecord,
} from "../../src/conversation/record-schema.js";

describe("conversation message command schema", () => {
	it("用户行可带独立消息 ID，旧种子仍可读，空 ID 不合法", () => {
		const entry = {
			type: "message",
			kind: "user",
			id: "entry-1",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			turnId: "turn-1",
			author: { kind: "user", id: "self" },
			message: { role: "user", content: "image", timestamp: 1 },
			attachments: [{ kind: "image", path: "C:/photo.png" }],
		};
		const seed = {
			recordType: "conversation.seed",
			schemaVersion: CONVERSATION_SCHEMA_VERSION,
			activeLeafId: entry.id,
		};
		expect(isConversationSeedRecord({ ...seed, entries: [entry] })).toBe(true);
		expect(isConversationSeedRecord({ ...seed, entries: [{ ...entry, messageId: "input-1" }] })).toBe(true);
		expect(isConversationSeedRecord({ ...seed, entries: [{ ...entry, messageId: "" }] })).toBe(false);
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
