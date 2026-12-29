import type { UserMessage } from "@pi-square/ai";
import { describe, expect, it } from "vitest";
import { createSeededConversationDocument } from "../../src/conversation/index.js";
import type { StoredConversation } from "../../src/kernel/index.js";
import { RuntimeSessionProjection } from "../../src/runtime-host/index.js";

describe("Runtime session continuation projection", () => {
	it("rebinds a projection before applying the persisted turn continuation", () => {
		const sourceConversation: StoredConversation = {
			sessionId: "source-session",
			createdAt: 1,
			version: 0,
			messages: [],
			events: [],
		};
		const sourceDocument = createSeededConversationDocument({ sessionId: "source-session", createdAt: 1 }, [], null);
		const projection = new RuntimeSessionProjection(sourceConversation, sourceDocument);
		const seedDocument = createSeededConversationDocument(
			{
				sessionId: "target-session",
				createdAt: 2,
				parentSessionPath: "sessions/source.conversation.jsonl",
				parentEntryId: "event-4",
			},
			[
				{
					type: "compaction",
					id: "seed-1",
					parentId: null,
					timestamp: new Date(2).toISOString(),
					summary: "summary",
					summaryMessage: userMessage("summary"),
					firstKeptEntryId: "seed-2",
					tokensBefore: 100,
					reason: "threshold",
				},
				{
					type: "message",
					id: "seed-2",
					parentId: "seed-1",
					timestamp: new Date(2).toISOString(),
					message: userMessage("kept"),
				},
			],
			"seed-2",
		);
		const seedConversation: StoredConversation = {
			sessionId: "target-session",
			createdAt: 2,
			version: 0,
			messages: [userMessage("summary"), userMessage("kept")],
			events: [],
		};
		projection.replaceConversation(seedConversation, seedDocument);
		projection.apply({
			type: "turn.continued",
			sessionId: "target-session",
			sourceSessionId: "source-session",
			turnId: "turn-1",
			snapshotId: "snapshot-1",
			reason: "memory-rollover",
			timestamp: 2,
		});

		expect(projection.readDocument()).toMatchObject({
			identity: { sessionId: "target-session" },
			journalVersion: 1,
			revision: 2,
		});
		expect(projection.readMessages().map((message) => message.content)).toEqual(["kept"]);
	});
});

function userMessage(content: string): UserMessage {
	return { role: "user", content, timestamp: 2 };
}
