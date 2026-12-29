import { resolve, toNamespacedPath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Cursor, EntryId, EntryRecord, Session, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AI_ERROR_CODES, type AssistantMessage, isAIErrorDetails } from "@pi-square/ai/protocol";
import {
	applyConversationDocumentCommand,
	type ConversationDocument,
	type ConversationDocumentCommand,
	type ConversationMessageRecord,
	createEmptyConversationDocument,
	isConversationMessageRecord,
} from "@pi-square/runtime-core/conversation";
import { acquireFamily } from "../storage/lease.js";

export interface DurableLedgerOptions {
	readonly directory: string;
	readonly cwd: string;
	readonly sessionId: string;
	readonly agentId: string;
	readonly revision: string;
	readonly signal: AbortSignal;
}

const ownerKind = "pi-square.ledger.owner";
export const appendKind = "pi-square.ledger.append";

export type Append = Extract<ConversationDocumentCommand, { type: "message.append" | "custom.append" }>;

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

function timestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).every((key) => keys.includes(key))
	);
}

export function captureLedger({ directory, cwd, sessionId, agentId, revision, signal }: DurableLedgerOptions) {
	if (
		![directory, cwd, sessionId, agentId, revision].every(text) ||
		resolve(directory) !== directory ||
		!(signal instanceof AbortSignal)
	)
		throw new Error("Invalid Durable ledger binding");
	return { directory, cwd, sessionId, agentId, revision, signal };
}

// 署名历史只存命令的 data；调用描述不写入 Pi model，也不能证明派发或成功。
function publicContent(content: AssistantMessage["content"]) {
	if (!Array.isArray(content)) return false;
	let visible = false;
	for (const part of content) {
		if (part?.type === "text") {
			if (
				!fields(part, ["type", "text", "textSignature"]) ||
				typeof part.text !== "string" ||
				(part.textSignature !== undefined && typeof part.textSignature !== "string")
			)
				return false;
			if (part.text.trim()) visible = true;
		} else if (part?.type === "toolCall") {
			if (
				!fields(part, ["type", "id", "name", "arguments"]) ||
				!text(part.id) ||
				!text(part.name) ||
				!part.arguments ||
				typeof part.arguments !== "object" ||
				Array.isArray(part.arguments) ||
				!isJsonValue(part.arguments)
			)
				return false;
			visible = true;
		} else return false;
	}
	return visible;
}

function publicOutcome({ stopReason, errorMessage, failure }: AssistantMessage) {
	if (stopReason === "stop" || stopReason === "length" || stopReason === "toolUse")
		return errorMessage === undefined && failure === undefined;
	if (stopReason !== "aborted" && stopReason !== "error") return false;
	if (errorMessage !== undefined && typeof errorMessage !== "string") return false;
	if (failure === undefined) return true;
	// 只接受面向参与者的诊断，不扩散端点、请求头、响应正文或原始异常。
	return (
		isAIErrorDetails(failure) &&
		Object.values(AI_ERROR_CODES).includes(failure.code) &&
		fields(failure, [
			"code",
			"message",
			"retryable",
			"statusCode",
			"provider",
			"modelId",
			"requestId",
			"providerCode",
			"phase",
			"retryAfterMs",
			"faultLocation",
			"api",
			"transport",
			"durationMs",
			"firstEventMs",
		]) &&
		[failure.provider, failure.modelId, failure.requestId, failure.providerCode].every(
			(v) => v === undefined || typeof v === "string",
		) &&
		(failure.phase === undefined || ["resolve", "request", "response", "stream", "decode"].includes(failure.phase)) &&
		(failure.retryAfterMs === undefined || failure.retryAfterMs >= 0)
	);
}

function publicMessage(value: unknown): value is ConversationMessageRecord {
	if (
		!isConversationMessageRecord(value) ||
		!fields(value, ["kind", "id", "turnId", "timestamp", "author", "message", "attachments"]) ||
		!text(value.id) ||
		!text(value.turnId) ||
		!text(value.author.id) ||
		!timestamp(value.timestamp) ||
		!timestamp(value.message.timestamp)
	)
		return false;
	if (value.kind === "user") {
		return (
			fields(value.author, ["kind", "id"]) &&
			fields(value.message, ["role", "content", "timestamp"]) &&
			typeof value.message.content === "string" &&
			(!!value.message.content.trim() || !!value.attachments?.length) &&
			(!value.attachments ||
				value.attachments.every(
					(a) => fields(a, ["kind", "path"]) && text(a.path) && ["file", "directory", "image"].includes(a.kind),
				))
		);
	}
	const { message, author } = value;
	const { usage, content } = message;
	return (
		fields(author, ["kind", "id", "agentId"]) &&
		(author.agentId === undefined || text(author.agentId)) &&
		fields(message, [
			"role",
			"content",
			"timestamp",
			"provider",
			"model",
			"api",
			"stopReason",
			"usage",
			"errorMessage",
			"failure",
		]) &&
		[message.provider, message.model, message.api].every(text) &&
		publicOutcome(message) &&
		publicContent(content) &&
		fields(usage, [
			"input",
			"output",
			"cacheRead",
			"cacheWrite",
			"totalTokens",
			"cacheUsageReporting",
			"promptCache",
			"cost",
		]) &&
		fields(usage.cost, ["input", "output", "cacheRead", "cacheWrite", "total"]) &&
		[
			usage.input,
			usage.output,
			usage.cacheRead,
			usage.cacheWrite,
			usage.totalTokens,
			usage.cost.input,
			usage.cost.output,
			usage.cost.cacheRead,
			usage.cost.cacheWrite,
			usage.cost.total,
		].every(Number.isFinite)
	);
}

// 即使来自已有 Pi 库也只接受两个命令；不能把存储的任意命令交给 Core 分派。
export function command(value: unknown): Append {
	if (fields(value, ["type", "record"]) && value.type === "message.append" && publicMessage(value.record))
		return { type: value.type, record: value.record };
	if (
		fields(value, ["type", "entryId", "timestamp", "customType", "data"]) &&
		value.type === "custom.append" &&
		text(value.entryId) &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.entryId) &&
		text(value.customType) &&
		text(value.timestamp) &&
		Number.isFinite(Date.parse(value.timestamp)) &&
		new Date(value.timestamp).toISOString() === value.timestamp
	)
		return {
			type: value.type,
			entryId: value.entryId,
			timestamp: value.timestamp,
			customType: value.customType,
			data: value.data,
		};
	throw new Error("Invalid Durable ledger append");
}

function freeze(value: unknown) {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
	for (const child of Object.values(value)) freeze(child);
	Object.freeze(value);
}

export function apply(document: ConversationDocument, append: Append) {
	const result = applyConversationDocumentCommand(document, append);
	if (result.changed) {
		freeze(result.document.entries.at(-1));
		Object.freeze(result.document.entries);
		Object.freeze(result.document);
	}
	return result;
}

function owner(
	{ directory, sessionId, cwd, agentId, revision }: DurableLedgerOptions,
	createdAt: number,
	conversationId: ConversationId,
) {
	return { version: 1, directory, sessionId, cwd, agentId, revision, createdAt, conversationId };
}

function initial(options: DurableLedgerOptions, createdAt: number) {
	const { sessionId, cwd, agentId } = options;
	const document = createEmptyConversationDocument({ sessionId, cwd, agentId, createdAt });
	freeze(document);
	return document;
}

export function initialize(session: Session, options: DurableLedgerOptions) {
	return session.commit(async (tx) => {
		const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
		const createdAt = Date.now();
		const entry = await tx.appendEntry(id, { kind: ownerKind, data: owner(options, createdAt, id) });
		options.signal.throwIfAborted();
		return { conversationId: id, document: initial(options, createdAt), tail: entry.id };
	}, ctx);
}

function payload(entry: EntryRecord, conversationId: ConversationId, kind: string) {
	if (
		!fields(entry, ["id", "kind", "conversationId", "data"]) ||
		entry.conversationId !== conversationId ||
		entry.kind !== kind ||
		!Number.isSafeInteger(entry.id)
	)
		throw new Error("Unexpected Durable ledger entry");
	return entry.data;
}

async function restore(storage: Storage, options: DurableLedgerOptions) {
	const roots = await storage.scanConversations({}, 2, undefined, ctx);
	const root = roots.items[0];
	if (
		!root ||
		roots.items.length !== 1 ||
		roots.next ||
		!fields(root, ["id"]) ||
		!Number.isSafeInteger(root.id) ||
		(await storage.scanSubmissions({}, 1, undefined, ctx)).items.length ||
		(await storage.scanTasks({}, 1, undefined, ctx)).items.length ||
		(await storage.scanDocuments({ scope: { kind: "session" }, at: "current" }, 1, undefined, ctx)).items.length ||
		(
			await storage.scanDocuments(
				{ scope: { kind: "conversation", conversationId: root.id }, at: "current" },
				1,
				undefined,
				ctx,
			)
		).items.length
	)
		throw new Error("Unexpected Durable ledger storage");
	let cursor: Cursor | undefined;
	let tail: EntryId | undefined;
	let document: ConversationDocument | undefined;
	do {
		options.signal.throwIfAborted();
		const page = await storage.scanEntries({ conversationId: root.id, order: "ascending" }, 256, cursor, ctx);
		for (const entry of page.items) {
			if (tail !== undefined && entry.id <= tail) throw new Error("Invalid Durable ledger sequence");
			tail = entry.id;
			if (!document) {
				const data = payload(entry, root.id, ownerKind);
				if (
					!data ||
					typeof data !== "object" ||
					Array.isArray(data) ||
					!timestamp(data.createdAt) ||
					!isDeepStrictEqual(data, owner(options, data.createdAt, root.id))
				)
					throw new Error("Durable ledger owner mismatch");
				document = initial(options, data.createdAt);
				continue;
			}
			const data = payload(entry, root.id, appendKind);
			if (
				!fields(data, ["version", "revision", "parentId", "command"]) ||
				data.version !== 1 ||
				data.revision !== document.revision + 1 ||
				data.parentId !== document.activeLeafId
			)
				throw new Error("Invalid Durable ledger revision");
			const result = apply(document, command(data.command));
			if (!result.changed) throw new Error("Duplicate Durable ledger entry");
			document = result.document;
		}
		cursor = page.next;
	} while (cursor);
	if (!document || tail === undefined) throw new Error("Missing Durable ledger owner");
	return { conversationId: root.id, document, tail };
}

export async function openLedger(options: DurableLedgerOptions, sessionPath?: string, preview?: true) {
	const { directory, sessionId, signal } = options;
	signal.throwIfAborted();
	let restored: Awaited<ReturnType<typeof restore>> | undefined;
	const lease = await acquireFamily(
		directory,
		sessionId,
		sessionPath,
		async (copy) => {
			const storage = await openNodeSqliteStorage(toNamespacedPath(copy));
			try {
				restored = await restore(storage, options);
			} finally {
				await storage.close(ctx);
			}
		},
		{ signal, preview },
	);
	return { lease, restored };
}

export async function readDurableLedgerDocument(
	options: DurableLedgerOptions,
	sessionPath: string,
): Promise<ConversationDocument> {
	if (!sessionPath) throw new Error("Missing Durable ledger path");
	const binding = captureLedger(options);
	const { lease, restored } = await openLedger(binding, sessionPath, true);
	try {
		lease.assertLedgerHeld();
		if (!restored) throw new Error("Missing Durable ledger");
	} finally {
		await lease.release();
	}
	binding.signal.throwIfAborted();
	return restored.document;
}
