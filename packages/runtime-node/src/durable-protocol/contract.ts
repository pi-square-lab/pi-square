import { isConversationMessageRecord } from "@pi-square/runtime-core/conversation";
import { ConversationDocumentCommandSchema } from "@pi-square/runtime-storage/conversation";
import { type Static, type TProperties, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { fitsHistoryPage } from "../durable-catalog/history-page.js";

export type DurableJson = null | boolean | string | number | DurableJson[] | { [key: string]: DurableJson };
export type DurableRole = "control" | "worker" | "host";

const object = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\x00-\\x1f]+$" });
const digest = Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]+$" });
const position = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const modelContextLimit = 4 * 1024 * 1024;
export const modelContextPage = 48 * 1024;
const role = Type.Union([Type.Literal("worker"), Type.Literal("control"), Type.Literal("host")]);
// 整个帧在进入 Schema 前已经过深度、类型和字节检查。业务 JSON 再由对应领域校验。
const json = Type.Unsafe<DurableJson>(Type.Unknown());
const operation = {
	operationId: id,
	callId: id,
	taskId: id,
	target: Type.String({ minLength: 1, maxLength: 4096 }),
	digest,
};
const acceptance = object({ taskId: id, callId: id, digest });
const commandReceipt = object({ operationId: digest, ...acceptance.properties });
const result = object({
	operationId: id,
	status: Type.String({ pattern: "^(accepted|busy|waiting|running|succeeded|failed|cancelled|unknown|not_found)$" }),
	output: Type.Optional(Type.String()),
});
const presented = Type.Union([
	object({
		operationId: id,
		status: Type.Union([Type.Literal("running"), Type.Literal("unknown"), Type.Literal("failed")]),
	}),
	object({ operationId: id, status: Type.Literal("succeeded"), output: Type.String({ maxLength: 16384 }) }),
]);
// 预览只供裁决。Peer 对完整原件核验，不能替代独立的参数摘要或作为执行输入。
const approval = {
	...operation,
	approvalId: id,
	revision: id,
	deadline: positive,
	preview: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
};
// 不传递授权凭据。租约由控制端绑定原通道、输入摘要和实际 Run，Host 必须逐次查验。
const turn = { messageId: id, turnId: id, digest, revision: id };
const turnId = Type.String({ pattern: "^pi:turn:[1-9][0-9]*$", maxLength: 256 });
const resource = object({
	promptDigest: Type.Optional(digest),
	messageId: id,
	turnId,
	revision: id,
	name: id,
});
const material = object({
	injection: Type.String({ minLength: 1, maxLength: 65536 }),
	submit: Type.Optional(digest),
	activate: Type.Optional(Type.Array(id, { maxItems: 16, uniqueItems: true })),
});
const toolTurn = { turnId, revision: id };
const modelTurn = object({ ...toolTurn, modelKey: id });
const compression = object({
	budget: Type.Optional(object({ reserveTokens: position, keepRecentTokens: position })),
});
const releaseTools = object(toolTurn);
const childRequest = object({
	prior: Type.Optional(
		Type.Array(
			object({
				prompt: Type.String({ minLength: 1, maxLength: 4096 }),
				answer: Type.String({ minLength: 1, maxLength: 8192 }),
			}),
			{ minItems: 1, maxItems: 4 },
		),
	),
	role: Type.Union([Type.Literal("reviewer"), Type.Literal("analyst"), Type.Literal("planner")]),
	...toolTurn,
	taskId: id,
	modelKey: id,
	summary: Type.String({ minLength: 1, maxLength: 120 }),
	prompt: Type.String({ minLength: 1, maxLength: 4096 }),
	maxTokens: Type.Integer({ minimum: 1, maximum: 2048 }),
});
const childCancel = object({ taskId: id });
const commandState = object({
	id,
	operationId: digest,
	callId: id,
	command: Type.String({ minLength: 1, maxLength: 4096 }),
	startedAt: positive,
	status: Type.Union([
		Type.Literal("running"),
		Type.Literal("completed"),
		Type.Literal("failed"),
		Type.Literal("unconfirmed"),
	]),
	endedAt: Type.Optional(positive),
});
const plan = Type.String({ minLength: 1, maxLength: 200000, pattern: "\\S" });
const planRequest = object({ ...toolTurn, modelKey: id, reviewId: id, plan });
const planDecision = Type.Union([
	object({ decision: Type.Literal("approve"), plan: Type.Optional(plan) }),
	object({ decision: Type.Literal("revise"), feedback: Type.String({ maxLength: 20000 }), plan: Type.Optional(plan) }),
	object({ decision: Type.Literal("cancelled") }),
]);
const planCancel = object({ reviewId: id });
const nonBlank = Type.String({ pattern: "\\S" });
const toolFrame = object({
	hidden: Type.Array(id, { uniqueItems: true }),
	blocks: Type.Array(object({ owner: id, id, content: nonBlank, priority: Type.Number({ maximum: 899 }) })),
});
const questionOption = object({
	label: nonBlank,
	description: Type.String(),
	badges: Type.Optional(Type.Array(Type.String())),
});
const questionItem = object({
	header: Type.String(),
	question: nonBlank,
	multiSelect: Type.Boolean(),
	options: Type.Array(questionOption, { minItems: 2, maxItems: 4 }),
});
const questionRequest = object({
	...toolTurn,
	modelKey: id,
	questionId: id,
	questions: Type.Array(questionItem, { minItems: 1, maxItems: 4 }),
});
const questionResult = object({
	cancelled: Type.Boolean(),
	answers: Type.Array(object({ question: nonBlank, answers: Type.Array(nonBlank, { minItems: 1, maxItems: 5 }) }), {
		maxItems: 4,
	}),
});
const questionCancel = object({ questionId: id });
const jsonObject = Type.Record(Type.String(), json);
// Worker 只交付历史投影，不允许用其他 DTO 冒充消息或将隐藏的模型上下文当预览。
const previewRow = Type.Union([
	Type.Object({
		type: Type.Literal("message"),
		message: Type.Object({
			role: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("toolResult")]),
			timestamp: Type.Number(),
			content: Type.Union([Type.String(), Type.Array(jsonObject)]),
		}),
	}),
	Type.Object({
		type: Type.Literal("compaction"),
		summary: Type.String(),
		tokensBefore: Type.Number(),
		timestamp: Type.String(),
	}),
	Type.Object({ type: Type.Literal("error"), message: Type.String(), timestamp: Type.String() }),
	Type.Object({ type: Type.Literal("assistant_turn_timing"), timing: jsonObject, timestamp: Type.String() }),
	Type.Object({
		type: Type.Literal("tool_timing"),
		toolCallId: id,
		toolName: id,
		phases: Type.Array(jsonObject),
		timestamp: Type.String(),
	}),
	Type.Object({ type: Type.Literal("turn_file_changes"), changes: jsonObject, timestamp: Type.String() }),
	Type.Object({ type: Type.Literal("turn_file_change_state"), state: jsonObject, timestamp: Type.String() }),
	Type.Object({ type: Type.Literal("custom_marker"), customType: id, timestamp: Type.String() }),
	Type.Object({ type: Type.Literal("prompt_ref_marker"), promptRef: jsonObject, timestamp: Type.String() }),
	Type.Object({
		type: Type.Literal("prompt_attachments_marker"),
		attachments: Type.Array(jsonObject),
		timestamp: Type.String(),
	}),
]);
const toolCatalog = object({
	progressive: Type.Optional(Type.Literal(true)),
	tools: Type.Array(
		object({
			name: id,
			description: Type.String(),
			parameters: jsonObject,
			source: Type.Union([Type.Literal("plugin"), Type.Literal("mcp")]),
			owner: id,
			version: digest,
		}),
	),
});
// 目录只描述本轮的候选项。调用另带原操作身份与最终参数，不能用审批预览代替。
const invokeTool = object({ ...operation, turnId, name: id, version: digest, input: jsonObject });
const invoked = Type.Union([
	object({ operationId: id, status: Type.Union([Type.Literal("denied"), Type.Literal("unknown")]) }),
	object({ operationId: id, status: Type.Literal("failed"), output: Type.Optional(Type.String()) }),
	object({ operationId: id, status: Type.Literal("succeeded"), output: Type.String() }),
]);
const submit = { turnId: id, messageId: id, submit: digest };
const accepted = object({ accepted: Type.Boolean() });
const empty = object({});
const stream = { streamId: id };
const limits = { minimum: 1, maximum: 32 };
const revision = Type.Optional(position);
const customInstructions = Type.Optional(Type.String({ maxLength: 65536 }));
const contextRecord = object({
	type: id,
	content: Type.Union([
		Type.String(),
		Type.Array(
			Type.Union([
				object({ type: Type.Literal("text"), text: Type.String(), textSignature: Type.Optional(Type.String()) }),
				object({ type: Type.Literal("image"), data: Type.String(), mimeType: id }),
			]),
		),
	]),
	modelVisible: Type.Boolean(),
	display: Type.Optional(Type.Boolean()),
	metadata: Type.Optional(json),
	timestamp: Type.Optional(position),
});
const summary = { summary: Type.String({ pattern: "\\S" }), tokensBefore: position, details: Type.Optional(json) };
const leafId = Type.Union([id, Type.Null()]);
const history = Type.Union([
	object({ action: Type.Literal("navigateForEdit"), id }),
	object({ action: Type.Literal("switchBranch"), id }),
	object({ action: Type.Literal("deleteMessage"), id }),
	object({ action: Type.Literal("replaceLastUserMessage"), id }),
	object({
		action: Type.Literal("appendBranchSummary"),
		parentId: leafId,
		summary: Type.String({ minLength: 1, maxLength: 65536 }),
		details: Type.Optional(json),
		fromHook: Type.Optional(Type.Boolean()),
	}),
]);
const historyResult = {
	navigateForEdit: object({ text: Type.String(), cancelled: Type.Boolean() }),
	switchBranch: object({ leafId: id }),
	deleteMessage: object({ leafId }),
	replaceLastUserMessage: object({ leafId }),
	appendBranchSummary: object({ entryId: id }),
} satisfies Record<Static<typeof history>["action"], TSchema>;
const forkResult = object({ path: Type.String({ minLength: 1 }), text: Type.String() });
const historyBusy = object({ busy: Type.Literal(true) });
const ledger = Type.Optional(Type.Literal(true));
const sessionCommand = Type.Union([
	object({ kind: Type.Literal("appendMessage"), revision: position, record: json }),
	object({ kind: Type.Literal("appendEntry"), revision: position, customType: id, data: Type.Optional(json) }),
	object({ kind: Type.Literal("history"), revision: position, input: history }),
	object({
		kind: Type.Literal("prompt"),
		mode: Type.Union([Type.Literal("prompt"), Type.Literal("replay"), Type.Literal("queue"), Type.Literal("wait")]),
		input: json,
	}),
	object({ kind: Type.Literal("rename"), name: Type.String({ maxLength: 4096 }) }),
	object({ kind: Type.Literal("fork"), id }),
	object({
		kind: Type.Literal("model"),
		key: id,
		thinkingLevel: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$" })),
		strategy: Type.Union([Type.Literal("always"), Type.Literal("if-changed")]),
	}),
	object({ kind: Type.Literal("remove"), id, revision }),
	object({ kind: Type.Literal("recall"), id, revision }),
	object({ kind: Type.Literal("reorder"), ids: Type.Array(id, { uniqueItems: true }), revision }),
	object({ kind: Type.Literal("clear"), revision }),
	object({ kind: Type.Literal("promote"), id }),
	object({ kind: Type.Literal("resume") }),
	object({ kind: Type.Literal("compact"), instructions: Type.Optional(Type.String()), revision }),
	object({ kind: Type.Literal("retry") }),
]);

function route<P extends TSchema, R extends TSchema>(
	from: DurableRole,
	to: DurableRole | "child",
	params: P,
	response: R,
) {
	return { from, to, params, response };
}

export const methods = {
	"worker.attach": route("control", "child", object({ epoch: positive, lease: positive, family: id }), accepted),
	"worker.retire": route("control", "child", object({ epoch: positive, lease: positive }), accepted),
	"session.command": route("control", "worker", sessionCommand, object({ value: json })),
	// 路由仅有双方预先核对过的本地槽号；不允许远端传入 token 或处理器名。
	"session.extension": route(
		"control",
		"worker",
		object({ slot: position, input: Type.Optional(json) }),
		object({ slot: position, output: Type.Optional(json) }),
	),
	"session.startInternalInput": route("control", "worker", empty, accepted),
	// 手动压缩不得与入队的 compact 混用；两个方法仅传递上下文，不允许指定模型或授权。
	"session.compact": route(
		"control",
		"worker",
		object({ customInstructions }),
		object({ ...summary, firstKeptEntryId: id }),
	),
	"session.summarize": route(
		"control",
		"worker",
		object({ records: Type.Array(contextRecord), previousSummary: Type.Optional(Type.String()), customInstructions }),
		object(summary),
	),
	"session.preview": route(
		"control",
		"worker",
		object({
			sessionId: id,
			tail: Type.Integer({ minimum: 1, maximum: 128 }),
			page: Type.Optional(Type.Union([Type.Literal(true), object({ offset: position, revision: position })])),
		}),
		object({
			sessionId: id,
			entries: Type.Array(jsonObject, { maxItems: 128 }),
			page: Type.Optional(object({ offset: position, revision: position, total: position })),
		}),
	),
	"session.view": route(
		"control",
		"worker",
		object({ offset: position, revision, start: Type.Optional(positive) }),
		object({
			revision: position,
			total: position,
			data: Type.String({ maxLength: 65536 }),
			segment: Type.Optional(object({ start: position, end: positive, count: positive })),
		}),
	),
	"session.release": route("control", "worker", empty, accepted),
	"session.cancelWait": route("control", "worker", object({ id }), accepted),
	"session.reconcile": route(
		"control",
		"worker",
		object({
			acknowledge: Type.Optional(
				object({
					operationId: id,
					status: Type.Union([Type.Literal("succeeded"), Type.Literal("failed"), Type.Literal("cancelled")]),
				}),
			),
		}),
		object({
			receipt: Type.Union([
				object({ ...result.properties, acceptance: Type.Optional(acceptance), toolName: Type.Optional(id) }),
				Type.Null(),
			]),
		}),
	),
	"turn.hook": route(
		"worker",
		"host",
		object({ ...submit, prompt: Type.String({ maxLength: 65536 }) }),
		object({ contexts: Type.Array(Type.String({ maxLength: 16384 }), { maxItems: 1 }) }),
	),
	"turn.cancelHook": route("worker", "host", object(submit), accepted),
	"turn.resource": route("worker", "host", resource, material),
	"turn.resolve": route("host", "control", resource, material),
	"turn.compression": route("worker", "host", modelTurn, compression),
	"turn.compressionPolicy": route("host", "control", modelTurn, compression),
	"tools.bind": route("worker", "host", modelTurn, toolCatalog),
	"tools.acquire": route("host", "control", modelTurn, toolCatalog),
	"tools.frame": route("worker", "host", modelTurn, toolFrame),
	"tools.project": route("host", "control", modelTurn, toolFrame),
	"tools.release": route("worker", "host", releaseTools, accepted),
	"tools.retire": route("host", "control", releaseTools, accepted),
	"tools.invoke": route("host", "control", invokeTool, invoked),
	"tools.cancel": route("host", "control", object({ ...operation, turnId }), accepted),
	"child.authorize": route("worker", "host", childRequest, object({ ticket: Type.Optional(id) })),
	"child.confirm": route("host", "control", childRequest, accepted),
	"child.cancel": route("worker", "host", childCancel, accepted),
	"child.dismiss": route("host", "control", childCancel, accepted),
	"plan.submit": route("worker", "host", planRequest, planDecision),
	"plan.review": route("host", "control", planRequest, planDecision),
	"plan.cancel": route("worker", "host", planCancel, accepted),
	"plan.dismiss": route("host", "control", planCancel, accepted),
	"question.ask": route("worker", "host", questionRequest, questionResult),
	"question.present": route("host", "control", questionRequest, questionResult),
	"question.cancel": route("worker", "host", questionCancel, accepted),
	"question.dismiss": route("host", "control", questionCancel, accepted),
	"turn.claim": route("worker", "host", object(turn), accepted),
	"turn.release": route("worker", "host", object(turn), accepted),
	"turn.verify": route(
		"host",
		"control",
		Type.Union([
			object({ ...turn, phase: Type.Literal("claim") }),
			object({ ...turn, phase: Type.Literal("model") }),
			object({ ...turn, phase: Type.Literal("operation"), operation: object(operation) }),
		]),
		accepted,
	),
	"model.request": route(
		"worker",
		"host",
		Type.Union([
			object({ key: id, context: json, ticket: Type.Optional(id) }),
			object({
				key: id,
				pages: object({ bytes: Type.Integer({ minimum: 1, maximum: modelContextLimit }), digest }),
			}),
		]),
		accepted,
	),
	"model.context": route(
		"host",
		"worker",
		object({ id, offset: position }),
		object({ data: Type.String({ minLength: 1, maxLength: (modelContextPage / 3) * 4 }) }),
	),
	"model.event": route("host", "worker", object({ id, event: json }), accepted),
	"model.abort": route("worker", "host", object({ id }), accepted),
	drain: route("control", "child", empty, accepted),
	close: route("control", "child", empty, accepted),
	open: route(
		"control",
		"worker",
		object({
			backend: Type.Literal("durable"),
			ledger,
			sessionId: id,
			sessionPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			sessionDir: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			revision: Type.Optional(id),
			extensions: Type.Optional(digest),
		}),
		object({ sessionId: id, position, extensions: Type.Optional(digest), ledger }),
	),
	submit: route(
		"control",
		"worker",
		object({ messageId: id, input: json }),
		object({ submissionId: id, accepted: Type.Boolean() }),
	),
	control: route(
		"control",
		"worker",
		object({
			turnId: id,
			action: Type.Union([
				Type.Literal("stop"),
				Type.Literal("force"),
				Type.Literal("abort"),
				Type.Literal("continue"),
			]),
		}),
		object({
			accepted: Type.Boolean(),
			checkpoint: Type.Optional(
				Type.Union([
					Type.Literal("requested"),
					Type.Literal("already_requested"),
					Type.Literal("idle"),
					Type.Literal("stale"),
				]),
			),
		}),
	),
	observe: route(
		"control",
		"child",
		object({ ...stream, window: Type.Integer(limits), after: Type.Optional(position) }),
		Type.Union([
			object({ mode: Type.Literal("snapshot"), position, snapshot: json }),
			object({ mode: Type.Literal("resume"), position }),
		]),
	),
	detach: route("control", "child", object(stream), accepted),
	"operation.start": route("worker", "host", object({ ...operation, input: json }), result),
	"operation.get": route("worker", "host", object(operation), result),
	"operation.cancel": route("worker", "host", object(operation), result),
	// 只回调预先绑定的页面作业，不从请求选择插件、参数或宿主能力。
	"operation.present": route("host", "control", object(operation), presented),
	"operation.inspect": route("host", "control", object(operation), presented),
	// 附件由控制端预绑定，禁止透传文件路径、接收者或内容。仅平台确认才能完成。
	"operation.deliver": route(
		"host",
		"control",
		object(operation),
		Type.Union([
			object({ operationId: id, status: Type.Union([Type.Literal("failed"), Type.Literal("unknown")]) }),
			object({ operationId: id, status: Type.Literal("succeeded"), output: id }),
		]),
	),
	"output.read": route(
		"worker",
		"host",
		object({ ...operation, reference: id, cursor: position, limit: Type.Integer({ minimum: 1, maximum: 32768 }) }),
		object({ reference: id, next: position, data: Type.String(), eof: Type.Boolean() }),
	),
	"command.changed": route("host", "control", commandState, accepted),
	"command.settled": route("worker", "host", commandReceipt, accepted),
	"command.inspect": route(
		"control",
		"host",
		commandReceipt,
		object({
			operationId: digest,
			id,
			startedAt: positive,
			endedAt: Type.Optional(positive),
			status: Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("unconfirmed")]),
			cleared: Type.Boolean(),
		}),
	),
	"command.output": route(
		"control",
		"host",
		object({ id }),
		object({ output: Type.Optional(Type.String({ maxLength: 16384 })) }),
	),
	"command.stop": route("control", "host", object({ id }), accepted),
	"command.clear": route(
		"control",
		"host",
		object({ ids: Type.Array(id, { maxItems: 32, uniqueItems: true }) }),
		accepted,
	),
	"approval.request": route("host", "control", object(approval), accepted),
	"approval.resolve": route("control", "host", object({ ...approval, allowed: Type.Boolean() }), accepted),
	"approval.retire": route("host", "control", object(approval), accepted),
	interaction: route(
		"host",
		"control",
		object({ interactionId: id, question: Type.String() }),
		object({ interactionId: id, answer: Type.String() }),
	),
};

export type DurableMethod = keyof typeof methods;
export type DurableParams<M extends DurableMethod> = Static<(typeof methods)[M]["params"]>;
export type DurableReply<M extends DurableMethod> = Static<(typeof methods)[M]["response"]>;
export type DurableApproval = DurableParams<"approval.request">;

export function isMethod(method: string): method is DurableMethod {
	return Object.hasOwn(methods, method);
}

export function permitted(method: DurableMethod, from: DurableRole, to: DurableRole) {
	const rule = methods[method];
	return rule.from === from && (rule.to === to || (rule.to === "child" && to !== "control"));
}

export const summaries = {
	invalid: "Invalid protocol message",
	incompatible: "Incompatible protocol, scope or epoch",
	not_ready: "Peer is not ready",
	forbidden: "Method or approval not permitted",
	unavailable: "Capability unavailable",
	conflict: "Request identity conflict",
	busy: "Connection capacity exceeded",
	disconnected: "Connection lost; reconcile before retrying",
	revoked: "Connection revoked",
	expired: "Deadline exceeded; reconcile before retrying",
	failed: "Handler failed; outcome unconfirmed",
	snapshot_required: "Refresh committed snapshot before resuming",
} as const;
export type DurableErrorCode = keyof typeof summaries;

export class DurableProtocolError extends Error {
	readonly retryable: boolean;
	constructor(
		readonly code: DurableErrorCode,
		readonly source: DurableRole,
	) {
		super(summaries[code]);
		this.name = "DurableProtocolError";
		this.retryable = code === "busy";
	}
}

const header = { version: Type.Literal(1), epoch: positive, family: id };
export const maxBytes = 128 * 1024;
export const maxEventBytes = 4 * 1024 * 1024;
// 给提交事件、队列回执及模型上下文留出额外空间。按完整 UTF-8 信封计。
export const maxPromptBytes = 1024 * 1024;
const handshake = {
	...header,
	eventPages: Type.Literal(1),
	promptPages: Type.Literal(1),
	leaseSequence: Type.Literal(1),
	role,
	scope: digest,
	capabilities: Type.Array(id, { maxItems: 32, uniqueItems: true }),
};
export const partSchema = object({
	...header,
	type: Type.Literal("event.part"),
	total: Type.Integer({ minimum: maxBytes + 1, maximum: maxEventBytes }),
	offset: position,
	digest,
	data: Type.String({ minLength: 1, maxLength: (modelContextPage / 3) * 4 }),
});
const correlation = { ...header, requestId: id, exchange: id, executionId: id };
export const eventSchema = object({
	kind: Type.Union([Type.Literal("progress"), Type.Literal("committed"), Type.Literal("terminal")]),
	eventId: id,
	position,
	body: json,
});
export type DurableEvent = Static<typeof eventSchema>;
export const envelope = Type.Union([
	object({ ...handshake, type: Type.Literal("hello") }),
	object({ ...handshake, type: Type.Literal("ready") }),
	object({
		...correlation,
		type: Type.Literal("request"),
		deadline: positive,
		method: id,
		params: json,
		subscription: Type.Optional(id),
		observeOrder: Type.Optional(positive),
	}),
	object({ ...correlation, type: Type.Literal("response"), result: json }),
	object({
		...correlation,
		type: Type.Literal("failure"),
		error: object({ code: id, source: role, retryable: Type.Boolean(), summary: id }),
	}),
	object({ ...header, ...stream, type: Type.Literal("event"), sequence: positive, event: eventSchema }),
	object({ ...header, ...stream, type: Type.Literal("ack"), sequence: positive }),
	object({ ...header, ...stream, type: Type.Literal("gap") }),
]);
export type Frame = Static<typeof envelope>;
export type RequestFrame = Extract<Frame, { type: "request" }>;
export type ReplyFrame = Extract<Frame, { type: "response" | "failure" }>;

export function validParams(method: DurableMethod, params: DurableJson) {
	if (method === "session.command") {
		if (!Value.Check(sessionCommand, params)) return false;
		if (params.kind === "appendEntry") return !!params.customType.trim();
		if (params.kind === "appendMessage") {
			const { record } = params;
			// 与持久化使用同一消息结构，额外收紧跨进程身份与时间戳范围。
			return (
				isConversationMessageRecord(record) &&
				Value.Check(ConversationDocumentCommandSchema, { type: "message.append", record }) &&
				[
					record.id,
					record.turnId,
					record.author.id,
					...(record.author.kind === "agent" && record.author.agentId !== undefined
						? [record.author.agentId]
						: []),
				].every((key) => Value.Check(id, key) && !!key.trim()) &&
				Number.isFinite(new Date(record.timestamp).getTime()) &&
				Number.isFinite(new Date(record.message.timestamp).getTime())
			);
		}
		return true;
	}
	if (method !== "question.ask" && method !== "question.present") return Value.Check(methods[method].params, params);
	return (
		Value.Check(questionRequest, params) &&
		params.questions.every(({ options }) => new Set(options.map(({ label }) => label.trim())).size === options.length)
	);
}

export function matchesDurableQuestionReply(
	questions: readonly {
		readonly question: string;
		readonly multiSelect?: boolean;
		readonly options: readonly { readonly label: string }[];
	}[],
	result: unknown,
) {
	if (!Value.Check(questionResult, result)) return false;
	const { cancelled, answers } = result;
	if (cancelled) return answers.length === 0;
	if (answers.length !== questions.length) return false;
	return answers.every(({ question, answers: values }, index) => {
		const item = questions[index];
		if (question !== item.question) return false;
		if (!item.multiSelect) return values.length === 1;
		// 桌面及配对手机都先按选择顺序提交标签，再可选附加一条“其他”文本。
		if (new Set(values.map((value) => value.trim())).size !== values.length) return false;
		return values.slice(0, -1).every((value) => item.options.some((option) => option.label === value));
	});
}

export function isDurableToolFrame(value: unknown): value is DurableReply<"tools.frame"> {
	return (
		Value.Check(toolFrame, value) &&
		Buffer.byteLength(JSON.stringify(value)) <= 16384 &&
		new Set(value.blocks.map((block) => block.id)).size === value.blocks.length &&
		value.blocks.every((block) => block.id.startsWith(`plugin.${block.owner}.`))
	);
}

export function validReply(method: DurableMethod, params: DurableJson, reply: DurableJson): boolean {
	if (method === "tools.frame" || method === "tools.project") return isDurableToolFrame(reply);
	if (method === "question.ask" || method === "question.present") {
		return Value.Check(questionRequest, params) && matchesDurableQuestionReply(params.questions, reply);
	}
	if (!Value.Check(methods[method].response, reply)) return false;
	if (
		typeof reply !== "object" ||
		!reply ||
		Array.isArray(reply) ||
		typeof params !== "object" ||
		!params ||
		Array.isArray(params)
	)
		return false;
	const fields: Record<string, DurableJson> = reply;
	for (const field of ["operationId", "interactionId", "sessionId", "reference"]) {
		if (Object.hasOwn(reply, field) && fields[field] !== params[field]) return false;
	}
	if (method === "control") {
		if (params.action !== "stop") return fields.checkpoint === undefined;
		return (
			fields.checkpoint !== undefined &&
			fields.accepted === (fields.checkpoint === "requested" || fields.checkpoint === "already_requested")
		);
	}
	if (method === "session.reconcile") {
		const { receipt } = reply as DurableReply<"session.reconcile">;
		return (
			!receipt?.toolName ||
			(Value.Check(digest, receipt.operationId) &&
				!receipt.acceptance &&
				receipt.output === undefined &&
				(receipt.status === "succeeded" || receipt.status === "failed"))
		);
	}
	if (method === "session.preview") {
		const { entries, page } = reply as DurableReply<"session.preview">;
		if (!Value.Check(methods[method].params, params)) return false;
		if (
			entries.length > params.tail ||
			!fitsHistoryPage(entries) ||
			!entries.every((row) => Value.Check(previewRow, row))
		)
			return false;
		if (!params.page) return page === undefined;
		if (!page || entries.length !== Math.min(params.tail, page.total)) return false;
		return params.page === true
			? page.offset === page.total - entries.length
			: page.offset === params.page.offset &&
					page.revision === params.page.revision &&
					page.offset <= page.total - params.tail;
	}
	if (method === "open") return fields.extensions === params.extensions && fields.ledger === params.ledger;
	if (method === "session.command" && (params.kind === "appendMessage" || params.kind === "appendEntry")) {
		if (Value.Check(historyBusy, fields.value)) return true;
		if (!Value.Check(historyResult.appendBranchSummary, fields.value)) return false;
		return (
			params.kind === "appendEntry" ||
			(isConversationMessageRecord(params.record) && fields.value.entryId === params.record.id)
		);
	}
	if (method === "session.extension") return fields.slot === params.slot;
	if (method === "session.command" && params.kind === "fork") return Value.Check(forkResult, fields.value);
	if (method === "session.command" && params.kind === "history") {
		if (!Value.Check(history, params.input)) return false;
		return Value.Check(historyBusy, fields.value) || Value.Check(historyResult[params.input.action], fields.value);
	}
	if (method === "turn.resource" || method === "turn.resolve")
		return Buffer.byteLength(JSON.stringify(reply)) <= 64 * 1024;
	if (method === "tools.bind" || method === "tools.acquire") {
		const { tools, progressive } = reply as DurableReply<"tools.bind">;
		if (progressive && (!tools.length || tools.some((tool) => tool.source !== tools[0].source))) return false;
		// 搜索入口由 Worker 提供，任何来源的物理工具都不能占用它。
		const names = new Set(tools.map((tool) => tool.name));
		return names.size === tools.length && !names.has("tool_search");
	}
	if (
		method === "command.output" ||
		method === "operation.present" ||
		method === "operation.inspect" ||
		method === "tools.invoke"
	)
		return typeof fields.output !== "string" || Buffer.byteLength(fields.output) <= 16 * 1024;
	if (method === "output.read") {
		const { cursor, limit } = params as DurableParams<"output.read">;
		const { next, data, eof } = reply as DurableReply<"output.read">;
		return next >= cursor && (eof || next > cursor) && next - cursor <= limit && Buffer.byteLength(data) <= limit;
	}
	return method !== "observe" || fields.mode === "snapshot" || params.after === fields.position;
}
