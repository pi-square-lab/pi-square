import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import {
	type CommitPublication,
	CompactionEntry,
	type Conversation,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	ROOT_CONVERSATION_ID,
	type Storage,
	type SubmissionRecord,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { Message } from "@pi-square/ai";
import type { RuntimeTurnPrompt, RuntimeTurnPromptOutcome } from "@pi-square/runtime-core";
import {
	type ConversationDocument,
	type ConversationDocumentEntry,
	type ConversationDocumentIdentity,
	createEmptyConversationDocument,
} from "@pi-square/runtime-core/conversation";
import { controls, internalKind, internalPrefix, owner } from "./admission.js";
import { assistantMessage } from "./assistant-message.js";
import { master } from "./children/contracts.js";
import type { SessionEvents } from "./events.js";
import { historyKind, planHistory } from "./history-tree.js";
import { contextKind, contextModel, readContext, restoreInput } from "./input.js";
import { metadataKind, readMetadata } from "./metadata.js";
import type { DurableHostBinding } from "./ports.js";

export async function submissions(storage: Storage, selected = ROOT_CONVERSATION_ID, at?: number) {
	const records: SubmissionRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanSubmissions({ order: "ascending" }, 128, cursor, ctx);
		records.push(
			...page.items.filter(
				(s) =>
					s.conversationId === selected ||
					(at !== undefined &&
						s.conversationId === ROOT_CONVERSATION_ID &&
						s.type === "input" &&
						s.entry !== undefined &&
						s.entry <= at),
			),
		);
		cursor = page.next;
	} while (cursor);
	return records;
}

function message(value: PiMessage): Message {
	if (value.role === "assistant") return assistantMessage(value);
	if (value.role === "system") throw new Error("Invalid Durable message role");
	return value;
}

export function turn(id: number) {
	return `pi:turn:${id}`;
}

export type ProjectionPage = (page: ConversationDocument) => void;

export class Projection {
	document: ConversationDocument;
	active?: number;
	private lastTurn?: string;
	readonly inputs: (RuntimeTurnPrompt | undefined)[] = [];
	private restoring = true;
	internalRun = false;
	readonly inheritedKeys = new Set<string>();
	private readonly users = new Map<number, { messageId: string; run: number; internal: boolean }>();
	private readonly leaders = new Map<number, number>();
	private readonly failures = new Map<string, string>();
	private expected: string[] = [];
	private readonly results = new Map<string, EntryRecord>();
	private entries: ConversationDocumentEntry[] = [];
	private readonly originals = new Map<EntryId, EntryRecord["model"]>();
	planHistory(data: EntryRecord["data"]) {
		return planHistory(this.document, data, (id) => {
			const number = this.entryNumber(id);
			if (number === undefined) throw new Error("Missing history source");
			return { id: number, model: this.originals.get(number) };
		});
	}
	// 仅保留投影 ID 到 Pi 物理序号的映射，标签可以跨离线分页引用早先的条目。
	private readonly numbers = new Map<string, EntryId>();

	entryNumber(id: string) {
		return this.numbers.get(id);
	}

	constructor(
		identity: ConversationDocumentIdentity,
		private readonly window: () => number,
		private readonly selected = ROOT_CONVERSATION_ID,
		private readonly historyTree = false,
		private readonly internalInput = false,
		private readonly contextDelivery = false,
	) {
		this.document = createEmptyConversationDocument(identity);
	}

	async restore(
		root: Conversation,
		records: SubmissionRecord[],
		joined: Record<string, number>,
		onPage?: ProjectionPage,
		forkPoint?: { marker: EntryId; entryId: string },
	) {
		let parentEntry: EntryId | undefined;
		for (const record of records) {
			this.link(record, joined[String(record.id)] ?? record.id);
			if (!forkPoint && record.conversationId !== this.selected && record.requestId) {
				this.inheritedKeys.add(record.requestId);
				// 线性父边止于原回合，按实际放置顺序取最后一条用户输入，不按入队时间或子支后续猜测。
				if (
					record.requestId.startsWith("user:") &&
					record.entry !== undefined &&
					(!parentEntry || record.entry > parentEntry)
				)
					parentEntry = record.entry;
			}
		}
		if (parentEntry)
			this.document = {
				...this.document,
				identity: { ...this.document.identity, parentEntryId: `pi:entry:${parentEntry}` },
			};
		let cursor: Cursor | undefined;
		do {
			const page = await root.entries({ order: "ascending" }, 64, cursor, ctx);
			for (const entry of page.items) {
				if (forkPoint && entry.conversationId === this.selected) {
					if (entry.id !== forkPoint.marker || entry.kind !== historyKind)
						throw new Error("Missing Durable fork point");
					this.apply(entry, undefined, forkPoint.entryId);
					// 固定在子支首条提交，后续删行或重开不能解除同一消息键的占用。
					for (const record of records) {
						if (
							record.conversationId !== this.selected &&
							record.requestId &&
							record.entry !== undefined &&
							this.numbers.has(`pi:entry:${record.entry}`)
						)
							this.inheritedKeys.add(record.requestId);
					}
					forkPoint = undefined;
				} else {
					if (!forkPoint && entry.conversationId !== this.selected && entry.kind === historyKind)
						throw new Error("Unverified Durable fork history");
					this.apply(entry);
				}
			}
			// 树操作可能回指旧页；在最终叶子核实前不得把旧支线当作当前历史发布。
			if (onPage && !this.historyTree && this.entries.length)
				onPage({ ...this.document, entries: this.entries.splice(0) });
			cursor = page.next;
		} while (cursor);
		if (forkPoint) throw new Error("Missing Durable fork point");
		this.restoring = false;
		this.document = { ...this.document, entries: [...this.entries] };
		if (this.historyTree) onPage?.(this.document);
	}

	private link(record: SubmissionRecord, leader: number) {
		if (record.type === "input" && record.entry !== undefined) {
			const key = record.requestId;
			if (key?.startsWith("user:"))
				this.users.set(record.entry, { messageId: key.slice(5), run: leader, internal: false });
			else if (this.internalInput && key?.startsWith(internalPrefix) && record.id === leader)
				this.users.set(record.entry, { messageId: key, run: leader, internal: true });
			else throw new Error("Unknown Durable input owner");
			this.leaders.set(record.id, leader);
		}
	}

	originalInput(entry: EntryRecord) {
		const owner = this.users.get(entry.id);
		const message = entry.model?.[0];
		if (
			entry.conversationId !== this.selected ||
			!owner ||
			entry.kind !== "pi-square.user" ||
			message?.role !== "user"
		)
			throw new Error("Unverified Durable continuation input");
		return { request: restoreInput(message.content, owner.messageId, entry.data), message: structuredClone(message) };
	}

	advance({ changes }: CommitPublication, events: SessionEvents): SubmissionRecord | undefined {
		const submissions = changes.flatMap((c) =>
			c.type === "submission" && c.value.conversationId === this.selected && c.value.type !== "write"
				? [c.value]
				: [],
		);
		const placed = submissions.filter((s) => s.status === "placed").sort((a, b) => (a.entry ?? 0) - (b.entry ?? 0));
		if (this.active === undefined && placed.length) {
			this.inputs.length = 0;
			this.active = placed[0].id;
			events.emit({ type: "conversation.turn.started", turnId: turn(this.active) });
		}
		for (const record of placed) this.link(record, this.active ?? record.id);
		const entries = changes
			.flatMap((c) => (c.type === "entry" && c.value.conversationId === this.selected ? [c.value] : []))
			.sort((a, b) => a.id - b.id);
		for (const entry of entries) this.apply(entry, events);
		const terminal = submissions.find(
			(s) => s.id === this.active && (s.status === "done" || s.status === "unanswered"),
		);
		if (!terminal) return;
		const turnId = turn(terminal.id);
		const result = this.outcome(terminal);
		this.active = undefined;
		this.internalRun = false;
		if (result.error) events.emit({ type: "conversation.turn.failed", turnId, error: result.error });
		else if (result.status === "cancelled") events.emit({ type: "conversation.turn.cancelled", turnId });
		else {
			let last: ConversationDocumentEntry | undefined;
			for (let i = this.entries.length - 1; i >= 0; i--) {
				const entry = this.entries[i];
				if (entry.type === "custom" || entry.type === "label") continue;
				last = entry;
				break;
			}
			const stopReason =
				last?.type === "message" &&
				last.message &&
				typeof last.message === "object" &&
				"stopReason" in last.message &&
				last.message.stopReason === "length"
					? "length"
					: "stop";
			events.emit({ type: "conversation.turn.completed", turnId, stopReason });
		}
		return terminal;
	}

	outcome(record: SubmissionRecord): RuntimeTurnPromptOutcome {
		const turnId = turn(this.leaders.get(record.id) ?? record.id);
		if (record.status === "done") return { status: "completed", turnId };
		if (record.reason === "aborted") return { status: "cancelled", turnId };
		const code = this.failures.get(turnId) ?? record.reason ?? "DURABLE_FAILED";
		return {
			status: "failed",
			turnId,
			error: {
				code,
				message: code,
				origin: record.reason === "model_error" ? "provider" : "runtime",
				retryable: false,
			},
		};
	}

	private apply(entry: EntryRecord, events?: SessionEvents, forkEntryId?: string) {
		if (entry.kind === historyKind) {
			if (!this.historyTree || entry.byTaskId !== undefined) throw new Error("Unexpected Durable history operation");
			const { command, result, head, model, edits } = this.planHistory(entry.data);
			if (
				(command.type === "fork" ? command.entryId : undefined) !== forkEntryId ||
				!result.changed ||
				entry.head !== (head === "self" ? entry.id : head) ||
				!isDeepStrictEqual(entry.edits, edits) ||
				!isDeepStrictEqual(entry.model, model)
			)
				throw new Error("Inconsistent Durable history operation");
			this.document = result.document;
			this.entries = [...result.document.entries];
			if (command.type === "fork") {
				this.lastTurn = undefined;
				this.tokens = 0;
				this.expected = [];
				this.results.clear();
				for (const row of this.entries) {
					if (row.type !== "message") continue;
					this.lastTurn = row.turnId;
					const original = this.originals.get(this.numbers.get(row.id)!)?.[0];
					if (original?.role === "assistant") this.tokens = original.usage.totalTokens;
				}
			}
			if (command.type === "branch_summary.append") this.numbers.set(command.entryId, entry.id);
			if (command.type === "fork" || command.type === "message.delete" || command.type === "user_turn.replace") {
				const retained = new Set(this.entries.map((row) => row.id));
				for (const [id, number] of this.numbers)
					if (!retained.has(id)) {
						this.numbers.delete(id);
						this.originals.delete(number);
					}
			}
			return;
		}
		if (this.historyTree && entry.model) this.originals.set(entry.id, entry.model);
		if (entry.kind === contextKind) {
			const record = readContext(entry.data);
			if (
				!this.contextDelivery ||
				entry.head !== undefined ||
				entry.edits ||
				entry.byTaskId !== undefined ||
				!isDeepStrictEqual(entry.model, contextModel(record))
			)
				throw new Error("Unverified Durable context entry");
			if (this.active !== undefined) this.internalRun = true;
			this.append(entry.id, {
				...this.base(entry, record.timestamp),
				type: "custom_message",
				customType: record.type,
				content: record.content,
				details: record.metadata,
				display: record.display,
				modelVisible: record.modelVisible,
			});
			return;
		}
		if (entry.kind === metadataKind) {
			if (entry.model || entry.head !== undefined || entry.edits || entry.byTaskId !== undefined)
				throw new Error("Unexpected Durable metadata effects");
			this.append(entry.id, {
				id: `pi:entry:${entry.id}`,
				parentId: this.document.activeLeafId,
				...readMetadata(entry.data, this),
			});
			return;
		}
		if (entry.kind === "pi-square.continue" && typeof entry.data === "number") {
			this.lastTurn = turn(entry.data);
			return;
		}
		if (entry.kind === "pi-square.name" && typeof entry.data === "string") {
			this.document = { ...this.document, name: entry.data, revision: this.document.revision + 1 };
			return;
		}
		const raw = entry.model?.[0];
		const owner = this.users.get(entry.id);
		if (entry.kind === internalKind || owner?.internal) {
			const data = entry.data;
			if (
				!owner?.internal ||
				entry.kind !== internalKind ||
				entry.byTaskId !== undefined ||
				raw?.role !== "user" ||
				entry.model?.length !== 1 ||
				!data ||
				typeof data !== "object" ||
				Array.isArray(data) ||
				data.version !== 1 ||
				data.source !== "goal" ||
				typeof data.id !== "string" ||
				!data.id.trim() ||
				owner.messageId !== internalPrefix + data.id
			)
				throw new Error("Unverified Durable internal input");
		}
		if (!raw || raw.role === "system") return;
		if (CompactionEntry.is(entry)) {
			if (raw.role !== "user" || !entry.head) throw new Error("Invalid Durable summary");
			const text =
				typeof raw.content === "string"
					? raw.content
					: raw.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
			this.append(entry.id, {
				...this.base(entry, raw.timestamp),
				type: "compaction",
				summary: text,
				summaryMessage: raw,
				firstKeptEntryId: `pi:entry:${entry.head}`,
				tokensBefore: this.tokens,
			});
			return;
		}
		if (raw.role === "toolResult") {
			this.results.set(raw.toolCallId, entry);
			while (this.expected.length && this.results.has(this.expected[0])) {
				const id = this.expected.shift()!;
				const result = this.results.get(id)!;
				this.results.delete(id);
				const value = message(result.model![0]);
				// 受理票据属于原支，继承的历史不能用来恢复或控制父支任务。
				if (
					result.conversationId !== this.selected &&
					value.role === "toolResult" &&
					value.details &&
					typeof value.details === "object" &&
					(("operationId" in value.details && "taskId" in value.details) ||
						(value.toolName === master && "children" in value.details))
				) {
					const { details: _receipt, ...history } = value;
					this.appendMessage(result, history, events);
				} else this.appendMessage(result, value, events);
			}
			return;
		}
		if (raw.role === "assistant")
			this.expected = raw.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
		this.appendMessage(entry, message(raw), events);
	}

	tokens = 0;
	private appendMessage(entry: EntryRecord, value: Message, events?: SessionEvents) {
		const user = this.users.get(entry.id);
		if (user) this.lastTurn = turn(user.run);
		const turnId = this.lastTurn;
		if (!turnId || (value.role === "user" && !user && !(UserEntry.is(entry) && entry.byTaskId)))
			throw new Error("Unlinked Durable entry");
		const messageId = user?.messageId ?? `pi:message:${entry.id}`;
		const base = this.base(entry, value.timestamp);
		// 原始模型内容只留在 Pi；给树和压缩保留透明锚点，不能依赖文本前缀或用户 metadata。
		if (this.internalInput && value.role === "user" && (user?.internal || !user)) {
			if (!this.restoring) {
				this.inputs.push(undefined);
				this.internalRun = true;
			}
			this.append(entry.id, {
				...base,
				type: "message",
				turnId,
				message: {},
				origin: { kind: "continuation", source: user ? "goal" : "pi" },
			});
			return;
		}
		const input = user && value.role === "user" ? restoreInput(value.content, messageId, entry.data) : undefined;
		if (value.role === "user" && !this.restoring) this.inputs.push(input);
		if (input?.attachments && value.role === "user")
			this.append(entry.id, {
				...base,
				type: "message",
				kind: "user",
				messageId,
				author: { kind: "user", id: "user" },
				turnId,
				message: value,
				attachments: input.attachments,
			});
		else this.append(entry.id, { ...base, type: "message", messageId, turnId, message: value });
		events?.emit({ type: "conversation.message.appended", entryId: base.id, messageId, turnId, message: value });
		if (value.role === "assistant") {
			if (value.failure) this.failures.set(turnId, value.failure.code);
			const { input, output, cacheRead, cacheWrite } = value.usage;
			this.tokens = value.usage.totalTokens;
			events?.emit({
				type: "usage.update",
				input,
				output,
				cacheRead,
				cacheWrite,
				cacheUsageReporting: value.usage.cacheUsageReporting,
				costTotal: value.usage.cost.total,
				contextPercent: null,
				contextWindow: this.window(),
				model: { api: value.api, provider: value.provider, id: value.model },
			});
		}
	}
	private base(entry: EntryRecord, timestamp: number) {
		return {
			id: `pi:entry:${entry.id}`,
			parentId: this.document.activeLeafId,
			timestamp: new Date(timestamp).toISOString(),
		};
	}
	private append(number: EntryId, entry: ConversationDocumentEntry) {
		this.numbers.set(entry.id, number);
		this.entries.push(entry);
		this.document = {
			...this.document,
			entries: this.restoring ? this.entries : [...this.entries],
			activeLeafId: entry.id,
			revision: this.document.revision + 1,
			journalVersion: this.document.journalVersion + (entry.type === "custom" || entry.type === "label" ? 0 : 1),
		};
	}
}

export async function restoreProjection(
	harness: Harness,
	root: Conversation,
	records: SubmissionRecord[],
	sessionId: string,
	binding?: DurableHostBinding,
	window: () => number = () => 0,
	onPage?: ProjectionPage,
) {
	const identity = await harness.snapshot(owner, root.id, ctx);
	const state = await harness.snapshot(controls, root.id, ctx);
	if (
		!identity ||
		!state ||
		identity.sessionId !== sessionId ||
		(identity.contextDelivery !== undefined && identity.contextDelivery !== 1) ||
		(binding && !!binding.contextDelivery !== (identity.contextDelivery === 1)) ||
		(identity.internalInput !== undefined && identity.internalInput !== 1) ||
		(binding && !!binding.internalInput !== (identity.internalInput === 1)) ||
		(identity.historyTree !== undefined && identity.historyTree !== 1) ||
		(identity.forkPoint !== undefined &&
			(root.id === ROOT_CONVERSATION_ID ||
				!state.historyChanged ||
				identity.historyTree !== 1 ||
				!identity.forkPoint?.entryId ||
				!Number.isSafeInteger(identity.forkPoint.marker))) ||
		(binding && !!binding.historyTree !== (identity.historyTree === 1)) ||
		!identity.createdAt ||
		(binding &&
			(binding.agentId !== identity.agentId ||
				binding.cwd !== identity.cwd ||
				binding.revision !== identity.revision))
	) {
		throw new Error("Durable binding mismatch");
	}
	const { agentId, cwd, createdAt } = identity;
	const projection = new Projection(
		{ sessionId, agentId, cwd, createdAt },
		window,
		root.id,
		identity.historyTree === 1 && (!onPage || !!state.historyChanged),
		identity.internalInput === 1,
		identity.contextDelivery === 1,
	);
	await projection.restore(root, records, state.joined, onPage, identity.forkPoint);
	return projection;
}
