import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { CommitChange, ConversationId, EntryRecord, TaskId, Tx } from "@earendil-works/pi-durable";
import { arr, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { StreamFunction } from "@pi-square/ai";
import type { RuntimeSessionObservationEvent } from "@pi-square/runtime-core";
import { selectConversationDocumentMessages } from "@pi-square/runtime-core/conversation";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import type { DurableSession } from "../session.js";
import {
	check,
	type DurableChildPolicy,
	isRound,
	key,
	type Link,
	master,
	proof,
	type Request,
	type Round,
} from "./contracts.js";
import { stopChildren } from "./index.js";
import { manualPrior, view } from "./projection.js";
import type { ChildRoutes } from "./routes.js";

const id = str({ pattern: "^pi:child:[1-9][0-9]*$" });
const team = ["reviewer", "analyst", "planner"] as const;
type ManualRole = (typeof team)[number];
const summary = str({ maxLength: 120, pattern: "\\S" });
const prompt = str({ maxLength: 4096, pattern: "\\S" });
function parameters(roles: readonly ManualRole[], append = false) {
	return obj({
		action: oneOf(append ? ["dispatch", "append", "list", "result", "stop"] : ["dispatch", "list", "result", "stop"]),
		...(append && { summary: opt(summary), prompt: opt(prompt) }),
		description: opt(str()),
		tasks: opt(
			arr(
				obj({
					type: oneOf(roles),
					summary,
					prompt,
				}),
				{ minItems: 1, maxItems: 1 },
			),
		),
		id: opt(id),
		ids: opt(arr(id, { minItems: 1, maxItems: 1 })),
	});
}
const reviewParameters = parameters(["reviewer"]);
const teamParameters = parameters(team, true);
const allowReview = compile(reviewParameters);
const allowTeam = compile(teamParameters);
export const manualChildTool: RuntimeToolDefinition = {
	name: master,
	label: master,
	inputSchema: reviewParameters,
	description:
		"Dispatch one independent reviewer with tasks: [{type: 'reviewer', summary, prompt}]. Each dispatch needs user approval. One request, same model, no tools or inherited history. No automatic follow-up. Use list for status, result with id only when explicitly requested, or stop with ids.",
	async execute() {
		throw new Error("Only the owning Pi task may dispatch a child");
	},
};
export const manualTeamTool: RuntimeToolDefinition = {
	...manualChildTool,
	inputSchema: teamParameters,
	description:
		"Dispatch one independent child with tasks: [{type, summary, prompt}]. Use reviewer for critique, analyst for evidence and trade-offs, planner for actionable steps. Append with action: 'append', id, prompt and optional summary only to a successful child on this branch (up to four prior rounds). Each dispatch or append requires separate user approval. One request, same model, no tools or parent history. No automatic follow-up. Use list for status, result with id only when explicitly requested, or stop with ids.",
};
export type ManualChildRequest = {
	role: ManualRole;
	taskId: string;
	turnId: string;
	modelKey: string;
	summary: string;
	prompt: string;
	prior?: { prompt: string; answer: string }[];
	maxTokens: number;
};
export type ManualChildRow = {
	role: ManualRole;
	id: string;
	summary: string;
	model: string;
	status: "running" | "completed" | "interrupted" | "failed";
	resultCount: number;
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
	/** 旧审阅绑定仅有一条固定指令，不能据同名工具推断额外角色。 */
	instructions: string | Readonly<Record<ManualRole, string>>;
}

// 许可仅存在于本次挂接，键为父 ToolTask 而非模型自选的 callId。重开没有可重用的流。
export class ManualChildBinding {
	private readonly grants = new Map<TaskId, { stream: StreamFunction; request: ManualChildRequest }>();
	private readonly records = new Map<TaskId, Round>();
	private readonly visible = new Set<string>();
	private last = "";
	private readonly owned = new Map<TaskId, ConversationId>();
	// 仅成功轮可追加，且每轮至多一条助手回执；按轮保留累计值，隐藏后缀不计入当前支线。
	private readonly usage = new Map<ConversationId, NonNullable<ManualChildRow["usage"]>[]>();
	private account(entry: EntryRecord) {
		const reply = entry.model?.[0];
		if (reply?.role !== "assistant" || entry.conversationId === this.owner) return;
		const { input, output, cacheRead, cacheWrite, cost } = reply.usage;
		const history = this.usage.get(entry.conversationId) ?? [];
		const last = history.at(-1);
		history.push({
			input: input + (last?.input ?? 0),
			output: output + (last?.output ?? 0),
			cacheRead: cacheRead + (last?.cacheRead ?? 0),
			cacheWrite: cacheWrite + (last?.cacheWrite ?? 0),
			costTotal: cost.total + (last?.costTotal ?? 0),
		});
		this.usage.set(entry.conversationId, history);
	}
	async restoreUsage(tx: Tx, records: readonly Round[]) {
		for (const conversationId of new Set(records.map((record) => record.child))) {
			let page = await tx.scanEntries({ conversationId, order: "ascending" }, 128);
			for (;;) {
				for (const entry of page.items) this.account(entry);
				if (!page.next) break;
				page = await tx.scanEntries({ conversationId, order: "ascending" }, 128, page.next);
			}
		}
	}
	private session!: DurableSession;
	private readonly allowed: typeof allowReview;
	constructor(private readonly options: ManualChildren) {
		this.allowed = typeof options.instructions === "string" ? allowReview : allowTeam;
	}
	attach(session: DurableSession) {
		this.session = session;
	}
	get owner() {
		return this.session.root.id;
	}
	// 切换历史叶子会隐藏派发记录，但不会终止后台任务。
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
				(change.value.kind === "pi-square.history" || change.value.model?.[0]?.role === "toolResult")
			)
				changed = true;
			if (change.type === "entry") this.account(change.value);
			if (change.type !== "task" || !isRound(change.value, this.owner)) continue;
			const child = this.owned.get(change.value.input.origin ?? change.value.id);
			if (!child) throw new Error("Missing manual child ownership");
			records.push({ ...change.value, child });
		}
		if (records.length || (changed && this.records.size)) this.update(records);
	}
	accepts(request: Request) {
		return this.allowed.check(request);
	}
	async prepare(
		tx: Tx,
		all: Round[],
		parent: TaskId,
		request: Request,
		policy: DurableChildPolicy,
		routes?: ChildRoutes,
	): Promise<ManualChildRequest | undefined> {
		const turnId = this.session.readActiveTurnId();
		const binding = this.session.bridge.product?.lease.modelBinding;
		if (
			!turnId ||
			!binding?.model.maxTokens ||
			binding.model.reasoning ||
			binding.reasoning ||
			this.grants.has(parent) ||
			all.some((r) => r.state.status !== "terminal" || r.input.parent === parent)
		)
			return;
		const modelKey = `${binding.model.provider}/${binding.model.id}`;
		const base = { taskId: String(parent), turnId, modelKey, maxTokens: Math.min(2048, binding.model.maxTokens) };
		if (request.action === "dispatch") {
			const task = request.tasks?.[0];
			const role = team.find((type) => type === task?.type);
			if (task && role && task.prompt.length <= 4096 && task.summary.length <= 120)
				return { ...base, role, prompt: task.prompt, summary: task.summary };
			return;
		}
		if (
			request.action !== "append" ||
			policy.revision !== "manual-team-v1" ||
			!request.prompt ||
			request.prompt.length > 4096
		)
			return;
		// 必须查未过滤的全链。仅凭当前可见前缀追加会把隐藏轮的消息交给模型。
		const history = all.filter((r) => key(r.child) === request.id);
		const latest = history.at(-1);
		const role = team.find((type) => type === latest?.input.type);
		const selection = routes?.selection("parent");
		if (
			!latest ||
			!role ||
			!selection ||
			selection.model !== modelKey ||
			history.some(
				(r) =>
					!this.canRead(r) ||
					!check(policy, r.input) ||
					r.input.type !== role ||
					r.input.model !== modelKey ||
					r.input.modelPolicy !== selection.modelPolicy,
			)
		)
			return;
		const prior = await manualPrior(tx, history);
		const summary = request.summary ?? latest.input.summary;
		if (prior && summary.length <= 120) return { ...base, role, prompt: request.prompt, summary, prior };
	}
	async approve(parent: TaskId, request: ManualChildRequest, signal: AbortSignal) {
		const session = this.session;
		const product = session.bridge.product;
		if (!product) return;
		const lifetime = AbortSignal.any([signal, this.options.revoked, ...(product.revoked ? [product.revoked] : [])]);
		lifetime.throwIfAborted();
		const stream = await this.options.approve(structuredClone(request), lifetime);
		if (!stream || lifetime.aborted) return;
		return (current: ManualChildRequest | undefined) => {
			if (lifetime.aborted || session.bridge.product !== product || !isDeepStrictEqual(request, current))
				return false;
			this.grants.set(parent, { stream, request });
			return true;
		};
	}
	take(input: Link) {
		const grant = this.grants.get(input.parent);
		this.grants.delete(input.parent);
		if (
			grant &&
			grant.request.modelKey === input.model &&
			grant.request.role === input.type &&
			grant.request.prompt === input.prompt &&
			grant.request.summary === input.summary &&
			!!grant.request.prior === !!input.origin
		)
			return grant;
	}
	canRead(record: Round) {
		return record.conversationId === this.owner && this.visible.has(proof(record.input, record.child, record.id));
	}
	private async readResult(id: string) {
		const session = this.session;
		session.assertOpen();
		this.options.revoked.throwIfAborted();
		// 最新失败不改变前次已核实的成功；只读取可见前缀，不让隐藏结果越过切支。
		const record = [...this.records.values()]
			.reverse()
			.find(
				(r) =>
					key(r.child) === id &&
					this.canRead(r) &&
					r.state.status === "terminal" &&
					r.state.outcome.status === "completed",
			);
		if (!record) return;
		const result = await session.root.commit(async (tx) => (await view(tx, [record], true)).current, ctx);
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
		this.visible.clear();
		const hidden = new Set<ConversationId>();
		const rows = new Map<ConversationId, ManualChildRow>();
		for (const r of this.records.values()) {
			const token = proof(r.input, r.child, r.id);
			const call = calls.get(token);
			if (!call || !r.input.model || hidden.has(r.child)) {
				hidden.add(r.child);
				continue;
			}
			this.visible.add(token);
			const role = team.find((type) => type === r.input.type);
			if (!role) throw new Error("Invalid manual child role");
			const state = r.state;
			const previous = rows.get(r.child);
			const count = previous?.resultCount ?? 0;
			rows.set(r.child, {
				role,
				id: key(r.child),
				toolCallId: call.id,
				resultCount: count + (state.status === "terminal" && state.outcome.status === "completed" ? 1 : 0),
				usage: this.usage.get(r.child)?.[count] ?? previous?.usage,
				summary: r.input.summary,
				model: r.input.model,
				startedAt: previous?.startedAt ?? r.startedAt ?? call.timestamp,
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
		const visible = [...rows.values()];
		const fingerprint = JSON.stringify([settled, visible]);
		if (fingerprint === this.last) return;
		this.last = fingerprint;
		const event = this.options.changed(
			visible,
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
	const { instructions } = options;
	const reviewOnly = typeof instructions === "string";
	const roles = reviewOnly
		? [{ type: "reviewer", instructions, tools: [] }]
		: team.map((type) => ({ type, instructions: instructions[type], tools: [] }));
	if (roles.some((role) => !role.instructions?.trim())) throw new Error("Missing manual child instructions");
	return {
		revision: reviewOnly ? "manual-review-v1" : "manual-team-v1",
		maxConcurrent: 1,
		maxQueued: 0,
		parentTools: [],
		roles,
		revoked: options.revoked,
		manual: new ManualChildBinding(options),
		authorize: (grant) => !grant.scope && !grant.tools.length && !grant.todos && grant.thinking_level === "off",
	};
}
