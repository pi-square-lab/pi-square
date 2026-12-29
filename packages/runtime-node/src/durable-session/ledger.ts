import { isDeepStrictEqual } from "node:util";
import type { ConversationDocument, RuntimeHostSessionAssembly } from "@pi-square/runtime-core";
import { applyConversationDocumentCommand, isConversationMessageRecord } from "@pi-square/runtime-core/conversation";
import { type Scope, type SessionCommand, supportsHistoryTree } from "./wire.js";

export type LedgerCommand = Extract<SessionCommand, { kind: "appendMessage" | "appendEntry" }>;

export function checkLedgerIdentity(scope: Scope, { identity, revision }: ConversationDocument) {
	if (
		identity.sessionId !== scope.family ||
		identity.cwd !== scope.cwd ||
		identity.agentId !== scope.agentId ||
		!Number.isSafeInteger(revision) ||
		revision < 0
	)
		throw new Error("Invalid ledger identity");
}

export function ledgerPorts(
	scope: Scope,
	session: RuntimeHostSessionAssembly,
): Required<Pick<RuntimeHostSessionAssembly, "conversationController" | "metadataController">> & {
	document: ConversationDocument;
} {
	const { lifecycle, conversationController, conversationView, metadataController, modelView, corePorts } = session;
	if (
		lifecycle.sessionId !== scope.family ||
		lifecycle.agentId !== scope.agentId ||
		session.workspaceView.readWorkingDirectory() !== scope.cwd ||
		!conversationController?.appendMessage ||
		!metadataController?.appendEntry ||
		!conversationView ||
		session.queueController ||
		session.contextController ||
		supportsHistoryTree(session) ||
		modelView.readCurrentModel() ||
		modelView.readAvailableModels().length ||
		corePorts.stateReader.readState().model ||
		corePorts.turnControl.readActiveTurnId?.()
	)
		throw new Error("Invalid ledger Worker");
	const document = conversationView.readDocument();
	checkLedgerIdentity(scope, document);
	return { document, conversationController, metadataController };
}

// 会话文档命令定义同键同文的幂等语义。元数据没有业务去重键，必须看见一条新记录。
export function verifyAppend(
	before: ConversationDocument,
	after: ConversationDocument,
	cmd: LedgerCommand,
	entryId: string,
) {
	let expected: ConversationDocument;
	if (cmd.kind === "appendMessage") {
		if (!isConversationMessageRecord(cmd.record) || cmd.record.id !== entryId)
			throw new Error("Invalid ledger receipt");
		expected = applyConversationDocumentCommand(before, { type: "message.append", record: cmd.record }).document;
	} else {
		const entry = after.entries.at(-1);
		if (!entry || entry.id !== entryId || entry.type !== "custom") throw new Error("Missing ledger entry");
		expected = applyConversationDocumentCommand(before, {
			type: "custom.append",
			entryId,
			timestamp: entry.timestamp,
			customType: cmd.customType,
			data: cmd.data,
		}).document;
		// S4 省略 undefined 字段，存储投影可保留显式 undefined。
		if (cmd.data === undefined && !Object.hasOwn(entry, "data")) {
			after = { ...after, entries: [...after.entries.slice(0, -1), { ...entry, data: undefined }] };
		}
	}
	if (!isDeepStrictEqual(expected, after)) throw new Error("Unverified ledger append");
}

export async function appendLedger(scope: Scope, session: RuntimeHostSessionAssembly, cmd: LedgerCommand) {
	const { document, conversationController, metadataController } = ledgerPorts(scope, session);
	if (session.executionController.isBusy() || document.revision !== cmd.revision) return { busy: true };
	let receipt: { readonly entryId: string } | undefined;
	if (cmd.kind === "appendMessage") {
		if (!isConversationMessageRecord(cmd.record)) throw new Error("Invalid ledger message");
		receipt = await conversationController.appendMessage(cmd.record);
	} else {
		await metadataController.appendEntry(cmd.customType, cmd.data);
	}
	const after = ledgerPorts(scope, session).document;
	const entryId = cmd.kind === "appendMessage" ? receipt?.entryId : after.activeLeafId;
	if (!entryId) throw new Error("Missing ledger receipt");
	verifyAppend(document, after, cmd, entryId);
	return { entryId };
}
