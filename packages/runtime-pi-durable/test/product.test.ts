import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type Api,
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	Type,
} from "@pi-square/ai";
import { RuntimeHost, RuntimeModel } from "@pi-square/runtime-core";
import {
	PassthroughContextStrategy,
	type RuntimeSnapshot,
	type RuntimeToolDefinition,
} from "@pi-square/runtime-core/kernel";
import { expect, it, onTestFinished } from "vitest";
import { controls, owner } from "../src/admission.js";
import {
	createDurableSessionBackend,
	type DurableControl,
	type DurableHostBinding,
	type DurableProduct,
	type DurableSessionInfo,
	listBoundDurableSessions,
	listDurableSessions,
	readBoundDurableHistoryWindow,
	readBoundDurablePendingOperations,
	readDurableHistory,
	readDurableHistoryWindow,
	verifyDurableFamilyBackup,
} from "../src/index.js";
import type { OperationKey } from "../src/operation.js";

const model: Model<Api> = {
	id: "model",
	name: "Fixed",
	provider: "fixture",
	api: "openai-responses",
	baseUrl: "https://test.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const sessionId = "product";
function answer(text: string, tool?: string, args: Record<string, unknown> = {}, tokens = 0) {
	const result = createAssistantMessageEventStream();
	const msg = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
	msg.stopReason = tool ? "toolUse" : "stop";
	msg.usage.totalTokens = tokens;
	msg.content.push(tool ? { type: "toolCall", name: tool, id: text, arguments: args } : { type: "text", text });
	result.push({ type: "done", reason: msg.stopReason, message: msg });
	return result;
}
async function create(
	reply: (n: number) => ReturnType<typeof answer>,
	snapshot: (id: string) => Partial<RuntimeSnapshot> = () => ({}),
	extra: Partial<DurableHostBinding> = {},
	key?: string,
	initialModel = model,
	restorePromptContext?: DurableProduct["restorePromptContext"],
) {
	const directory = await mkdtemp(join(import.meta.dirname, ".product-"));
	const calls: Context[] = [];
	const acquired: string[] = [];
	const released: string[] = [];
	let control!: DurableControl;
	const read: RuntimeToolDefinition = {
		name: "read",
		label: "Read",
		description: "Managed read",
		inputSchema: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "read once" }] };
		},
	};
	let family: { familyId: string; familyPath: string } | undefined;
	const config = {
		sessionBackend: createDurableSessionBackend({
			directory,
			forks: {
				allocate(source) {
					family = source;
					return { sessionId: "branch", path: join(directory, "branch") };
				},
				resolve(id, path) {
					return id === "branch" && path === join(directory, "branch") ? family : undefined;
				},
			},
			bind: async (request) => {
				const runtime = new RuntimeModel({
					initialModel,
					initialThinkingLevel: "off",
					catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
					credentials: { resolve: async () => "stub", refreshAuth: async () => undefined },
				});
				return {
					sessionId: request.sessionId!,
					cwd: directory,
					agentId: "product",
					revision: "r1",
					model: runtime,
					read,
					stream(_model, context) {
						calls.push(context);
						return reply(calls.length);
					},
					attachControl(port) {
						control = port;
					},
					product: {
						restorePromptContext,
						async acquire(context) {
							const id = context.operationId;
							acquired.push(id);
							return {
								modelBinding: await runtime.bind(context),
								compaction: { automatic: true, keepRecentTokens: 1 },
								authorizeOperation: async (tool) => tool.name === "render",
								takeContinuationKey: () => key,
								snapshot: {
									id,
									instructions: [],
									tools: new Map([["read", read]]),
									toolPolicy: { authorize: async () => true },
									contextProviders: [],
									contextStrategy: new PassthroughContextStrategy(),
									tokenBudget: 30000,
									reservedOutputTokens: 1000,
									observers: [],
									...snapshot(id),
								},
								async release() {
									released.push(id);
								},
							};
						},
					},
					async dispose() {},
					...extra,
				};
			},
		}),
	};
	let assembly!: Awaited<ReturnType<typeof config.sessionBackend.createAssembly>>;
	const host = new RuntimeHost({
		sessionBackend: {
			async createAssembly(request) {
				assembly = await config.sessionBackend.createAssembly(request);
				return assembly;
			},
		},
	});
	onTestFinished(async () => {
		await host.close();
		await rm(directory, { recursive: true, force: true });
	});
	const session = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox" });
	return {
		session,
		host,
		control,
		calls,
		acquired,
		released,
		directory,
		get assembly() {
			return assembly;
		},
	};
}

it("宿主异步队列按修订取回附件、重排、移除和清空原 ID，重开不再消费", async () => {
	const { host, session, control, directory, calls } = await create(() => answer("ok"));
	await control.change(0, { kind: "pause" });
	const attachment = { kind: "file" as const, path: join(directory, "draft") };
	for (const text of ["a", "b", "c", "d"])
		await session.prompt({
			text,
			messageId: text,
			attachments: [attachment],
			streamingBehavior: text === "b" ? "steer" : "followUp",
		});
	const { ids, revision } = control.read();
	const compact = await host.queueSessionContextCompactionAsync(sessionId);
	expect(await host.queueSessionContextCompactionAsync(sessionId)).toEqual(compact);
	await expect(host.removeQueuedMessageAsync(sessionId, ids[0], revision)).rejects.toThrow();
	await host.reorderQueuedMessagesAsync(sessionId, [ids[3], ids[3], "unknown", ids[2]]);
	expect(control.read().ids).toEqual([ids[3], ids[1], ids[2], ids[0], compact.id]);
	expect(await host.recallQueuedMessageAsync(sessionId, ids[0])).toMatchObject({
		id: ids[0],
		text: "a",
		attachments: [attachment],
	});
	expect(await host.removeQueuedMessageAsync(sessionId, ids[0])).toBe(false);
	expect(await host.removeQueuedMessageAsync(sessionId, ids[2])).toBe(true);
	expect(await host.recallQueuedMessageAsync(sessionId, compact.id!)).toBeNull();
	expect(await host.clearQueueAsync(sessionId)).toEqual({ steering: ["b"], followUp: ["d", "context.compact"] });
	expect(host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
	const sessionPath = session.sessionPath;
	await host.disposeSession(sessionId);
	const reopened = await host.createConversation({ sessionId, sessionPath, cwd: directory, executionMode: "sandbox" });
	expect(host.getQueueState(sessionId).entries).toEqual([]);
	await reopened.prompt({ text: "fresh" });
	expect(calls).toHaveLength(1);
});

it("无效的输入元数据不占用队列或消息 ID", async () => {
	const { session, control, host, calls } = await create(() => answer("ok"));
	await control.change(control.read().revision, { kind: "pause" });
	const invalid = JSON.parse(
		'{"messageId":"retry","text":"invalid","context":[{"type":"hint","modelVisible":true,"content":23}]}',
	);
	await expect(session.prompt(invalid)).rejects.toThrow(/metadata/);
	expect(control.read().ids).toEqual([]);
	await session.prompt({ messageId: "retry", text: "valid" });
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(1);
});

it.each([false, true])("产品提示缓存只使用当前帧的有效边界，覆盖指令=%s", async (override) => {
	let key: string | undefined;
	let sent: Context | undefined;
	const run = await create(
		() => answer("unexpected"),
		() => ({
			instructions: [{ id: "stable", content: "stable", priority: 0 }],
			modelCallFrameComposer: {
				async compose({ frame }) {
					return { ...frame, promptCacheKey: "test-cache" };
				},
			},
			...(override && {
				agentRunPreparer: {
					async prepare() {
						return { instructionOverride: [{ id: "new", content: "other", priority: 0 }] };
					},
				},
			}),
		}),
		{
			stream(_model, context, options) {
				key = options?.promptCacheKey;
				sent = context;
				return answer("ok");
			},
		},
	);
	await run.session.prompt("prompt");
	expect(key).toBe("test-cache");
	expect(sent?.systemPrompt).toBe(override ? "other" : "stable");
	expect(sent?.systemPromptStableLength).toBe(override ? undefined : 6);
	if (override) expect(sent?.promptCacheSystemPromptBlocks).toBeUndefined();
});

it("模型配置失败同样释放原产品租约", async () => {
	const run = await create(() => answer("unexpected"), undefined, undefined, undefined, { ...model, maxTokens: 0 });
	await expect(run.session.prompt({ text: "invalid" })).rejects.toThrow("Durable model or credential unavailable");
	expect(run.acquired).toHaveLength(1);
	expect(run.released).toEqual(run.acquired);
	expect(run.calls).toHaveLength(0);
});

it("显式继续按原输入恢复静态上下文，不再次触发输入与运行准备，换版时不发请求", async () => {
	const prepared: string[] = [];
	let version = "v1";
	const { host, session, calls } = await create(
		(n) => (n === 1 ? createAssistantMessageEventStream() : answer("done")),
		() => ({
			id: version,
			inputRequestPreparer: {
				async prepare(request) {
					prepared.push(request.displayText);
					return {
						action: "continue",
						input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
					};
				},
			},
			agentRunPreparer: {
				async prepare() {
					prepared.push("run");
					return undefined;
				},
			},
		}),
		{},
		undefined,
		model,
		(request) => [{ type: "static", content: `${request.messageId}:${request.promptRef?.name}`, modelVisible: true }],
	);
	const initial = session.prompt({
		messageId: "original",
		text: "question",
		promptRef: { kind: "skill", name: "pinned" },
	});
	await expect.poll(() => calls.length).toBe(1);
	await host.abort(sessionId);
	await initial;
	version = "v2";
	await expect(host.retry(sessionId)).rejects.toThrow();
	expect(calls).toHaveLength(1);
	version = "v1";
	await host.retry(sessionId);
	expect(calls[1].messages).toMatchObject([
		{ role: "user", content: "original:pinned" },
		{ role: "user", content: [{ text: "question" }] },
	]);
	expect(prepared).toEqual(["question", "run"]);
	expect(session.readMessages().filter((m) => m.role === "user")).toHaveLength(1);
});

it("暂停时独立继续失败轮，不提前交付后续消息", async () => {
	const run = await create((n) => (n === 1 ? createAssistantMessageEventStream() : answer(`reply ${n}`)));
	const { host, session, control, calls } = run;
	const first = session.prompt({ text: "interrupted" });
	await expect.poll(() => calls.length).toBe(1);
	await host.abort(sessionId);
	await first;
	await control.change(control.read().revision, { kind: "pause" });
	await session.prompt({ text: "later", streamingBehavior: "followUp" });
	const { ids } = control.read();
	expect(ids).toHaveLength(1);
	await host.continue(sessionId);
	expect(control.read().ids).toEqual(ids);
	expect(JSON.stringify(calls[1].messages)).not.toContain("later");
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(3);
	expect(JSON.stringify(calls[2].messages)).toContain("later");
});

const render: RuntimeToolDefinition = {
	name: "render",
	description: "Render",
	label: "Render",
	inputSchema: Type.Object({}),
	async execute() {
		throw new Error("Unexpected unmanaged call");
	},
};
it.each([true, false])("受管操作取消是否同时停止当前轮次取决于产品指示：%s", async (stopTurn) => {
	const run = await create(
		(n) => (n === 1 ? answer("stop", "render") : answer("done")),
		() => ({ tools: new Map([[render.name, render]]) }),
		{
			operations: {
				subject: "user",
				tools: [
					{
						name: render.name,
						description: render.description,
						target: "v1",
						parameters: render.inputSchema,
						stopTurnOnCancel: stopTurn,
					},
				],
				async start({ operationId }) {
					return { operationId, status: "cancelled" };
				},
				async get() {
					throw new Error("Unexpected recovery");
				},
				async cancel() {
					throw new Error("Already stopped");
				},
			},
		},
	);
	expect((await run.session.prompt({ text: "run" })).status).toBe(stopTurn ? "cancelled" : "completed");
	expect(run.calls).toHaveLength(stopTurn ? 1 : 2);
	expect(run.session.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", toolName: "render", isError: true }),
	);
});

it("未加载的同名占位工具不授权受管物理操作", async () => {
	let starts = 0;
	const run = await create(
		(n) => (n === 1 ? answer("operation", "render") : answer("done")),
		() => ({
			modelCallFrameComposer: {
				async compose({ frame }) {
					return { ...frame, unlistedTools: new Map([["render", render]]) };
				},
			},
		}),
		{
			operations: {
				subject: "user",
				tools: [{ name: "render", description: "Render", target: "v1", parameters: render.inputSchema }],
				async start({ operationId }) {
					starts++;
					return { operationId, status: "succeeded" };
				},
				async get() {
					throw new Error("Not issued");
				},
				async cancel() {
					throw new Error("Not issued");
				},
			},
		},
	);
	await run.session.prompt({ text: "test" });
	expect(starts).toBe(0);
	expect(JSON.stringify(run.calls[1].messages)).toContain("tool_not_loaded");
});

it("子支不能沿用父支操作端口，也不能拿父支已结算任务解除本支阻断", async () => {
	let issued!: OperationKey;
	let corrupt!: () => Promise<void>;
	const operations = {
		subject: "user",
		sessionId,
		tools: [{ name: "render", description: "Render", target: "v1", parameters: render.inputSchema }],
		async start(key: OperationKey) {
			issued = { ...key };
			return { operationId: key.operationId, status: "succeeded", output: "parent" };
		},
		async get() {
			throw new Error("Wrong operation query");
		},
		async cancel() {
			throw new Error("Wrong cancellation");
		},
	};
	const { host, session, calls, directory } = await create(
		(n) => (n === 1 ? answer("one", "render") : answer("done")),
		() => ({ tools: new Map([[render.name, render]]) }),
		{
			operations,
			attachSession(current) {
				corrupt = () =>
					current.root.commit(async (tx) => {
						const parent = await tx.doc(owner, current.root.id);
						(await tx.doc(controls, parent.forks![0].id)).operations = [issued];
					}, ctx);
			},
		},
	);
	await session.prompt("parent");
	const fork = await host.forkSession(sessionId, session.readDocument().entries[0].id);
	await corrupt();
	const familyPath = session.sessionPath!;
	await host.disposeSession(sessionId);
	const open = () =>
		host.createConversation({
			sessionId: "branch",
			cwd: directory,
			executionMode: "sandbox",
			sessionPath: fork.path,
		});
	await expect(open()).rejects.toThrow(/independent resource/);
	operations.sessionId = "branch";
	await expect(open()).rejects.toThrow(/operation owner/);
	const binding = {
		cwd: directory,
		agentId: "product",
		revision: "r1",
		subject: "user",
		forks: { resolve: () => ({ familyId: sessionId, familyPath }) },
	};
	await expect(readBoundDurablePendingOperations(directory, "branch", fork.path, binding)).rejects.toThrow(
		/operation owner/,
	);
	expect(calls).toHaveLength(2);
});

it("分叉必须核实原支全部受理记录，不能靠删除消息或在核账期间追加提交绕过", async () => {
	let issued!: OperationKey;
	let settled = false;
	let change: (() => Promise<void>) | undefined;
	const run = await create(
		(n) => (n === 2 ? answer("job", "render") : answer("done")),
		() => ({ tools: new Map([[render.name, render]]) }),
		{
			historyTree: true,
			operations: {
				subject: "user",
				sessionId,
				tools: [
					{
						name: render.name,
						description: render.description,
						target: "job",
						parameters: render.inputSchema,
						acceptanceOnly: true,
					},
				],
				async start(key) {
					issued = key;
					return { operationId: key.operationId, status: "succeeded", output: "ticket" };
				},
				async get() {
					throw new Error("Unexpected replay");
				},
				async cancel() {
					throw new Error("Unexpected cancellation");
				},
				async isSettled(key: OperationKey) {
					expect(key).toEqual(issued);
					await change?.();
					return settled;
				},
			},
		},
	);
	const { session, host } = run;
	await session.prompt("before");
	const origin = session.readDocument().entries[0].id;
	await session.prompt("launch");
	const job = session.readDocument().entries[2].id;
	await session.navigateForEdit(job);
	await session.deleteMessage(job);
	// 把操作推到第二页，不能只取最新一批或只查当前可见树。
	for (let i = 0; i < 65; i++) await host.renameSessionById(sessionId, `name-${i}`);
	expect(JSON.stringify(session.readMessages())).not.toContain("ticket");
	const fork = () => host.forkSession(sessionId, origin);
	await expect(fork()).rejects.toThrow(/unconfirmed/i);
	settled = true;
	change = () => host.renameSessionById(sessionId, "changed");
	await expect(fork()).rejects.toThrow(/changed/i);
	change = undefined;
	expect((await fork()).text).toBe("before");
	expect(run.calls).toHaveLength(3);
});

it("受理票据送达前中止只允许凭原键对账，不写成功历史也不重发", async () => {
	let issued!: OperationKey;
	let accept!: () => void;
	const pending = new Promise<void>((resolve) => {
		accept = resolve;
	});
	let started!: () => void;
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	let count = 0;
	let settled = false;
	const result = () => ({ operationId: issued.operationId, status: "succeeded", output: "accepted" });
	const run = await create(
		() => answer("call", "render"),
		() => ({ tools: new Map([["render", render]]) }),
		{
			operations: {
				subject: "user",
				tools: [
					{
						name: "render",
						description: "Render",
						target: "job",
						parameters: render.inputSchema,
						acceptanceOnly: true,
					},
				],
				async start(key) {
					count++;
					issued = key;
					started();
					await pending;
					return result();
				},
				async get() {
					return result();
				},
				async isSettled(key) {
					expect(key).toEqual(issued);
					return settled;
				},
				async cancel() {
					accept();
					return result();
				},
			},
		},
	);
	const prompt = run.session.prompt({ text: "request" });
	await ready;
	await run.host.abort(sessionId);
	expect((await prompt)?.status).toBe("cancelled");
	const receipt = await run.control.reconcile();
	expect(receipt).toMatchObject({
		...result(),
		acceptance: { callId: "call", taskId: issued.taskId, digest: issued.digest },
	});
	await expect(run.session.prompt({ text: "another" })).rejects.toThrow(/operation_unconfirmed/);
	const before = run.session.readHistory();
	await expect(run.control.reconcile(receipt)).rejects.toThrow(/unconfirmed/i);
	await expect(run.control.reconcile()).resolves.toEqual(receipt);
	settled = true;
	await run.control.reconcile(receipt);
	expect(run.session.readHistory()).toEqual(before);
	expect(await run.control.reconcile()).toBeUndefined();
	expect(count).toBe(1);
});

it("同批中断操作须逐项确认原终态，最后一项核销也不自动消费队列", async () => {
	const started: OperationKey[] = [];
	let ready!: () => void;
	const issued = new Promise<void>((resolve) => {
		ready = resolve;
	});
	let release!: () => void;
	const delayed = new Promise<void>((resolve) => {
		release = resolve;
	});
	const result = ({ operationId, callId }: OperationKey) => ({
		operationId,
		status: callId === "a" ? "succeeded" : "failed",
		output: "host-only",
	});
	const run = await create(
		(n) => {
			if (n !== 1) return answer("done");
			const stream = createAssistantMessageEventStream();
			const message = createAssistantMessage(
				{ api: model.api, provider: model.provider, model: model.id },
				{ stopReason: "toolUse" },
			);
			for (const id of ["a", "b"]) message.content.push({ type: "toolCall", name: "render", id, arguments: {} });
			stream.push({ type: "done", reason: "toolUse", message });
			return stream;
		},
		() => ({ tools: new Map([[render.name, { ...render, supportsParallelToolCalls: true }]]) }),
		{
			operations: {
				subject: "user",
				tools: [
					{
						name: render.name,
						description: render.description,
						target: "v1",
						parameters: render.inputSchema,
						supportsParallelToolCalls: true,
						reconcileOnAbort: true,
					},
				],
				async start(key) {
					started.push(key);
					if (started.length === 2) ready();
					await delayed;
					return result(key);
				},
				async get(key) {
					return result(key);
				},
				async cancel(key) {
					release();
					return result(key);
				},
			},
		},
	);
	const { session, host, control, calls } = run;
	const waiting = session.prompt({ text: "batch" });
	await issued;
	await control.change(control.read().revision, { kind: "pause" });
	expect(await session.prompt({ text: "queued later", streamingBehavior: "followUp" })).toMatchObject({
		status: "queued",
	});
	await host.abort(sessionId);
	expect((await waiting)?.status).toBe("cancelled");
	const before = session.readHistory();
	const first = await control.reconcile();
	const next = started.find((key) => key.operationId !== first?.operationId)!;
	expect(first).toEqual({
		operationId: started.find((key) => key !== next)!.operationId,
		status: next.callId === "a" ? "failed" : "succeeded",
		toolName: "render",
	});
	await expect(control.reconcile({ ...first!, status: result(next).status })).rejects.toThrow(/Unverified/);
	await control.reconcile(first);
	await expect(host.resumeQueue(sessionId)).rejects.toThrow(/operation_unconfirmed/);
	await expect(control.reconcile(first)).rejects.toThrow(/Unverified/);
	const second = await control.reconcile();
	expect(second).toEqual({ operationId: next.operationId, status: result(next).status, toolName: "render" });
	await control.reconcile(second);
	expect(control.read().ids).toHaveLength(1);
	expect(calls).toHaveLength(1);
	expect(session.readHistory()).toEqual(before);
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(2);
	expect(JSON.stringify(calls[1].messages)).toContain("queued later");
	expect(JSON.stringify(calls[1].messages)).not.toContain("host-only");
	expect(started).toHaveLength(2);
});

it("挂起后强停不等于物理取消，关闭重开必须先对账，不能借 continue 换键执行", async () => {
	let starts = 0;
	let cancels = 0;
	let port!: DurableControl;
	let parked!: () => void;
	const ready = new Promise<void>((resolve) => {
		parked = resolve;
	});
	let status = "running";
	const run = await create(
		() => answer("call", "render"),
		() => ({ tools: new Map([["render", render]]) }),
		{
			attachControl: (control) => {
				port = control;
			},
			operations: {
				subject: "user",
				tools: [{ name: "render", description: "Render", target: "v1", parameters: render.inputSchema }],
				async start({ operationId }) {
					starts++;
					return { operationId, status };
				},
				async get({ operationId }) {
					return { operationId, status };
				},
				async cancel({ operationId }) {
					cancels++;
					return { operationId, status };
				},
				wait: async (_key, signal) => {
					parked();
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				},
			},
		},
	);
	const { host, session, directory } = run;
	const prompt = session.prompt({ text: "only once" });
	await ready;
	await host.abort(sessionId);
	expect((await prompt)?.status).toBe("cancelled");
	const sessionPath = session.sessionPath!;
	const inspect = (subject = "user") =>
		readBoundDurablePendingOperations(directory, sessionId, sessionPath, {
			cwd: directory,
			agentId: "product",
			revision: "r1",
			subject,
		});
	await expect(inspect()).rejects.toThrow(/writer/);
	await host.disposeSession(sessionId);
	const original = await readFile(sessionPath);
	await expect(inspect("other")).rejects.toThrow(/operation owner/);
	const blocked = await inspect();
	expect(await readFile(sessionPath)).toEqual(original);
	const reopened = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox", sessionPath });
	await expect(host.continue(sessionId)).rejects.toThrow(/blocked/);
	const pending = await port.reconcile();
	expect(pending?.status).toBe("running");
	expect(blocked).toEqual({ count: 1, references: [pending!.operationId.slice(0, 12)] });
	await expect(port.reconcile(pending)).rejects.toThrow(/Unverified/);
	status = "succeeded";
	const final = await port.reconcile();
	expect(final).toEqual({ ...pending, status });
	await expect(reopened.prompt({ text: "try again" })).rejects.toThrow(/operation_unconfirmed/);
	const history = reopened.readHistory();
	await port.reconcile(final);
	expect(reopened.readHistory()).toEqual(history);
	expect(await port.reconcile()).toBeUndefined();
	await host.disposeSession(sessionId);
	await expect(inspect()).resolves.toEqual({ count: 0, references: [] });
	expect({ starts, cancels, models: run.calls.length }).toEqual({ starts: 1, cancels: 1, models: 1 });
});

it("并行工具逆序落盘后在检查点停止，Fork 必须保留整批工具结果", async () => {
	let resume!: () => void;
	const pending = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const read: RuntimeToolDefinition = {
		...render,
		name: "read",
		supportsParallelToolCalls: true,
		async execute({ toolCallId }) {
			if (toolCallId === "slow") await pending;
			return { content: [{ type: "text", text: toolCallId }] };
		},
	};
	const run = await create(
		() => {
			const stream = createAssistantMessageEventStream();
			const message = createAssistantMessage(
				{ api: model.api, provider: model.provider, model: model.id },
				{ stopReason: "toolUse" },
			);
			for (const id of ["slow", "fast"]) message.content.push({ type: "toolCall", name: "read", id, arguments: {} });
			stream.push({ type: "done", reason: "toolUse", message });
			return stream;
		},
		() => ({ tools: new Map([["read", read]]) }),
	);
	const { host, session, directory } = run;
	const order: string[] = [];
	session.subscribe((event) => {
		if (event.type === "tool.end") {
			order.push(event.toolCallId);
			if (event.toolCallId === "fast") {
				host.requestStopAtCheckpoint(sessionId, run.acquired[0]);
				resume();
			}
		}
	});
	expect(await session.prompt({ text: "batch" })).toMatchObject({ status: "cancelled" });
	expect(order).toEqual(["fast", "slow"]);
	const { path } = await host.forkSession(sessionId, session.readDocument().entries[0].id);
	await host.disposeSession(sessionId);
	const branch = await host.createConversation({
		sessionId: "branch",
		cwd: directory,
		executionMode: "sandbox",
		sessionPath: path,
	});
	expect(
		branch
			.readHistory()
			.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message.toolCallId] : [])),
	).toEqual(["slow", "fast"]);
	expect(run.calls).toHaveLength(1);
});

it("持锁 assembly 同步提供整族只读目录，Fork 后更新，关闭失效，根与分支重开可重建", async () => {
	const run = await create((n) => answer(`reply ${n}`));
	const { host, session, directory } = run;
	const rootRows: () => readonly DurableSessionInfo[] = run.assembly.familyRows;
	const root = session.sessionPath!;
	const created = rootRows();
	expect(created).toMatchObject([{ id: sessionId, path: root, familyId: sessionId, familyPath: root, revision: 0 }]);
	expect(Object.isFrozen(created)).toBe(true);
	expect(Object.isFrozen(created[0])).toBe(true);
	await host.renameSessionById(sessionId, "root name");
	await session.prompt({ text: "first" });
	const entry = session.readDocument().entries[0];
	const current = rootRows()[0];
	expect(current).toMatchObject({
		name: "root name",
		firstMessage: "first",
		lastMessagePreview: "reply 1",
		revision: session.readDocument().revision,
	});
	expect(created[0].firstMessage).toBe("");
	const forking = run.assembly.historyController.forkSession(entry.id);
	expect(rootRows).toThrow(/pending fork/);
	const { path } = await forking;
	const rows = rootRows();
	expect(rows).toMatchObject([
		current,
		{ id: "branch", path, familyId: sessionId, familyPath: root, parentSessionPath: root, revision: 0 },
	]);
	expect(rows[1].conversationId).not.toBe(current.conversationId);
	await expect(host.forkSession(sessionId, entry.id)).rejects.toThrow(/Invalid Durable fork route/);
	expect(rootRows()).toEqual(rows);
	await host.disposeSession(sessionId);
	expect(rootRows).toThrow(/closed/);
	const open = (id: string, sessionPath: string) =>
		host.createConversation({ sessionId: id, cwd: directory, executionMode: "sandbox", sessionPath });
	const ownership = await listDurableSessions(directory, { ownershipOnly: true });
	expect(ownership).toHaveLength(2);
	expect(rows[1]).toStrictEqual(ownership.find((row) => row.id === "branch"));
	const branch = await open("branch", path);
	const branchRows = run.assembly.familyRows;
	expect(branchRows()[0]).toStrictEqual(ownership.find((row) => row.id === sessionId));
	expect(branchRows()[1]).toMatchObject({
		id: "branch",
		path,
		firstMessage: "first",
		revision: branch.readDocument().revision,
	});
	await branch.prompt({ text: "second" });
	const updated = branchRows()[1];
	expect(updated.lastMessagePreview).toBe("reply 2");
	await host.disposeSession("branch");
	expect(branchRows).toThrow(/closed/);
	expect((await listDurableSessions(directory)).find((row) => row.id === "branch")).toEqual(updated);
	const selected = await listBoundDurableSessions(
		directory,
		{ cwd: directory, agentId: "product", revision: "r1" },
		{ previewRootIds: [sessionId, "branch"] },
	);
	expect(selected.find((row) => row.id === sessionId)).toMatchObject({ firstMessage: "first", bound: true });
	expect(selected.find((row) => row.id === "branch")).toEqual({ ...rows[1], bound: true });
	expect(
		await listBoundDurableSessions(
			directory,
			{ cwd: directory, agentId: "product", revision: "r1" },
			{ previewRootIds: () => true },
		),
	).toEqual(selected);
	await open(sessionId, root);
	expect(run.assembly.familyRows()).toEqual(rows);
	expect(rootRows).toThrow(/closed/);
	expect(run.calls).toHaveLength(2);
});

it("RuntimeHost 按用户回合 Fork，共用排他写者，父支后续和子支续问互不串线", async () => {
	const { host, session, directory, calls } = await create((n) => answer(`reply ${n}`));
	await session.prompt({ text: "seed", messageId: "seed" });
	const rootPath = session.sessionPath!;
	const entry = session.readDocument().entries[0];
	await session.prompt({ text: "root only" });
	const occupied = join(directory, "branch");
	await writeFile(occupied, "owned", { flag: "wx" });
	await expect(host.forkSession(sessionId, entry.id)).rejects.toThrow(/Conflicting Durable fork path/);
	expect(await readFile(occupied, "utf8")).toBe("owned");
	await rm(occupied);
	const fork = await host.forkSession(sessionId, entry.id);
	expect(fork.text).toBe("seed");
	const open = (id: string, path: string) =>
		host.createConversation({ sessionId: id, cwd: directory, executionMode: "sandbox", sessionPath: path });
	await expect(open("branch", fork.path)).rejects.toThrow(/writer/);
	await host.disposeSession(sessionId);
	const branch = await open("branch", fork.path);
	expect(branch.readHistory()).toHaveLength(2);
	await expect(branch.prompt({ text: "different", messageId: "seed" })).rejects.toThrow(/inherited/i);
	expect(calls).toHaveLength(2);
	await branch.prompt({ text: "branch only", messageId: "q" });
	expect(JSON.stringify(calls.at(-1))).not.toContain("root only");
	const history = branch.readHistory();
	await host.disposeSession("branch");
	const directoryRows = await listDurableSessions(directory);
	expect(directoryRows).toHaveLength(2);
	const reports: unknown[] = [];
	const degrade = { maxBytes: 1, onUnavailable: (report: unknown) => reports.push(report) };
	const identities = await listDurableSessions(directory, degrade);
	expect(identities.map((row) => row.id).sort()).toEqual(["branch", sessionId]);
	expect(identities.every((row) => row.familyPath === rootPath && row.revision === 0)).toBe(true);
	expect(reports).toEqual([{ familyPath: rootPath, reason: "capacity" }]);
	const child = directoryRows.find((row) => row.id === "branch");
	expect(child).toMatchObject({
		path: fork.path,
		familyId: sessionId,
		familyPath: rootPath,
		parentSessionPath: rootPath,
	});
	expect(await verifyDurableFamilyBackup(directory, sessionId, rootPath)).toEqual(directoryRows);
	const route = { resolve: () => child };
	const preview = await readDurableHistoryWindow(directory, "branch", fork.path, {
		forks: route,
		query: "branch only",
	});
	expect(preview.entries).toEqual([history[2]]);
	const binding = { cwd: directory, agentId: "product", revision: "r1" };
	const branchOptions = { forks: route, query: "branch only" };
	const grant = { ...binding, forks: route };
	expect(
		(await readBoundDurableHistoryWindow(directory, "branch", fork.path, grant, { tail: true, limit: 1 })).entries,
	).toEqual(history.slice(-1));
	await expect(
		readBoundDurableHistoryWindow(directory, "branch", fork.path, { ...grant, revision: "wrong" }),
	).rejects.toThrow(/binding mismatch/);
	const authorized = await listBoundDurableSessions(directory, grant, { previewRootIds: [sessionId] });
	expect(await listBoundDurableSessions(directory, grant, { previewRootIds: (id) => id === sessionId })).toEqual(
		authorized,
	);
	expect(authorized.find((row) => row.id === "branch")).toMatchObject({ firstMessage: "seed", bound: true });
	await expect(readBoundDurableHistoryWindow(directory, "branch", fork.path, binding, branchOptions)).rejects.toThrow(
		/fork/i,
	);
	await expect(readBoundDurableHistoryWindow(directory, "branch", fork.path, binding)).rejects.toThrow(/Unowned/);
	const rootWindow = await readBoundDurableHistoryWindow(directory, sessionId, rootPath, binding, {
		query: "branch only",
	});
	expect(rootWindow.total).toBe(0);
	await expect(readDurableHistory(directory, "branch", fork.path, route)).resolves.toEqual(history);
	await expect(readDurableHistory(directory, "other", fork.path, route)).rejects.toThrow(/fork/);
	await expect(readDurableHistory(directory, "branch", rootPath, route)).rejects.toThrow(/fork/);
	await expect(readDurableHistory(directory, sessionId, rootPath, route)).rejects.toThrow(/fork/);
	const original = await open(sessionId, rootPath);
	expect(JSON.stringify(original.readHistory())).not.toContain("branch only");
	await host.disposeSession(sessionId);
	const reopened = await open("branch", fork.path);
	expect(reopened.readHistory()).toEqual(history);
	expect(host.getState("branch")).toMatchObject({ parentSessionPath: rootPath, parentEntryId: entry.id });
	await reopened.prompt({ text: "branch only", messageId: "q" });
	await host.disposeSession("branch");
	await writeFile(fork.path, "other owner", { flag: "wx" });
	await expect(listDurableSessions(directory)).rejects.toThrow(/Conflicting Durable fork path/);
	await expect(listDurableSessions(directory, degrade)).rejects.toThrow(/Conflicting Durable fork path/);
	await expect(readDurableHistory(directory, "branch", fork.path, route)).rejects.toThrow(/Conflicting/);
	expect(await readFile(fork.path, "utf8")).toBe("other owner");
	await rm(fork.path);
	// 第二个合法根与前一个族的分支同 ID；即使预览过大也不能选择任意一方。
	await host.createConversation({ sessionId: "branch", cwd: directory, executionMode: "sandbox" });
	await host.disposeSession("branch");
	await expect(listDurableSessions(directory, degrade)).rejects.toThrow(/Conflicting Durable session ownership/);
	expect(calls).toHaveLength(3);
});

it.each([false, true])("编辑后 Fork 只保留所选回合的逻辑前缀和压缩边界（取旧支 %s）", async (original) => {
	const run = await create(
		(n) => answer(`answer-${n}`, undefined, {}, 100 + n),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					return { summary: "selected-summary", tokensBefore: 10 };
				},
			},
		}),
		{ historyTree: true },
	);
	const { host, session, calls, directory } = run;
	const root = session.sessionPath!;
	await session.prompt("common");
	const common = session.readDocument().entries[0].id;
	await session.prompt({ text: "old-version", messageId: "old-id" });
	const old = session.readDocument().entries.at(-2)!.id;
	await session.prompt("old-later");
	await session.navigateForEdit(old);
	await session.setLabel(old, "other-branch-label");
	await session.prompt({ text: "new-version", messageId: "new-id" });
	const replacement = session.readDocument().entries.at(-2)!.id;
	await session.compact();
	await session.prompt("new-later");
	const later = session.readDocument().entries.at(-2)!.id;
	await session.deleteMessage(common);
	await host.renameSessionById(sessionId, "late-parent-title");
	for (let i = 0; i < 70; i++) await session.appendMetadataEntry("parent-only", i);
	const before = session.readDocument();
	const selected = original ? old : replacement;
	const excluded = original ? replacement : old;
	const { path, text } = await host.forkSession(sessionId, selected);
	expect(text).toBe(original ? "old-version" : "new-version");
	expect(session.readDocument()).toEqual(before);
	await session.prompt("parent-after");
	const parentView = session.readDocument();
	const reader = run.assembly.readInactiveDocument!;
	await expect(reader("unknown")).rejects.toThrow(/preview member/);
	await expect(reader(sessionId)).rejects.toThrow(/Inactive branch/);
	await writeFile(path, "occupied", { flag: "wx" });
	await expect(reader("branch")).rejects.toThrow(/Conflicting Durable fork path/);
	await rm(path);
	const online = await reader("branch");
	expect(session.readDocument()).toEqual(parentView);
	await host.disposeSession(sessionId);
	await expect(reader("branch")).rejects.toThrow(/closed/);
	const route = { resolve: () => ({ familyId: sessionId, familyPath: root }) };
	const preview = await readDurableHistoryWindow(directory, "branch", path, { forks: route });
	expect(preview.entries).toContainEqual(
		expect.objectContaining({ entryId: selected, branch: { siblings: [selected], index: 0 } }),
	);
	expect(JSON.stringify(preview)).not.toMatch(/common|old-later|new-later|parent-after|parent-only/);
	expect(preview.entries.some((row) => row.type === "compaction")).toBe(!original);
	const open = () =>
		host.createConversation({ sessionId: "branch", sessionPath: path, cwd: directory, executionMode: "sandbox" });
	const child = await open();
	expect(child.readHistory()).toEqual(preview.entries);
	expect(child.readDocument()).toEqual(online);
	expect(child.readDocument().identity.parentEntryId).toBe(selected);
	expect(JSON.stringify(child.readDocument())).not.toMatch(/other-branch-label|parent-only|late-parent-title/);
	await expect(child.prompt({ text: "collision", messageId: original ? "old-id" : "new-id" })).rejects.toThrow(
		/inherited/i,
	);
	for (const id of [common, excluded, later]) await expect(child.switchBranch(id)).rejects.toThrow();
	await child.prompt({ text: "child-only", messageId: original ? "new-id" : "old-id" });
	const frame = JSON.stringify(calls.at(-1)?.messages);
	expect(frame).toContain(original ? "old-version" : "selected-summary");
	expect(frame).not.toMatch(original ? /new-version|selected-summary/ : /old-version/);
	expect(frame).not.toMatch(/common|old-later|new-later|parent-after/);
	await child.navigateForEdit(selected);
	await child.prompt("child-edited");
	expect(JSON.stringify(calls.at(-1)?.messages)).not.toMatch(
		/old-version|new-version|selected-summary|child-only|parent-after/,
	);
	const edited = child.readHistory();
	await host.disposeSession("branch");
	expect(await readDurableHistory(directory, "branch", path, route)).toEqual(edited);
	const restored = await open();
	expect(restored.readHistory()).toEqual(edited);
	await restored.switchBranch(selected);
	await restored.prompt("child-again");
	expect(JSON.stringify(calls.at(-1)?.messages)).toContain("child-only");
	expect(JSON.stringify(calls.at(-1)?.messages)).not.toMatch(/child-edited|parent-after|common|old-later|new-later/);
	expect(calls).toHaveLength(9);
	await restored.dispose();
	expect(await verifyDurableFamilyBackup(directory, sessionId, root)).toEqual(await listDurableSessions(directory));
});

it("子支首次压缩只计所选回合用量，不计父支后续帧", async () => {
	const { session, host, directory } = await create(
		(n) => answer(`answer-${n}`, undefined, {}, 100 + n),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					return { summary: "compact", tokensBefore: 0 };
				},
			},
		}),
		{ historyTree: true },
	);
	await session.prompt("original");
	const id = session.readDocument().entries[0].id;
	await session.navigateForEdit(id);
	await session.prompt("another-version");
	const { path } = await host.forkSession(sessionId, id);
	await session.dispose();
	const child = await host.createConversation({
		sessionId: "branch",
		sessionPath: path,
		cwd: directory,
		executionMode: "sandbox",
	});
	await child.compact();
	expect(child.readDocument().entries.at(-1)).toMatchObject({ type: "compaction", tokensBefore: 101 });
});

it("Fork 不重新执行继承的目标启动，子支改树后重开也不能复用继承键", async () => {
	const run = await create(() => answer("done"), undefined, {
		historyTree: true,
		internalInput: { resolve: async () => ({ source: "goal", id: "goal-start", text: "internal kickoff" }) },
	});
	const { host, session, directory, calls } = run;
	await run.assembly.startInternalInput!();
	await expect.poll(() => session.readMessages().length).toBe(1);
	await session.prompt({ text: "keep", messageId: "user-start" });
	const target = session.readDocument().entries.at(-2)!.id;
	await session.prompt("omit");
	await session.navigateForEdit(session.readDocument().entries.at(-2)!.id);
	const { path } = await host.forkSession(sessionId, target);
	await host.disposeSession(sessionId);
	const open = () =>
		host.createConversation({ sessionId: "branch", sessionPath: path, cwd: directory, executionMode: "sandbox" });
	const child = await open();
	await expect(run.assembly.startInternalInput!()).rejects.toThrow(/inherited/i);
	await child.deleteMessage(target);
	await child.dispose();
	const restored = await open();
	await expect(restored.prompt({ text: "collision", messageId: "user-start" })).rejects.toThrow(/inherited/i);
	expect(calls).toHaveLength(3);
});

it.each(["missing", "wrong-user", "wrong-marker"])(
	"改树 Fork 的切点 %s 时不能读出父支后缀或执行模型",
	async (fault) => {
		let corrupt!: () => Promise<void>;
		const { session, host, calls, directory } = await create(() => answer("done"), undefined, {
			historyTree: true,
			attachSession(current) {
				corrupt = () =>
					current.root.commit(async (tx) => {
						const parent = await tx.doc(owner, current.root.id);
						const branch = await tx.doc(owner, parent.forks![0].id);
						if (fault === "missing") delete branch.forkPoint;
						else if (fault === "wrong-user")
							branch.forkPoint!.entryId = current.projection.document.entries.at(-2)!.id;
						else branch.forkPoint!.marker = (await tx.latestEntryId(current.root.id))!;
					}, ctx);
			},
		});
		await session.prompt("first");
		const first = session.readDocument().entries[0].id;
		await session.prompt("later");
		const later = session.readDocument().entries.at(-2)!.id;
		await session.navigateForEdit(later);
		await session.prompt("private-parent-tail");
		const { path } = await host.forkSession(sessionId, first);
		await corrupt();
		const familyPath = session.sessionPath!;
		await host.disposeSession(sessionId);
		const route = { resolve: () => ({ familyId: sessionId, familyPath }) };
		await expect(readDurableHistory(directory, "branch", path, route)).rejects.toThrow(/fork|history/i);
		await expect(
			host.createConversation({ sessionId: "branch", sessionPath: path, cwd: directory, executionMode: "sandbox" }),
		).rejects.toThrow(/fork|history/i);
		expect(calls).toHaveLength(3);
	},
);

it("同轮多帧绑定一次，先物化提示再执行扩展，续跑和裁剪不污染用户历史", async () => {
	const order: string[] = [];
	let yields = 0;
	const run = await create(
		(n) => (n === 1 ? answer("one", "read") : answer(`reply ${n}`)),
		(id) => ({
			modelCallFrameComposer: {
				async compose({ frame, turnId }) {
					order.push(`frame:${turnId}`);
					return { ...frame, instructions: [{ id: "p", priority: 1, content: "bound" }] };
				},
			},
			agentRunPreparer: {
				async prepare({ resolveSystemPrompt }) {
					order.push(`prepare:${await resolveSystemPrompt()}`);
					return undefined;
				},
			},
			continuationPolicy: {
				async collect() {
					yields++;
					return yields === 1 ? [{ role: "user", content: `todo ${id}`, timestamp: 1 }] : [];
				},
			},
		}),
	);
	const input = {
		text: "first",
		messageId: "A",
		context: [{ type: "hint", modelVisible: true, display: false, content: "hidden" }],
	};
	const result = await run.session.prompt(input);
	expect(result).toMatchObject({ status: "completed" });
	expect(run.acquired).toEqual([result?.turnId]);
	expect(run.released).toEqual(run.acquired);
	expect(order).toEqual([
		`frame:${result?.turnId}`,
		"prepare:bound",
		`frame:${result?.turnId}`,
		`frame:${result?.turnId}`,
	]);
	expect(run.calls).toHaveLength(3);
	expect(run.calls.every((c) => JSON.stringify(c.messages).includes("hidden"))).toBe(true);
	expect(run.calls[2].messages.at(-1)).toMatchObject({ role: "user", content: `todo ${result?.turnId}` });
	const path = run.session.sessionPath!;
	await run.host.close();
	const history = await readDurableHistory(run.directory, sessionId, path);
	expect(JSON.stringify(history)).not.toContain("hidden");
	expect(history.filter((e) => e.type === "message")).toHaveLength(6);
});

it("按修订重排、撤回原附件并恢复；陈旧操作不改变队列", async () => {
	const { session, control, calls, host } = await create((n) => answer(`reply ${n}`));
	await control.change(control.read().revision, { kind: "pause" });
	const draft = {
		text: "draft",
		messageId: "recall",
		attachments: [{ kind: "file" as const, path: "/isolated/sample" }],
		images: [{ type: "image" as const, mimeType: "image/png", data: "AA==" }],
	};
	for (const input of [draft, { text: "A" }, { text: "B" }])
		expect(await session.prompt({ ...input, streamingBehavior: "followUp" })).toMatchObject({ status: "queued" });
	const { ids, revision } = control.read();
	expect(ids).toHaveLength(3);
	await control.change(revision, { kind: "order", ids: [ids[2], ids[0], ids[1]] });
	await expect(control.change(revision, { kind: "recall", id: ids[0] })).rejects.toThrow(/Stale/);
	expect(await control.change(control.read().revision, { kind: "recall", id: ids[0] })).toEqual(draft);
	expect(control.read().ids).toEqual([ids[2], ids[1]]);
	expect(calls).toHaveLength(0);
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(2);
	expect(calls.map((c) => c.messages.at(-1)?.content)).toEqual([
		[{ type: "text", text: "B" }],
		[{ type: "text", text: "A" }],
	]);
});

it.each([true, false])("上下文溢出只交给原生压缩一次，摘要成功=%s", async (success) => {
	let summaries = 0;
	const run = await create(
		(n) => {
			if (n !== 2) return answer("reply");
			const result = createAssistantMessageEventStream();
			const failure = { code: "AI_CONTEXT_OVERFLOW" as const, message: "private diagnostic", retryable: false };
			const message = createAssistantMessage(
				{ api: model.api, provider: model.provider, model: model.id },
				{ stopReason: "error", failure },
			);
			result.push({ type: "error", reason: "error", error: message, failure });
			return result;
		},
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					summaries++;
					if (!success) throw new Error("no summary");
					return { summary: "bounded", tokensBefore: 10 };
				},
			},
		}),
	);
	await run.session.prompt({ text: "seed" });
	const result = await run.session.prompt({ text: "oversized" });
	expect(summaries).toBe(1);
	expect(result?.status).toBe(success ? "completed" : "failed");
	expect(run.calls).toHaveLength(success ? 3 : 2);
	expect(run.session.readDocument().entries.filter((e) => e.type === "compaction")).toHaveLength(Number(success));
	expect(JSON.stringify(run.session.readHistory())).not.toContain("private diagnostic");
});

it("即使产品进程状态丢失，已提交续跑键也不会在重开后产生第二条输入", async () => {
	const run = await create(
		(n) => {
			if (n > 4) throw new Error("unbounded continuation");
			return answer("reply");
		},
		() => ({
			continuationPolicy: {
				async collect() {
					return [{ role: "user", content: "only once", timestamp: 3 }];
				},
			},
		}),
		{},
		"provider:job:1",
	);
	await run.session.prompt({ text: "first" });
	expect(run.calls).toHaveLength(2);
	const sessionPath = run.session.sessionPath;
	await run.host.disposeSession(sessionId);
	const next = await run.host.createConversation({
		sessionId,
		cwd: run.directory,
		executionMode: "sandbox",
		sessionPath,
	});
	await next.prompt({ text: "second" });
	expect(run.calls).toHaveLength(3);
	expect(JSON.stringify(next.readHistory()).match(/only once/g)).toHaveLength(1);
});

it("同一 Turn 跨帧重复调用 ID 不得再执行", async () => {
	const committed: string[] = [];
	const run = await create((n) => (n < 3 ? answer("reused", "read") : answer("unexpected")));
	run.session.subscribe((e) => {
		if (e.type === "tool.end") committed.push(e.toolCallId);
	});
	expect(await run.session.prompt({ text: "test" })).toMatchObject({ status: "failed" });
	expect(committed).toEqual(["reused"]);
	expect(run.calls).toHaveLength(2);
});

it.each([false, true])("纯文本收尾后按点击次序接力，只有压缩排队时停止也会冻结：%s", async (stop) => {
	const held = createAssistantMessageEventStream();
	let summaries = 0;
	const run = await create(
		(n) => (n === 2 ? held : answer(`reply ${n}`)),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					summaries++;
					return { summary: "done", tokensBefore: 10 };
				},
			},
		}),
	);
	const { session, host, control, calls } = run;
	await session.prompt({ text: "seed" });
	const pending = session.prompt({ text: "working" });
	await expect.poll(() => calls.length).toBe(2);
	if (stop) {
		await control.change(control.read().revision, { kind: "compact" });
		expect(host.requestStopAtCheckpoint(sessionId, run.acquired[1])).toBe("requested");
	} else {
		for (const text of ["A", "B", "C"]) await session.prompt({ text, streamingBehavior: "followUp" });
		const ids = control.read().ids;
		for (const i of [2, 1]) expect(await host.sendQueuedMessageNow(sessionId, ids[i])).toBe("promoted");
	}
	for await (const event of answer("done")) held.push(event);
	const end = await pending;
	if (stop) {
		expect(end?.status).toBe("cancelled");
		expect(host.getQueueState(sessionId).paused).toBe(true);
		expect(summaries).toBe(0);
		await host.resumeQueue(sessionId);
		expect(summaries).toBe(1);
	} else {
		await expect.poll(() => calls.length).toBe(5);
		expect(calls.slice(2).map((c) => c.messages.at(-1)?.content)).toEqual(
			["C", "B", "A"].map((text) => [{ text, type: "text" }]),
		);
	}
});

it("手动摘要写回后完成 Hook 仍持有本次租约，不能交给抢先发送的新轮", async () => {
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let entered = false;
	const run = await create(
		() => answer("reply"),
		() => ({
			manualCompactionStrategy: {
				async compactManual({ document }) {
					return {
						reason: "manual",
						summary: "summary",
						firstKeptEntryId: document.entries.at(-1)!.id,
						tokensBefore: 5,
						summaryMessage: { role: "user", content: "summary", timestamp: 1 },
					};
				},
				async onManualCompactionCommitted(record, _input, _signal, document) {
					expect(document?.entries.at(-1)).toMatchObject({
						type: "compaction",
						summary: record.summary,
						firstKeptEntryId: record.firstKeptEntryId,
					});
					entered = true;
					await pending;
				},
			},
		}),
	);
	await run.session.prompt({ text: "seed" });
	await run.session.prompt({ text: "next" });
	const compact = run.host.compactSessionContext(sessionId);
	try {
		await expect.poll(() => entered).toBe(true);
		await expect(run.session.prompt({ text: "too early" })).rejects.toThrow();
		expect(run.released).toHaveLength(2);
	} finally {
		finish();
		await compact;
	}
	await run.session.prompt({ text: "new" });
	expect(run.calls).toHaveLength(3);
	expect(run.released).toEqual(run.acquired);
});

it("手动压缩按队列屏障执行，不会把后置消息送入摘要或提前交付", async () => {
	const summaries: string[] = [];
	const run = await create(
		(n) => answer(`reply ${n}`),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext({ records }) {
					summaries.push(JSON.stringify(records));
					return { summary: "known summary", tokensBefore: 12 };
				},
			},
		}),
	);
	const { session, control, host, calls } = run;
	await session.prompt({ text: "seed" });
	await control.change(control.read().revision, { kind: "pause" });
	await session.prompt({ text: "before", streamingBehavior: "followUp" });
	await control.change(control.read().revision, { kind: "compact" });
	await session.prompt({ text: "after", streamingBehavior: "steer" });
	const ids = control.read().ids;
	expect(ids).toHaveLength(3);
	await expect(host.sendQueuedMessageNow(sessionId, ids[2])).rejects.toThrow(/barrier/);
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(3);
	expect(summaries).toHaveLength(1);
	expect(summaries[0]).toContain("seed");
	expect(summaries[0]).not.toContain("after");
	expect(JSON.stringify(calls.at(-1)?.messages)).toContain("known summary");
	expect(session.readDocument().entries.filter((e) => e.type === "compaction")).toHaveLength(1);
});

it("安全停止优先于自然续跑，强停必须命中原 Turn", async () => {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	const started = { resolve, promise };
	let yields = 0;
	const { host, session, control, acquired } = await create(
		() => {
			started.resolve();
			return createAssistantMessageEventStream();
		},
		() => ({
			continuationPolicy: {
				async collect() {
					yields++;
					return [];
				},
			},
		}),
	);
	const pending = session.prompt({ text: "wait" });
	await started.promise;
	expect(await control.forceStop(acquired[0])).toBe(false);
	expect(host.requestStopAtCheckpoint(sessionId, acquired[0])).toBe("requested");
	expect(await control.forceStop("old")).toBe(false);
	expect(await control.forceStop(acquired[0])).toBe(true);
	expect(await pending).toMatchObject({ status: "cancelled" });
	expect(yields).toBe(0);
});
