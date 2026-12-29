import type { AgentMessage } from "@pi-square/agent-core";
import type { Message } from "@pi-square/ai";
import type { RuntimeMessageEnvelope } from "@pi-square/runtime-core";
import type { ConversationDocument } from "@pi-square/runtime-core/conversation";
import { describe, expect, it } from "vitest";
import {
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	convertToLlm,
	PROMPT_RESOURCE_REFERENCE_TYPE,
} from "../../src/model-context/index.js";
import { type CodingAgentSessionEntry, projectCodingAgentSessionDocumentEntry } from "../../src/sessions/index.js";
import { CodingAgentConversationContextProjector } from "../../src/sessions/projection/conversation-context-projector.js";

describe("Coding Agent document projection", () => {
	it("preserves official extended AgentMessage identities and their exact model projection", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "request", timestamp: 1 },
			{
				role: "bashExecution",
				command: "pwd",
				output: "C:/workspace",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 2,
			},
			{
				role: "bashExecution",
				command: "secret",
				output: "hidden",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 3,
			},
			{
				role: "custom",
				customType: "extension-context",
				content: "extension context",
				display: true,
				details: { source: "fixture" },
				timestamp: 4,
			},
			{
				role: "custom",
				customType: PROMPT_RESOURCE_REFERENCE_TYPE,
				content: "model invisible",
				display: false,
				timestamp: 5,
			},
			{ role: "branchSummary", summary: "branch", fromId: "entry-1", timestamp: 6 },
			{ role: "compactionSummary", summary: "compact", tokensBefore: 100, timestamp: 7 },
		];
		const document = normalizedDocument(
			messages.map((message, index) => messageEntry(`entry-${index + 1}`, index, message)),
		);
		const envelopes = new CodingAgentConversationContextProjector().project(document);

		expect(envelopes.map(readIdentityRole)).toEqual(messages.map(({ role }) => role));
		expect(readModelMessages(envelopes)).toEqual(convertToLlm(messages));
		expect(document.entries.slice(1)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "custom_message",
					modelVisible: false,
					details: { agentMessage: expect.objectContaining({ role: "bashExecution", excludeFromContext: true }) },
				}),
			]),
		);
	});

	it("projects custom-message visibility and compaction summary semantics", () => {
		const document = normalizedDocument([
			messageEntry("user-1", 0, { role: "user", content: "request", timestamp: 1 }),
			{
				id: "context-1",
				parentId: "user-1",
				type: "custom_message",
				timestamp: new Date(10).toISOString(),
				customType: "extension-context",
				content: "visible context",
				display: false,
			},
			{
				id: "marker-1",
				parentId: "context-1",
				type: "custom_message",
				timestamp: new Date(10).toISOString(),
				customType: PROMPT_RESOURCE_REFERENCE_TYPE,
				content: "resource marker",
				display: false,
			},
			{
				id: "compaction-1",
				parentId: "marker-1",
				type: "compaction",
				timestamp: new Date(10).toISOString(),
				summary: "summary",
				firstKeptEntryId: "user-1",
				tokensBefore: 100,
			},
		]);

		expect(document.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "context-1", modelVisible: true }),
				expect.objectContaining({ id: "marker-1", modelVisible: false }),
				expect.objectContaining({
					id: "compaction-1",
					summaryMessage: expect.objectContaining({ role: "user" }),
				}),
			]),
		);

		const projected = new CodingAgentConversationContextProjector().project(document);
		expect(readModelMessages(projected).map(messageText)).toEqual([
			`${COMPACTION_SUMMARY_PREFIX}summary${COMPACTION_SUMMARY_SUFFIX}`,
			"request",
			"visible context",
		]);
	});
});
function messageEntry(id: string, index: number, message: AgentMessage): CodingAgentSessionEntry {
	return {
		id,
		type: "message",
		parentId: index === 0 ? null : `entry-${index}`,
		timestamp: new Date(index).toISOString(),
		message,
	};
}
function readIdentityRole(envelope: RuntimeMessageEnvelope): string {
	if (envelope.kind === "message") return envelope.message.role;
	if (envelope.kind === "context") return "custom";
	if (!envelope.identity || typeof envelope.identity !== "object" || !("role" in envelope.identity)) return "";
	return typeof envelope.identity.role === "string" ? envelope.identity.role : "";
}

function readModelMessages(envelopes: readonly RuntimeMessageEnvelope[]): Message[] {
	return envelopes.flatMap((envelope) => {
		if (envelope.kind === "message") return [envelope.message];
		if (envelope.kind === "opaque" && envelope.modelMessage) return [envelope.modelMessage];
		return [];
	});
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("");
}

function normalizedDocument(records: readonly CodingAgentSessionEntry[]): ConversationDocument {
	const entries = records.map(projectCodingAgentSessionDocumentEntry);
	const activeLeafId = entries[entries.length - 1]?.id ?? null;
	return {
		identity: { sessionId: "product-source", createdAt: 0, cwd: "C:/workspace" },
		journalVersion: 0,
		revision: entries.length,
		entries,
		activeLeafId,
	};
}
