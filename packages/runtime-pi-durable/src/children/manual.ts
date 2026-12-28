import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { CommitChange, ConversationId, EntryRecord, TaskId, Tx } from "@earendil-works/pi-durable";
import { arr, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { StreamFunction } from "@tengen/ai";
import type { RuntimeSessionObservationEvent } from "@tengen/runtime-core";
import { selectConversationDocumentMessages } from "@tengen/runtime-core/conversation";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { DurableSession } from "../session.js";
import { type DurableChildPolicy, isRound, key, master, proof, type Request, type Round } from "./contracts.js";
import { stopChildren } from "./index.js";
import { view } from "./projection.js";

const id = str({ pattern: "^pi:child:[1-9][0-9]*$" });
const parameters = obj({
	action: oneOf(["dispatch", "list", "result", "stop"]),
	description: opt(str()),
	tasks: opt(
		arr(
			obj({
				type: oneOf(["reviewer"]),
				summary: str({ maxLength: 120, pattern: "\\S" }),
				prompt: str({ maxLength: 4096, pattern: "\\S" }),
			}),
			{ minItems: 1, maxItems: 1 },
		),
	),
	id: opt(id),
	ids: opt(arr(id, { minItems: 1, maxItems: 1 })),
});
const allowed = compile(parameters);
export const manualChildTool: RuntimeToolDefinition = {
	name: master,
	label: master,
	inputSchema: parameters,
	description:
		"Dispatch one independent reviewer with tasks: [{type: 'reviewer', summary, prompt}]. Each dispatch needs user approval. One request, same model, no tools or inherited history. No automatic follow-up. Use list for status, result with id only when explicitly requested, or stop with ids.",
	async execute() {
		throw new Error("Only the owning Pi task may dispatch a child");
	},
};
export type ManualChildRequest = {
	taskId: string;
	turnId: string;
	modelKey: string;
	summary: string;
	prompt: string;
	maxTokens: number;
};
export type ManualChildRow = {
	id: string;
	summary: string;
	model: string;
	status: "running" | "completed" | "interrupted" | "failed";
	startedAt: number;
	endedAt?: number;
	toolCallId: string;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; costTotal: number };
};
export interface ManualChildren {
	approve(request: ManualChildRequest, signal: AbortSignal): Promise<StreamFunction | undefined>;
	changed(
		rows: readonly ManualChildRow[],
		stop: (ids: readonly string[]) => Promise<void>,
		readResult: (id: string) => Promise<string | undefined>,
		settled: boolean,
	): RuntimeSessionObservationEvent;
	revoked: AbortSignal;
	instructions: string;
}

// 许可仅存在于本次挂接，键为父 ToolTask 而非模型自选的 callId。重开没有可重用的流。
export class ManualChildBinding {
	private readonly grants = new Map<TaskId, StreamFunction>();
	private readonly records = new Map<TaskId, Round>();
	private visible = new Set<string>();
	private last = "";
	private readonly owned = new Map<TaskId, ConversationId>();
	private readonly usage = new Map<ConversationId, NonNullable<ManualChildRow["usage"]>>();
	private account(entry: EntryRecord) {
		const reply = entry.model?.[0];
		if (reply?.role !== "assistant" || entry.conversationId === this.owner) return;
		const { input, output, cacheRead, cacheWrite, cost } = reply.usage;
		this.usage.set(entry.conversationId, { input, output, cacheRead, cacheWrite, costTotal: cost.total });
	}
	async restoreUsage(tx: Tx, records: readonly Round[]) {
		// 受限审阅只有一次请求；只读取原生末帧，不恢复任何执行权。
		for (const record of records) {
			const { items } = await tx.scanEntries({ conversationId: record.child, order: "descending" }, 1);
			if (items[0]) this.account(items[0]);
		}
	}
	private session!: DurableSession;
	constructor(private readonly options: ManualChildren) {}
	attach(session: DurableSession) {
		this.session = session;
	}
	get owner() {
		return this.session.root.id;
	}
	// 切换历史叶子会隐藏派发记录，但不会终止审阅。
	settled() {
		for (const record of this.records.values()) if (record.state.status !== "terminal") return false;
		return true;
	}
	advance(changes: readonly CommitChange[]) {
		for (const change of changes)
			if (change.type === "conversation" && change.value.owner?.conversationId === this.owner)
				this.owned.set(change.value.owner.taskId, change.value.id);
		const records: Round[] = [];
		let changed = false;
		for (const change of changes) {
			if (
				change.type === "entry" &&
				change.value.conversationId === this.owner &&
				(change.value.kind === "tengen.history" || change.value.model?.[0]?.role === "toolResult")
			)
				changed = true;
			if (change.type === "entry") this.account(change.value);
			if (change.type !== "task" || !isRound(change.value, this.owner)) continue;
			const child = this.owned.get(change.value.id);
			if (!child) throw new Error("Missing manual child ownership");
			records.push({ ...change.value, child });
		}
		if (records.length || (changed && this.records.size)) this.update(records);
	}
	accepts(request: Request) {
		return allowed.check(request);
	}
	async approve(parent: TaskId, request: Request, signal: AbortSignal) {
		const session = this.session;
		const turnId = session.readActiveTurnId();
		const product = session.bridge.product;
		const task = request.tasks?.[0];
		const binding = product?.lease.modelBinding;
		if (
			!turnId ||
			!task ||
			!product ||
			!binding ||
			!binding.model.maxTokens ||
			binding.model.reasoning ||
			binding.reasoning ||
			this.grants.has(parent)
		)
			return false;
		const modelKey = `${binding.model.provider}/${binding.model.id}`;
		const lifetime = AbortSignal.any([
			signal,
			this.options.revoked,
			...(product.lease.revoked ? [product.lease.revoked] : []),
		]);
		lifetime.throwIfAborted();
		const stream = await this.options.approve(
			{
				taskId: String(parent),
				turnId,
				modelKey,
				summary: task.summary,
				prompt: task.prompt,
				maxTokens: Math.min(2048, binding.model.maxTokens),
			},
			lifetime,
		);
		if (!stream || lifetime.aborted || session.readActiveTurnId() !== turnId || session.bridge.product !== product)
			return false;
		this.grants.set(parent, stream);
		return true;
	}
	take(parent: TaskId) {
		const grant = this.grants.get(parent);
		this.grants.delete(parent);
		return grant;
	}
	canRead(record: Round) {
		return record.conversationId === this.owner && this.visible.has(proof(record.input, record.child, record.id));
	}
	private async readResult(id: string) {
		const session = this.session;
		session.assertOpen();
		this.options.revoked.throwIfAborted();
		const record = [...this.records.values()].find((r) => key(r.child) === id);
		if (
			!record ||
			!this.canRead(record) ||
			record.state.status !== "terminal" ||
			record.state.outcome.status !== "completed"
		)
			return;
		// 正文不进入状态投影。只查已核实任务的原提交，不能按外部传入的 ID 直读任意子会话。
		const result = await session.root.commit(async (tx) => (await view(tx, [record])).current, ctx);
		session.assertOpen();
		this.options.revoked.throwIfAborted();
		return this.canRead(record) ? result : undefined;
	}
	update(records: readonly Round[]) {
		for (const record of records) {
			this.owned.set(record.id, record.child);
			this.records.set(record.id, record);
			if (record.state.status === "terminal") this.grants.delete(record.input.parent);
		}
		const calls = new Map<string, { id: string; timestamp: number }>();
		for (const message of selectConversationDocumentMessages(this.session.projection.document)) {
			if (message.role !== "toolResult" || message.toolName !== master || message.isError) continue;
			const details = message.details;
			if (!details || typeof details !== "object" || !("children" in details) || !Array.isArray(details.children))
				continue;
			for (const value of details.children)
				if (typeof value === "string") calls.set(value, { id: message.toolCallId, timestamp: message.timestamp });
		}
		this.visible = new Set(calls.keys());
		const rows: ManualChildRow[] = [];
		for (const r of this.records.values()) {
			const call = calls.get(proof(r.input, r.child, r.id));
			if (!call || !r.input.model) continue;
			const state = r.state;
			rows.push({
				id: key(r.child),
				toolCallId: call.id,
				usage: this.usage.get(r.child),
				summary: r.input.summary,
				model: r.input.model,
				startedAt: r.startedAt ?? call.timestamp,
				...(r.endedAt !== undefined && { endedAt: r.endedAt }),
				status:
					state.status !== "terminal"
						? "running"
						: state.outcome.status === "completed"
							? "completed"
							: state.outcome.status === "aborted"
								? "interrupted"
								: "failed",
			});
		}
		const settled = this.settled();
		const fingerprint = JSON.stringify([settled, rows]);
		if (fingerprint === this.last) return;
		this.last = fingerprint;
		const event = this.options.changed(
			rows,
			async (ids) => {
				const session = this.session;
				session.assertOpen();
				await stopChildren(session.harness, ids, this);
			},
			(id) => this.readResult(id),
			settled,
		);
		if (event.type === "session.extension") this.session.events.emit({ channel: "runtime", ...event });
	}
}

export function manualPolicy(options: ManualChildren): DurableChildPolicy {
	return {
		revision: "manual-review-v1",
		maxConcurrent: 1,
		maxQueued: 0,
		parentTools: [],
		roles: [{ type: "reviewer", instructions: options.instructions, tools: [] }],
		revoked: options.revoked,
		manual: new ManualChildBinding(options),
		authorize: (grant) => !grant.scope && !grant.tools.length && !grant.todos && grant.thinking_level === "off",
	};
}
