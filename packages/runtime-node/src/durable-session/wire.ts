import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@pi-square/ai";
import type {
	ConversationDocument,
	RuntimeContextCompactionState,
	RuntimeHostSessionAssembly,
	RuntimeSessionQueueStateView,
	RuntimeSessionState,
	RuntimeTurnPrompt,
} from "@pi-square/runtime-core";
import type { DurableCatalogRow } from "../durable-catalog/index.js";
import type { createDurablePeer, DurableJson, DurableParams, DurableReply } from "../durable-protocol/index.js";

export type Peer = ReturnType<typeof createDurablePeer>;
export type SessionCommand = DurableParams<"session.command">;
export type Scope = { family: string; subject: string; revision: string; cwd: string; agentId: string };

// 仅把内部 DTO 的可选字段归一化为缺省。不能将句柄、函数或非有限值静默序列化。
export function dto(value: unknown): DurableJson {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (Array.isArray(value)) return value.map(dto);
	if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
		const source = value as Record<string, unknown>;
		const result: Record<string, DurableJson> = {};
		// 大历史逐行投影，不为每个字段构造临时键值对和中间数组。
		for (const key of Object.keys(source)) {
			const field = source[key];
			if (field === undefined) continue;
			if (key === "__proto__") throw new Error("Invalid session DTO");
			result[key] = dto(field);
		}
		return result;
	}
	throw new Error("Invalid session DTO");
}

export function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function prompt(input: DurableJson): RuntimeTurnPrompt {
	if (
		!record(input) ||
		typeof input.text !== "string" ||
		Object.keys(input).some(
			(k) =>
				![
					"text",
					"messageId",
					"attachments",
					"images",
					"streamingBehavior",
					"modelKey",
					"reasoning",
					"promptRef",
					"metadata",
					"context",
				].includes(k),
		) ||
		(input.messageId !== undefined && (typeof input.messageId !== "string" || !input.messageId)) ||
		(input.modelKey !== undefined && typeof input.modelKey !== "string") ||
		(input.reasoning !== undefined && typeof input.reasoning !== "string") ||
		(input.streamingBehavior !== undefined &&
			input.streamingBehavior !== "steer" &&
			input.streamingBehavior !== "followUp") ||
		(input.images !== undefined &&
			(!Array.isArray(input.images) ||
				!input.images.every(
					(i) => record(i) && i.type === "image" && typeof i.data === "string" && typeof i.mimeType === "string",
				)))
	)
		throw new Error("Invalid session prompt");
	// 附件和上下文语义由原 Backend 在提交前统一校验。
	return input as unknown as RuntimeTurnPrompt;
}

export function supportsHistoryTree(assembly: RuntimeHostSessionAssembly) {
	return "historyTree" in assembly && assembly.historyTree === true;
}

export interface View {
	extensionState?: DurableJson;
	historyTree?: true;
	rows?: readonly DurableCatalogRow[];
	path: string;
	state: RuntimeSessionState;
	models?: readonly Model<Api>[];
	compaction?: RuntimeContextCompactionState;
	document: ConversationDocument;
	queue?: RuntimeSessionQueueStateView;
	busy: boolean;
	turnId?: string;
}

function publicReasoning(model: Record<string, unknown>) {
	const { reasoningLevels, defaultReasoningLevel } = model;
	// 缺省或空列表仍由 AI 层按 API 选预设，不在传输时填充或改写默认值。
	if (reasoningLevels === undefined && defaultReasoningLevel === undefined) return {};
	if (!Array.isArray(reasoningLevels) || reasoningLevels.length > 32) throw new Error("Invalid Worker model");
	const levels: string[] = [];
	for (const level of reasoningLevels) {
		if (typeof level !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(level) || levels.includes(level))
			throw new Error("Invalid Worker model");
		levels.push(level);
	}
	if (defaultReasoningLevel === undefined) return { reasoningLevels: levels };
	if (typeof defaultReasoningLevel !== "string" || !levels.includes(defaultReasoningLevel))
		throw new Error("Invalid Worker model");
	return { reasoningLevels: levels, defaultReasoningLevel };
}

// 端点、路由与凭据只属于宿主。发送与读取快照时共用白名单，嵌套字段也不透传扩展属性。
function publicModel(model: unknown): Model<Api> {
	if (!record(model)) throw new Error("Invalid Worker model");
	const { id, provider, name, api, input, cost, contextWindow, maxTokens, reasoning } = model;
	if (
		typeof id !== "string" ||
		typeof provider !== "string" ||
		typeof name !== "string" ||
		typeof api !== "string" ||
		!Array.isArray(input) ||
		!input.every((value) => value === "text" || value === "image") ||
		!record(cost) ||
		typeof cost.input !== "number" ||
		typeof cost.output !== "number" ||
		typeof cost.cacheRead !== "number" ||
		typeof cost.cacheWrite !== "number" ||
		typeof contextWindow !== "number" ||
		(maxTokens !== undefined && typeof maxTokens !== "number") ||
		typeof reasoning !== "boolean"
	)
		throw new Error("Invalid Worker model");
	return {
		id,
		provider,
		name,
		api,
		baseUrl: "",
		input,
		contextWindow,
		maxTokens,
		reasoning,
		...(reasoning && publicReasoning(model)),
		cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite },
	};
}

function snapshot(
	assembly: RuntimeHostSessionAssembly,
	previous?: ConversationDocument["entries"],
	extensionState?: DurableJson,
	ledger?: true,
) {
	const { lifecycle, corePorts, executionController, conversationView, queueController } = assembly;
	if (!lifecycle.sessionPath || !conversationView || (ledger ? queueController : !queueController?.commands))
		throw new Error("Invalid Worker ports");
	const state = corePorts.stateReader.readState();
	const model = assembly.modelView.readCurrentModel() ?? state.model;
	const models = assembly.modelView.readAvailableModels();
	const document = conversationView.readDocument();
	// Pi 投影中的提交条目不可变，只在上一版前缀仍是同一批对象时复用；换代必须重新取全量。
	const entries = document.entries;
	const prefix =
		previous?.length && (previous === entries || previous.every((entry, index) => entry === entries[index]))
			? previous.length
			: 0;
	const view: View = {
		extensionState,
		historyTree: supportsHistoryTree(assembly) ? true : undefined,
		path: lifecycle.sessionPath,
		rows: "familyRows" in assembly && typeof assembly.familyRows === "function" ? assembly.familyRows() : undefined,
		document: { ...document, entries: [] },
		queue: queueController?.readQueueState(),
		busy: executionController.isBusy(),
		compaction: assembly.contextController?.readState(),
		turnId: corePorts.turnControl.readActiveTurnId?.(),
		state: { ...state, model: model && publicModel(model) },
		models:
			models.length === 1 && models[0].provider === model?.provider && models[0].id === model.id
				? undefined
				: models.map(publicModel),
	};
	// 元数据只在首段出现。冻结的是原不可变条目引用，不跨段再次读取活动文档。
	const count = entries.length - prefix;
	function encode(start: number) {
		const parts: DurableJson[] = [];
		let length = 2;
		let end = start;
		while (end < count && length < segmentTarget) {
			const item = dto(entries[prefix + end]);
			const next = length + JSON.stringify(item).length + (parts.length ? 1 : 0);
			if (next > viewLimit) break;
			parts.push(item);
			length = next;
			end++;
		}
		if (!start && end === count) {
			// 小视图沿用原信封，空增量也不会访问任何历史条目。
			const header = dto({ ...view, prefix });
			if (!record(header) || !record(header.document)) throw new Error("Invalid Worker header");
			header.document.entries = parts;
			return { data: JSON.stringify(header), segment: undefined };
		}
		if (end === start) throw new Error("Worker entry too large");
		const chunk = start ? parts : [dto({ ...view, prefix }), parts];
		return { data: JSON.stringify(chunk), segment: { start, end, count } };
	}
	return { entries, encode };
}

const segmentTarget = 512 * 1024;
const viewLimit = 16 * 1024 * 1024;
const transferLimit = 4 * viewLimit;
export function viewPages(readExtensions?: () => DurableJson, ledger?: true) {
	let revision = 0;
	let source: ReturnType<typeof snapshot> | undefined;
	let page: ReturnType<NonNullable<typeof source>["encode"]> | undefined;
	let previousEntries: ConversationDocument["entries"] | undefined;
	let offset = 0,
		transferred = 0;
	let complete = false;
	return (session: RuntimeHostSessionAssembly, request: DurableParams<"session.view">) => {
		const start = request.start ?? 0;
		if (!start && !request.offset) {
			const prior = complete && request.revision === revision ? previousEntries : undefined;
			previousEntries = undefined;
			revision++;
			complete = false;
			offset = 0;
			transferred = 0;
			page = undefined;
			source = snapshot(session, prior, readExtensions?.(), ledger);
			page = source.encode(0);
		} else {
			if (!source || !page || complete || request.revision !== revision) throw new Error("Stale view");
			if (request.offset === 0) {
				if (!page.segment || start !== page.segment.end || offset !== page.data.length)
					throw new Error("Invalid view continuation");
				page = source.encode(start);
				offset = 0;
			}
		}
		const { data, segment } = page;
		if (
			start !== (segment?.start ?? 0) ||
			offset !== request.offset ||
			offset >= data.length ||
			data.length > viewLimit ||
			transferred + data.length > transferLimit
		)
			throw new Error("Invalid view range");
		const result = {
			revision,
			total: data.length,
			data: data.slice(offset, offset + 16384),
			...(segment && { segment }),
		};
		offset += result.data.length;
		if (offset === data.length) {
			transferred += data.length;
			complete = !segment || segment.end === segment.count;
			if (complete) {
				previousEntries = source.entries;
				source = undefined;
				page = undefined;
			}
		}
		return result;
	};
}

export async function fetchView(
	peer: Peer,
	family: string,
	previous?: { revision: number; view: View },
	ledger?: true,
) {
	let revision: number | undefined;
	let view: unknown;
	let start = 0,
		transferred = 0;
	let count: number | undefined;
	const entries: unknown[] = [];
	const deadline = Date.now() + 30000;
	for (;;) {
		let data = "";
		let first: DurableReply<"session.view"> | undefined;
		for (;;) {
			const page: DurableReply<"session.view"> = await peer.request(
				"session.view",
				{
					offset: data.length,
					...(start && { start }),
					...(revision === undefined ? (previous ? { revision: previous.revision } : {}) : { revision }),
				},
				{ deadline },
			);
			first ??= page;
			if (
				(revision !== undefined && revision !== page.revision) ||
				first.total !== page.total ||
				!isDeepStrictEqual(first.segment, page.segment) ||
				!page.data ||
				page.total > viewLimit ||
				transferred + page.total > transferLimit ||
				data.length + page.data.length > page.total
			)
				throw new Error("Invalid Worker page");
			revision = page.revision;
			data += page.data;
			if (data.length === page.total) break;
		}
		transferred += data.length;
		const segment = first.segment;
		const parsed: unknown = JSON.parse(data);
		if (!segment) {
			if (start) throw new Error("Missing Worker segment");
			view = parsed;
			break;
		}
		count ??= segment.count;
		if (
			segment.count !== count ||
			segment.start !== start ||
			segment.end <= start ||
			segment.end > count ||
			!Array.isArray(parsed)
		)
			throw new Error("Invalid Worker segment");
		if (!start) {
			if (
				parsed.length !== 2 ||
				!record(parsed[0]) ||
				!record(parsed[0].document) ||
				!Array.isArray(parsed[0].document.entries) ||
				parsed[0].document.entries.length
			)
				throw new Error("Invalid Worker header");
			view = parsed[0];
			parsed[0].document.entries = entries;
		}
		const items = start ? parsed : parsed[1];
		if (!Array.isArray(items) || items.length !== segment.end - start) throw new Error("Incomplete Worker segment");
		for (const item of items) entries.push(item);
		start = segment.end;
		if (start === count) break;
	}
	if (
		!record(view) ||
		typeof view.path !== "string" ||
		!view.path ||
		typeof view.busy !== "boolean" ||
		(view.compaction !== undefined &&
			(!record(view.compaction) ||
				typeof view.compaction.isCompacting !== "boolean" ||
				typeof view.compaction.autoCompactionEnabled !== "boolean")) ||
		!record(view.state) ||
		!Number.isSafeInteger(view.state.messageCount) ||
		(ledger
			? view.queue !== undefined ||
				view.historyTree !== undefined ||
				view.compaction !== undefined ||
				view.turnId !== undefined ||
				view.state.model !== undefined ||
				!Array.isArray(view.models) ||
				view.models.length !== 0
			: !record(view.queue) || !Array.isArray(view.queue.entries) || typeof view.queue.paused !== "boolean") ||
		!record(view.document) ||
		!record(view.document.identity) ||
		view.document.identity.sessionId !== family ||
		(view.historyTree !== undefined &&
			(view.historyTree !== true || !Number.isSafeInteger(view.document.revision))) ||
		(previous && previous.view.historyTree !== view.historyTree) ||
		!Array.isArray(view.document.entries)
	)
		throw new Error("Invalid Worker snapshot");
	if (view.state.model !== undefined) view.state.model = publicModel(view.state.model);
	if (view.models !== undefined) {
		if (!Array.isArray(view.models)) throw new Error("Invalid Worker model catalog");
		view.models = view.models.map(publicModel);
	}
	if (view.prefix) {
		if (!previous || previous.view.document.entries.length !== view.prefix || previous.view.path !== view.path)
			throw new Error("Invalid Worker document delta");
		const prior = previous.view.document;
		if (view.document.entries.length) view.document.entries = [...prior.entries, ...view.document.entries];
		else {
			// 队列、推理状态等刷新不复制不可变前缀。元数据也相同时保留尾读的单链判定；
			// 先共享 entries 再比较，避免深比较历史正文。改名、换叶等仍使用新文档。
			view.document.entries = prior.entries;
			if (isDeepStrictEqual(view.document, prior)) view.document = prior;
		}
	}
	if (
		view.rows !== undefined &&
		(!Array.isArray(view.rows) ||
			!view.rows.some((row) => record(row) && row.id === family && row.path === view.path) ||
			!view.rows.every(
				(row) =>
					record(row) &&
					typeof row.id === "string" &&
					typeof row.familyPath === "string" &&
					typeof row.path === "string" &&
					typeof row.familyId === "string" &&
					typeof row.cwd === "string" &&
					typeof row.modifiedAt === "number" &&
					typeof row.firstMessage === "string",
			))
	)
		throw new Error("Invalid Worker directory");
	return { revision, view: view as unknown as View };
}
