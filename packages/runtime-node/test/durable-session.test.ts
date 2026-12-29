import { type Api, createAssistantMessageEventStream, type Model } from "@pi-square/ai";
import {
	type ConversationDocument,
	createEmptyConversationDocument,
	RuntimeModel,
	type RuntimeSessionContextController,
	type SessionEvent,
} from "@pi-square/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createDurableApprovalGate,
	createDurableLoopback,
	createDurablePeer,
	type DurableApproval,
	hostModelHandlers,
} from "../src/durable.js";
import { remotePorts } from "../src/durable-session/control.js";
import { dto } from "../src/durable-session/wire.js";
import { workerPorts } from "../src/durable-session/worker.js";

const scope = { subject: "control", family: "s", epoch: 1, revision: "r", cwd: "cwd", agentId: "a" };
it.each(["cancel", "revoke", "allow"])("审批等待期间 %s：按原租约撤销、复核和一次性领取", async (action) => {
	const [a, b] = createDurableLoopback();
	let current = true;
	const gate = createDurableApprovalGate(() => current);
	let show!: (item: DurableApproval) => void;
	const waiting = new Promise<DurableApproval>((resolve) => {
		show = resolve;
	});
	const dismissed: string[] = [];
	const ui = createDurablePeer({
		...scope,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"approval.request"(item) {
				setImmediate(() => show(item));
				return { accepted: true };
			},
			"approval.retire"(item) {
				dismissed.push(item.approvalId);
				return { accepted: true };
			},
		},
	});
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "control",
		transport: b,
		...gate,
		handlers: gate.interactions,
	});
	onTestFinished(() => {
		ui.close();
		host.close();
		vi.useRealTimers();
	});
	await ui.connect();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const controller = new AbortController();
	const decision = gate.request(
		host,
		scope,
		{ target: "file", digest: "a".repeat(64), operationId: "original", taskId: "t", callId: "c" },
		controller.signal,
	);
	const item = await waiting;
	const confirm = () => ui.request("approval.resolve", { ...item, allowed: true });
	if (action === "cancel") controller.abort();
	if (action === "revoke") current = false;
	if (action === "allow") await vi.advanceTimersByTimeAsync(31000);
	if (action === "allow") expect(await confirm()).toEqual({ accepted: true });
	else if (action === "revoke") await expect(confirm()).rejects.toMatchObject({ code: "forbidden" });
	await vi.advanceTimersByTimeAsync(1);
	expect(await Promise.race([decision, Promise.resolve("still waiting")])).toBe(action === "allow");
	if (action === "cancel") expect(dismissed).toEqual([item.approvalId]);
	await expect(confirm()).rejects.toMatchObject({ code: "forbidden" });
});

it("Worker 超帧进度与提交仍按原窗口确认，下一次提交可继续", async () => {
	const [a, b] = createDurableLoopback();
	const received: string[] = [];
	const sizes: number[] = [];
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => received.push("gap"),
		onEvent(event) {
			received.push(`${event.eventId}:${String(event.body).length}`);
		},
	});
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: {
			...b,
			send(data) {
				sizes.push(Buffer.byteLength(data));
				b.send(data);
			},
		},
		handlers: { observe: () => ({ mode: "snapshot", position: 0, snapshot: {} }) },
	});
	onTestFinished(() => {
		worker.close();
		client.close();
	});
	await client.connect();
	await client.request("observe", { streamId: "original", window: 2 });
	const body = "海🌊".repeat(24000);
	expect(worker.publish({ kind: "progress", position: 1, eventId: "delta", body })).toBe(true);
	expect(worker.publish({ kind: "committed", position: 2, eventId: "commit", body })).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["delta:72000", "commit:72000"]);
	expect(Math.max(...sizes)).toBeLessThanOrEqual(128 * 1024);
	expect(worker.publish({ kind: "terminal", position: 2, eventId: "end", body: "ok" })).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received.at(-1)).toBe("end:2");
});

it("慢观察者不能按 32 帧窗口积压大量分片，确认后恢复发送", async () => {
	const [a, b] = createDurableLoopback();
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const received: string[] = [];
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => received.push("gap"),
		async onEvent(event) {
			await waiting;
			received.push(event.eventId);
		},
	});
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: { observe: () => ({ mode: "snapshot", position: 0, snapshot: {} }) },
	});
	onTestFinished(() => {
		release();
		worker.close();
		client.close();
	});
	await client.connect();
	await client.request("observe", { streamId: "limited", window: 32 });
	const body = "x".repeat(3500000);
	const send = (n: number) => worker.publish({ kind: "progress", position: n, eventId: String(n), body });
	expect([send(1), send(2), send(3), send(4), send(5)]).toEqual([true, true, true, true, false]);
	release();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["1", "2", "3", "4"]);
	expect(send(5)).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["1", "2", "3", "4", "5"]);
});

it("长模型流和分页请求不耗尽业务幂等键，下一 Turn 仍可接收终帧", async () => {
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({ ...scope, role: "host", peer: "worker", transport: a });
	let frames = 0;
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "host",
		transport: b,
		handlers: {
			"model.event"({ event }) {
				return { accepted: event === ++frames };
			},
		},
	});
	onTestFinished(() => {
		worker.close();
		client.close();
	});
	await client.connect();
	for (let i = 1; i <= 4100; i++) {
		const response = await client.request("model.event", { id: i < 4100 ? "first" : "second", event: i });
		if (!response.accepted) throw new Error(`Unexpected sequence: ${i}`);
	}
	expect(frames).toBe(4100);
}, 20000);

it("静默模型在撤权时收到物理取消，迟到凭证不得启动请求", async () => {
	const [a, b] = createDurableLoopback();
	const revoke = new AbortController();
	const caller = createDurablePeer({ ...scope, role: "worker", peer: "host", transport: a });
	let started!: (signal: AbortSignal) => void;
	const ready = new Promise<AbortSignal>((resolve) => {
		started = resolve;
	});
	let launches = 0;
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: hostModelHandlers(() => host, {
			model: {
				provider: "fake",
				id: "one",
				name: "one",
				api: "openai-responses",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				contextWindow: 2048,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			authorized: () => true,
			revoked: revoke.signal,
			resolveCredential: async () => "isolated-marker",
			stream(_model, _ctx, options) {
				launches++;
				started(options!.signal!);
				return createAssistantMessageEventStream();
			},
		}),
	});
	onTestFinished(() => {
		caller.close();
		host.close();
	});
	await caller.connect();
	const request = () => caller.request("model.request", { key: "fake/one", context: { messages: [] } });
	const flight = request();
	const signal = await ready;
	revoke.abort();
	expect(signal.aborted).toBe(true);
	await expect(flight).rejects.toMatchObject({ code: "failed" });
	await expect(request()).rejects.toMatchObject({ code: "failed" });
	expect(launches).toBe(1);
});

async function setup(legacyModel?: unknown) {
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onEvent: (event) => ports.onEvent(event),
		onGap: () => ports.onGap(),
	});
	let live = true;
	const ports = remotePorts(scope, client, () => live);
	let resume!: () => void;
	const gate = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let writes = 0;
	const cancelled = new Set<string>();
	const view = {
		path: "file",
		busy: false,
		state: { messageCount: 0, model: legacyModel },
		queue: { paused: false, entries: [] },
		document: createEmptyConversationDocument({ sessionId: "s", createdAt: 1 }),
	};
	let position = 0;
	let last: SessionEvent | undefined;
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			open: () => ({ sessionId: "s", position }),
			observe: () => ({
				mode: "snapshot",
				position,
				snapshot: { sessionId: "s", edges: last ? [{ position, body: dto(last) }] : [] },
			}),
			"session.view": () => {
				const data = JSON.stringify(view);
				return { data, revision: 1, total: data.length };
			},
			"session.cancelWait"({ id }) {
				cancelled.add(id);
				return { accepted: true };
			},
			"session.release"() {
				resume();
				return { accepted: true };
			},
			async "session.command"(cmd) {
				if (cmd.kind === "rename") writes++;
				else await gate;
				return { value: null };
			},
			async control({ action }) {
				if (action === "abort") {
					resume();
					return { accepted: true };
				}
				await new Promise((resolve) => setTimeout(resolve, 31000));
				return { accepted: true };
			},
		},
	});
	onTestFinished(() => {
		client.close();
		worker.close();
		vi.useRealTimers();
	});
	await client.connect();
	const assembly = await ports.backend.createAssembly({
		sessionId: "s",
		cwd: "cwd",
		executionMode: "sandbox",
		getSessionId: () => "s",
	});
	const events: string[] = [];
	assembly.corePorts.eventStream.subscribe((event) => {
		if (event.type === "session.lifecycle") events.push(event.phase);
	});
	function emit(phase: "agent_start" | "agent_end" | "turn_start") {
		const eventId = String(++position);
		last = {
			type: "session.lifecycle",
			sessionId: "s",
			turnId: "turn",
			schemaVersion: 1,
			source: "runtime-core",
			phase,
			eventId,
			timestamp: 1,
		};
		worker.publish({ eventId, position, kind: "committed", body: dto(last) });
	}
	return {
		assembly,
		worker,
		events,
		emit,
		turn: assembly.corePorts.turnControl,
		cancelled,
		dispose: assembly.lifecycle.dispose,
		history: assembly.historyController,
		retire() {
			live = false;
		},
		writes: () => writes,
	};
}
async function contextFixture(controller: RuntimeSessionContextController, model?: RuntimeModel) {
	const replies: string[] = [];
	const { assembly } = await setup();
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => ports.onGap(),
		onEvent: (event) => ports.onEvent(event),
	});
	const ports = remotePorts(scope, client);
	let document = createEmptyConversationDocument({ sessionId: scope.family, createdAt: 1 });
	const worker = workerPorts(
		scope,
		{
			createAssembly: async () => ({
				...assembly,
				...(model && { modelController: model, modelView: model }),
				contextController: controller,
				conversationView: { readDocument: () => document },
				executionController: { ...assembly.executionController, isBusy: () => controller.readState().isCompacting },
			}),
		},
		(event) => server.publish(event),
	);
	const server = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: {
			...b,
			send(data) {
				if (model) replies.push(data);
				b.send(data);
			},
		},
		handlers: worker.handlers,
	});
	onTestFinished(async () => {
		client.close();
		server.close();
		await worker.release();
	});
	await client.connect();
	const session = await ports.backend.createAssembly({
		sessionId: scope.family,
		cwd: scope.cwd,
		executionMode: "sandbox",
		getSessionId: () => scope.family,
	});
	return {
		client,
		session,
		context: session.contextController!,
		replies,
		commit(entry: ConversationDocument["entries"][number]) {
			document = { ...document, activeLeafId: entry.id, entries: [...document.entries, entry] };
		},
	};
}

const idle = { isCompacting: false, autoCompactionEnabled: true };
const summary = { summary: "摘要", tokensBefore: 123, details: { source: "策略" } };
const compacted = { ...summary, firstKeptEntryId: "entry" };
const unavailable = () => {
	throw new Error("unavailable");
};
const contextDefaults: RuntimeSessionContextController = {
	readState: () => idle,
	compact: unavailable,
	summarize: unavailable,
	abortCompaction: unavailable,
	setAutoCompactionEnabled: unavailable,
};

const primary: Model<Api> = {
	id: "a",
	name: "A",
	provider: "fixture",
	api: "openai-responses",
	baseUrl: "https://internal.invalid",
	gatewayUrl: "https://gateway.invalid",
	headers: { "X-Test": "synthetic" },
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it("代理只读取脱敏候选目录，切模后状态同步，未入选模型不改变当前选择", async () => {
	const catalog = [
		primary,
		{
			...primary,
			id: "b",
			name: "B",
			maxTokens: 256,
			reasoning: true,
			reasoningLevels: ["low", "high_v2", "extra-high"],
			defaultReasoningLevel: "high_v2",
			env: { name: "hidden" },
			cost: { ...primary.cost, privateField: "hidden" },
		},
	];
	const runtime = new RuntimeModel({
		initialModel: primary,
		initialThinkingLevel: "off",
		catalog: {
			refresh: unavailable,
			listAvailable: () => catalog,
			find: (provider, id) => catalog.find((item) => item.id === id && item.provider === provider),
		},
		credentials: { resolve: async () => "synthetic", refreshAuth: unavailable },
	});
	const { session, replies } = await contextFixture(contextDefaults, runtime);
	const { modelView, modelController, corePorts } = session;
	const models = modelView.readAvailableModels();
	expect(models).toMatchObject([
		{ id: "a", baseUrl: "" },
		{
			id: "b",
			baseUrl: "",
			maxTokens: 256,
			reasoning: true,
			reasoningLevels: ["low", "high_v2", "extra-high"],
			defaultReasoningLevel: "high_v2",
		},
	]);
	expect(JSON.stringify(models)).not.toMatch(/internal|gateway|headers|env|synthetic/);
	expect(modelView.readCurrentModel()).toEqual(models[0]);
	await modelController.selectModel("fixture/b", "if-changed");
	expect(modelView.readCurrentModel()).toEqual(models[1]);
	expect(corePorts.stateReader.readState().model).toEqual(models[1]);
	await expect(modelController.selectModel("fixture/missing", "always")).rejects.toThrow();
	expect(modelView.readCurrentModel()).toEqual(models[1]);
	expect(modelView.readAvailableModels()).toEqual(models);
	expect(replies.join("")).not.toMatch(/internal\.invalid|gateway\.invalid|headers|hidden|synthetic/);
	const { assembly } = await setup(models[0]);
	expect(assembly.modelView.readAvailableModels()).toEqual([models[0]]);
});

it("旧推理模型不补造档位，空列表沿用 API 预设，非推理模型不传播档位", async () => {
	const levels = Array.from({ length: 32 }, (_, i) => `l${String(i).padStart(31, "0")}`);
	for (const reasoningLevels of [undefined, [], levels]) {
		const { assembly } = await setup({ ...primary, reasoning: true, reasoningLevels });
		const current = assembly.modelView.readCurrentModel();
		expect(current?.reasoningLevels).toEqual(reasoningLevels);
		expect(current).not.toHaveProperty("defaultReasoningLevel");
	}
	const { assembly } = await setup({ ...primary, reasoningLevels: ["high"], defaultReasoningLevel: "high" });
	expect(assembly.modelView.readCurrentModel()).not.toHaveProperty("reasoningLevels");
	expect(assembly.modelView.readCurrentModel()).not.toHaveProperty("defaultReasoningLevel");
});

it.each([
	{ reasoningLevels: "high" },
	{ reasoningLevels: ["low", "low"] },
	{ reasoningLevels: ["A"] },
	{ reasoningLevels: ["1low"] },
	{ reasoningLevels: ["low/high"] },
	{ reasoningLevels: ["a".repeat(33)] },
	{ reasoningLevels: Array.from({ length: 33 }, (_, i) => `l${i}`) },
	{ reasoningLevels: [{ level: "high", headers: {} }] },
	{ reasoningLevels: ["low"], defaultReasoningLevel: "high" },
	{ reasoningLevels: ["low"], defaultReasoningLevel: ["low"] },
	{ defaultReasoningLevel: "high" },
])("拒绝不可信的推理档位声明 %o", async (fields) => {
	await expect(setup({ ...primary, reasoning: true, ...fields })).rejects.toThrow("Invalid Worker model");
});

it("手动压缩直接提交并刷新历史，超单帧摘要只转发指定材料，不改历史", async () => {
	const input = {
		previousSummary: "上次",
		customInstructions: "保留边界",
		records: [{ type: "note", modelVisible: true, content: "文".repeat(50000), metadata: { id: "note" } }],
	};
	const { session, context, commit } = await contextFixture({
		...contextDefaults,
		async compact(request) {
			expect(request?.customInstructions).toBe("仅保留结论");
			const entry = { ...compacted, id: "s1", parentId: null, timestamp: "2026-01-01", type: "compaction" as const };
			commit(entry);
			return entry;
		},
		async summarize({ signal, ...request }) {
			expect(request).toEqual(input);
			signal!.throwIfAborted();
			return summary;
		},
	});
	expect(context.readState()).toEqual(idle);
	await expect(context.compact({ customInstructions: "仅保留结论" })).resolves.toEqual(compacted);
	const document = session.conversationView!.readDocument();
	expect(document.entries).toMatchObject([{ type: "compaction", summary: summary.summary }]);
	await expect(context.summarize(input)).resolves.toEqual(summary);
	expect(session.conversationView!.readDocument()).toEqual(document);
	expect(context.readState()).toEqual(idle);
});

it.each(["compact", "summarize"])("%s 只取消在途请求，等待后端收尾再开放下一次压缩", async (method) => {
	let started!: () => void;
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	const manual = new AbortController();
	const request = new AbortController();
	let busy = false;
	async function wait(signal: AbortSignal) {
		busy = true;
		started();
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		busy = false;
		throw new Error("cancelled");
	}
	const { session, context } = await contextFixture({
		...contextDefaults,
		readState: () => ({ ...idle, isCompacting: busy }),
		abortCompaction: () => manual.abort(),
		async compact() {
			await wait(manual.signal);
			return compacted;
		},
		async summarize({ signal }) {
			if (method === "summarize" && !request.signal.aborted) await wait(signal!);
			return summary;
		},
	});
	const pending =
		method === "compact" ? context.compact() : context.summarize({ records: [], signal: request.signal });
	await ready;
	expect(context.readState().isCompacting).toBe(true);
	expect(session.executionController.isBusy()).toBe(true);
	await expect(context.summarize({ records: [] })).rejects.toMatchObject({ code: "session_busy" });
	const failure = expect(pending).rejects.toMatchObject({ code: "failed" });
	if (method === "compact") context.abortCompaction();
	else request.abort();
	await failure;
	expect(busy).toBe(false);
	expect(context.readState()).toEqual(idle);
	expect(session.executionController.isBusy()).toBe(false);
	await expect(context.summarize({ records: [] })).resolves.toEqual(summary);
	expect(manual.signal.aborted).toBe(method === "compact");
});

it("摘要不支持、参数超限、预取消和失联均不能伪造成功或进入替代执行路径", async () => {
	const { context, client } = await contextFixture(contextDefaults);
	const reason = new Error("已取消");
	await expect(context.summarize({ records: [], signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
	await expect(context.summarize({ records: [], previousSummary: "x".repeat(1024 * 1024) })).rejects.toMatchObject({
		code: "invalid",
		source: "control",
	});
	await expect(context.summarize({ records: [] })).rejects.toMatchObject({ code: "failed", source: "worker" });
	expect(context.readState()).toEqual(idle);
	client.close();
	await expect(context.summarize({ records: [] })).rejects.toMatchObject({ code: "disconnected" });
	expect(() => context.readState()).toThrow();
});

it("不允许摘要选择模型、伪造空回执或排空后重新发起；旧取消键不能影响新请求", async () => {
	const { client } = await contextFixture({
		...contextDefaults,
		compact: async () => compacted,
		summarize: async () => ({ summary: " ", tokensBefore: 0 }),
	});
	const invalid = { records: [], modelKey: "other" };
	await expect(client.request("session.summarize", invalid)).rejects.toMatchObject({
		code: "invalid",
		source: "control",
	});
	await expect(client.request("session.summarize", { records: [] })).rejects.toMatchObject({
		code: "invalid",
		source: "worker",
	});
	const key = { requestId: "first" };
	await expect(client.request("session.compact", {}, key)).resolves.toEqual(compacted);
	await expect(client.request("session.compact", {}, key)).rejects.toMatchObject({ code: "forbidden" });
	await expect(client.request("session.cancelWait", { id: key.requestId })).resolves.toEqual({ accepted: false });
	await client.request("drain", {});
	await expect(client.request("session.compact", {})).rejects.toMatchObject({ code: "not_ready" });
	await expect(client.request("session.summarize", { records: [] })).rejects.toMatchObject({ code: "not_ready" });
});

it("缺少摘要或取消能力的 Worker 无法完成受管会话握手", async () => {
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		required: ["session.compact", "session.summarize", "session.cancelWait"],
	});
	createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: { "session.compact": async () => compacted },
	});
	onTestFinished(() => client.close());
	await expect(client.connect()).rejects.toMatchObject({ code: "incompatible" });
});

it("Worker 背压超过一次退避后，挂起模型最后一个增量只投递一次", async () => {
	const { assembly, worker } = await setup();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const received: string[] = [];
	let writable = false;
	const ports = workerPorts(scope, { createAssembly: async () => assembly }, (frame) => {
		if (!writable) return false;
		received.push(frame.eventId);
		return true;
	});
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({ ...scope, role: "control", peer: "worker", transport: a });
	const server = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: ports.handlers,
	});
	onTestFinished(() => {
		client.close();
		server.close();
	});
	await client.connect();
	await client.request("open", { sessionId: scope.family, revision: scope.revision, backend: "durable" });
	worker.publish({
		kind: "progress",
		position: 1,
		eventId: "last",
		body: {
			type: "text_delta",
			channel: "assistant",
			schemaVersion: 1,
			sessionId: scope.family,
			eventId: "last",
			delta: "visible",
		},
	});
	await vi.advanceTimersByTimeAsync(1500);
	expect(received).toEqual([]);
	writable = true;
	await vi.advanceTimersByTimeAsync(3000);
	expect(received).toEqual(["last"]);
	await ports.release();
});

it("普通等待满载时仍可同步提交、恢复观察与取消；封存的旧句柄不能写入", async () => {
	const { events, emit, turn, retire, history, writes } = await setup();
	const waits = Array.from({ length: 64 }, () => turn.promptWhenAvailable({ text: "waiting" }));
	const settled = Promise.allSettled(waits);
	emit("agent_start");
	await expect.poll(() => events).toContain("agent_start");
	for (let i = 0; i < 35; i++) emit("turn_start");
	emit("agent_end");
	await expect.poll(() => events).toContain("agent_end");
	await turn.abort();
	expect((await settled).every((r) => r.status === "fulfilled")).toBe(true);
	retire();
	await expect(history.setName("retired")).rejects.toThrow("unavailable");
	expect(writes()).toBe(0);
});

it("撤销所有排队等待的同一拍，仍能中止活动轮", async () => {
	const { turn, cancelled } = await setup();
	const controllers = Array.from({ length: 63 }, () => new AbortController());
	const pending = Promise.allSettled([
		turn.prompt({ text: "active" }),
		...controllers.map((c) => turn.promptWhenAvailable({ text: "waiting" }, c.signal)),
	]);
	for (const c of controllers) c.abort();
	await turn.abort();
	await pending;
	expect(cancelled.size).toBe(63);
});

it("满载时同时取消 64 个等待并释放，不挤掉退出回执", async () => {
	const { turn, cancelled, dispose } = await setup();
	const controllers = Array.from({ length: 64 }, () => new AbortController());
	const pending = Promise.allSettled(controllers.map((c) => turn.promptWhenAvailable({ text: "waiting" }, c.signal)));
	for (const c of controllers) c.abort();
	await dispose();
	await pending;
	expect(cancelled.size).toBe(64);
});

it("观察窗口溢出后只从新快照补交原终态，不重复开始事件", async () => {
	const { emit, events } = await setup();
	emit("agent_start");
	await expect.poll(() => events).toEqual(["agent_start"]);
	for (let i = 0; i < 34; i++) emit("turn_start");
	emit("agent_end");
	await expect.poll(() => events.filter((e) => e !== "turn_start")).toEqual(["agent_start", "agent_end"]);
});

it("显式继续与普通提示共用等待期限，不在 30 秒误报中断", async () => {
	const { turn } = await setup();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const result = turn.continue().then(
		() => "done",
		() => "expired",
	);
	await vi.advanceTimersByTimeAsync(31001);
	expect(await result).toBe("done");
});
