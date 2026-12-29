import {
	type ConversationDocument,
	createEmptyConversationDocument,
	createRuntimeSessionExtensionHost,
	type SessionEvent,
} from "@pi-square/runtime-core";
import { applyConversationDocumentCommand } from "@pi-square/runtime-core/conversation";
import {
	defineSessionExtensionEndpoint,
	defineSessionExtensionObservation,
	SessionExtensionComposition,
	sessionExtensionObservation,
} from "@pi-square/runtime-core/session-extensions";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDurableLoopback, createDurablePeer, type DurableHandlers } from "../durable-protocol/index.js";
import { remotePorts } from "./control.js";
import type { DurableSessionExtensions } from "./extensions.js";
import { workerPorts } from "./worker.js";

const scope = { family: "s", subject: "control", epoch: 1, revision: "r", cwd: "cwd", agentId: "a" };
const request = { sessionId: "s", cwd: "cwd", executionMode: "sandbox" as const, getSessionId: () => "s" };
const row = {
	id: "s",
	familyId: "s",
	path: "file",
	familyPath: "file",
	cwd: "cwd",
	modifiedAt: 1,
	firstMessage: "start",
};
const empty = createEmptyConversationDocument({ sessionId: "s", createdAt: 1 });

function message(index: number, content = `正文 ${index}`) {
	return {
		type: "message" as const,
		id: `entry-${index}`,
		parentId: index === 0 ? null : `entry-${index - 1}`,
		timestamp: new Date(index).toISOString(),
		message: { role: "user", timestamp: index, content },
	};
}

async function connect(
	handlers: DurableHandlers,
	declared?: DurableSessionExtensions,
	canPreview?: (id: string, root: string) => boolean,
	ledger?: true,
	dropReceipt = false,
) {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onEvent: (event) => ports.onEvent(event),
		onGap: () => ports.onGap(),
	});
	const ports = remotePorts(scope, control, () => true, true, declared, canPreview, ledger);
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: {
			...b,
			send(data) {
				if (dropReceipt && JSON.parse(data).result?.value?.entryId) return;
				b.send(data);
			},
		},
		handlers,
	});
	onTestFinished(() => {
		control.close();
		worker.close();
	});
	await control.connect();
	return { ports, control, session: await ports.backend.createAssembly(request) };
}

const input = {
	kind: "user",
	id: "input",
	turnId: "turn",
	timestamp: 1,
	author: { kind: "user", id: "owner" },
	message: { role: "user", timestamp: 1, content: "内容" },
} as const;
const metadata = { kind: "appendEntry", revision: 0, customType: "marker" } as const;

async function ledgerFixture(
	options: {
		mode?: "normal" | "controlOnly" | "workerOnly" | "queued";
		owner?: string;
		beforeWrite?: () => Promise<void>;
		reply?: "lost" | "forged";
	} = {},
) {
	const { session: source } = await fixture(false, [message(0)]);
	let document = createEmptyConversationDocument({
		sessionId: "s",
		createdAt: 1,
		cwd: "cwd",
		agentId: options.owner ?? "a",
	});
	const { mode } = options;
	const { handlers, release } = workerPorts(
		scope,
		{
			async createAssembly() {
				return {
					...source,
					queueController: mode === "normal" || mode === "queued" ? source.queueController : undefined,
					conversationView: { readDocument: () => document },
					conversationController: {
						async appendMessage(record) {
							document = applyConversationDocumentCommand(document, { type: "message.append", record }).document;
							return { entryId: record.id };
						},
					},
					metadataController: {
						...source.metadataController!,
						async appendEntry(customType, data) {
							await options.beforeWrite?.();
							document = applyConversationDocumentCommand(document, {
								type: "custom.append",
								entryId: `meta-${document.revision}`,
								timestamp: new Date(2).toISOString(),
								customType,
								data,
							}).document;
						},
					},
				};
			},
		},
		() => true,
		undefined,
		mode === "normal" || mode === "controlOnly" ? undefined : true,
	);
	onTestFinished(release);
	const linked = await connect(
		{
			...handlers,
			async "session.command"(cmd, ctx) {
				if (options.reply === "forged") return { value: { entryId: "input" } };
				return handlers["session.command"]!(cmd, ctx);
			},
		},
		undefined,
		undefined,
		mode === "normal" || mode === "workerOnly" ? undefined : true,
		options.reply === "lost",
	);
	return { ...linked, stored: () => document, read: () => linked.session.conversationView!.readDocument() };
}

it("双端授权的无模型账本连续写消息和元数据，回执前更新文档；相同消息幂等，撤权后不再可写", async () => {
	const { session, control, stored, read } = await ledgerFixture();
	expect(session.queueController).toBeUndefined();
	expect(session.modelView.readAvailableModels()).toEqual([]);
	await expect(session.corePorts.turnControl.prompt({ text: "no" })).rejects.toThrow();
	await expect(
		control.request("session.command", { kind: "prompt", mode: "prompt", input: { text: "no" } }),
	).rejects.toMatchObject({ source: "worker" });
	const writer = session.conversationController!;
	await expect(writer.appendMessage(input)).resolves.toEqual({ entryId: input.id });
	expect(read()).toMatchObject({
		revision: 1,
		entries: [{ id: input.id, author: input.author, message: input.message }],
	});
	await session.metadataController!.appendEntry("marker", { text: "记录" });
	expect(read()).toMatchObject({ revision: 2, activeLeafId: "meta-1" });
	expect(read().entries.at(-1)).toMatchObject({ parentId: "input", customType: "marker", data: { text: "记录" } });
	await writer.appendMessage(input);
	expect(read().revision).toBe(2);
	await expect(writer.appendMessage({ ...input, turnId: "other" })).rejects.toThrow();
	await session.metadataController!.appendEntry("empty");
	expect(read().revision).toBe(3);
	await session.lifecycle.dispose();
	await expect(writer.appendMessage({ ...input, id: "new" })).rejects.toThrow();
	expect(stored().entries).toHaveLength(3);
});

it("无模型账本保留外部署名的成员回复，不把参与者和绑定 Agent 混为一谈", async () => {
	const { session, read } = await ledgerFixture();
	const author = { kind: "agent", id: "member", agentId: "profile" } as const;
	const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	await session.conversationController!.appendMessage({
		...input,
		id: "reply",
		kind: "agent",
		author,
		message: {
			role: "assistant",
			api: "openai-completions",
			provider: "openai",
			model: "external",
			timestamp: 1,
			stopReason: "stop",
			content: [{ type: "text", text: "已处理" }],
			usage: { ...counts, totalTokens: 0, cost: { ...counts, total: 0 } },
		},
	});
	expect(read().entries).toMatchObject([{ id: "reply", author, message: { content: [{ text: "已处理" }] } }]);
	expect(session.modelView.readCurrentModel()).toBeUndefined();
});

it("普通 Worker 即使本地有两种写端口也拒绝伪造追加命令", async () => {
	const { session, control, stored } = await ledgerFixture({ mode: "normal" });
	expect(session.conversationController).toBeUndefined();
	expect(() => session.metadataController!.appendEntry("marker")).toThrow();
	for (const cmd of [metadata, { kind: "appendMessage", record: input, revision: 0 } as const]) {
		await expect(control.request("session.command", cmd)).rejects.toMatchObject({ source: "worker", code: "failed" });
	}
	expect(stored().entries).toEqual([]);
});

it("拒绝单边授权、带队列的后端及工作区内错误身份", async () => {
	for (const mode of ["controlOnly", "workerOnly", "queued"] as const) {
		await expect(ledgerFixture({ mode })).rejects.toMatchObject({ source: "worker" });
	}
	await expect(ledgerFixture({ owner: "foreign" })).rejects.toMatchObject({ source: "worker" });
});

it("账本命令拒绝越权字段、错误作者或正文结构和超出 S4 单帧限制的请求", async () => {
	const { control, stored } = await ledgerFixture();
	const cmd = { kind: "appendMessage", revision: 0, record: input } as const;
	for (const invalid of [
		{ ...metadata, sessionId: "other" },
		{ ...metadata, data: "文".repeat(50000) },
		{ ...cmd, record: { ...input, author: { kind: "agent", id: "a" } } },
		{ ...cmd, record: { ...input, message: { ...input.message, content: [{ type: "text", text: 1 }] } } },
		{ ...cmd, record: { ...input, message: { ...input.message, content: "文".repeat(50000) } } },
	])
		await expect(control.request("session.command", invalid)).rejects.toMatchObject({ code: "invalid" });
	expect(stored().entries).toEqual([]);
});

it("拒绝控制端及 Worker 并发写；陈旧命令只刷新而不自动补发", async () => {
	let start!: () => void;
	let resume!: () => void;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	const pending = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const { session, control, read } = await ledgerFixture({
		beforeWrite: () => {
			start();
			return pending;
		},
	});
	const write = session.metadataController!.appendEntry("first");
	await started;
	try {
		await expect(session.conversationController!.appendMessage(input)).rejects.toMatchObject({
			code: "session_busy",
		});
		await expect(control.request("session.command", metadata)).resolves.toEqual({ value: { busy: true } });
	} finally {
		resume();
	}
	await write;
	await control.request("session.command", { ...metadata, revision: 1 });
	await expect(session.metadataController!.appendEntry("stale")).rejects.toMatchObject({ code: "session_busy" });
	expect(read().entries.map((e) => e.id)).toEqual(["meta-0", "meta-1"]);
});

it("元数据已提交但回执丢失时刷新可见文档，保留超时且绝不重试", async () => {
	const lost = await ledgerFixture({ reply: "lost" });
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const failed = expect(lost.session.metadataController!.appendEntry("once")).rejects.toMatchObject({
		code: "expired",
	});
	await vi.advanceTimersByTimeAsync(31000);
	await failed;
	expect(lost.read().entries).toMatchObject([{ type: "custom", customType: "once" }]);
	expect(lost.stored().revision).toBe(1);
});

it("控制端不接受缺少文档证据的伪造消息回执", async () => {
	const forged = await ledgerFixture({ reply: "forged" });
	await expect(forged.session.conversationController!.appendMessage(input)).rejects.toThrow(/ledger/);
	expect(forged.stored().entries).toEqual([]);
});

const endpoint = defineSessionExtensionEndpoint<string, string>("sample", "echo");
const changed = defineSessionExtensionObservation<string | null>("sample", "changed");
const other = defineSessionExtensionObservation<string>("sample", "other");
const text = (value: unknown) => typeof value === "string";
const contract: DurableSessionExtensions = {
	version: "v1",
	endpoints: [{ token: endpoint, input: text, output: text }],
	observations: [
		{ token: changed, payload: (value) => value === null || text(value), emptyPayload: null },
		{ token: other, payload: text },
	],
};

async function extensionsFixture(declared = contract) {
	const source = await fixture(false, [message(0)]);
	let state: string | undefined = "one";
	let started!: () => void;
	const pending = new Promise<void>((resolve) => {
		started = resolve;
	});
	const endpoints = await SessionExtensionComposition.create({
		definitions: [
			{
				id: "sample",
				create: () => ({
					dispose: () => {},
					contributions: [
						{
							kind: "endpoint",
							token: endpoint,
							async handle(input, signal) {
								if (input === "hold") {
									started();
									await new Promise<void>((resolve) =>
										signal.addEventListener("abort", () => resolve(), { once: true }),
									);
									state = "cancelled";
								}
								if (input === "invalid") return false;
								return String(input);
							},
						},
					],
				}),
			},
		],
	});
	onTestFinished(() => endpoints.dispose());
	const extensionHost = createRuntimeSessionExtensionHost({
		endpoints,
		readInitialObservations: () =>
			state === undefined
				? []
				: [
						sessionExtensionObservation(changed, state),
						sessionExtensionObservation(other, state),
						sessionExtensionObservation(defineSessionExtensionObservation<string>("hidden", "changed"), "hidden"),
					],
	});
	const { handlers, release } = workerPorts(
		scope,
		{
			async createAssembly() {
				return { ...source.session, extensionHost, familyRows: () => [row] };
			},
		},
		() => true,
		contract,
	);
	onTestFinished(release);
	return {
		...(await connect(handlers, declared)),
		pending,
		set(value?: string) {
			state = value;
		},
	};
}

it("首帧前发生观察缺口时，先恢复回合边界再交付已提交的用户消息，重复补读不重放", async () => {
	const entry = { ...message(0), turnId: "turn" };
	const source = await fixture(false, [entry]);
	let emit!: (event: SessionEvent) => void;
	const { handlers, release } = workerPorts(
		scope,
		{
			async createAssembly() {
				return {
					...source.session,
					familyRows: () => [row],
					corePorts: {
						...source.session.corePorts,
						eventStream: {
							subscribe(listener) {
								emit = listener;
								return () => {};
							},
						},
					},
				};
			},
		},
		() => false,
	);
	onTestFinished(release);
	const { ports, session } = await connect(handlers);
	const events: SessionEvent[] = [];
	session.corePorts.eventStream.subscribe((event) => events.push(event));
	const base = { sessionId: "s", turnId: "turn", timestamp: 1, schemaVersion: 1, source: "runtime-core" } as const;
	emit({ ...base, eventId: "start", type: "conversation.turn.started" });
	emit({
		...base,
		eventId: "input",
		type: "conversation.message.appended",
		messageId: "m",
		entryId: "entry-0",
		message: { role: "user", content: "正文 0", timestamp: 0 },
	});
	ports.onGap();
	await expect.poll(() => events.map((e) => e.eventId)).toEqual(["start", "input"]);
	emit({ ...base, eventId: "end", type: "conversation.turn.completed", stopReason: "stop" });
	ports.onGap();
	await expect.poll(() => events.map((e) => e.eventId)).toEqual(["start", "input", "end"]);
});

it("观察缺口补最新状态，变空只清除显式声明的来源，迟订阅不补伪造状态", async () => {
	const { session, ports, set } = await extensionsFixture();
	const host = session.extensionHost!;
	expect(host.readInitialObservations()).toMatchObject([
		{ event: "changed", payload: "one" },
		{ event: "other", payload: "one" },
	]);
	const observed: unknown[] = [];
	const restore = async (value?: string) => {
		set(value);
		const restored = new Promise<void>((resolve) => {
			const stop = session.corePorts.eventStream.subscribe((event) => {
				if (event.type === "session.extension") {
					observed.push([event.event, event.payload]);
					if (event.event === (value ? "other" : "changed")) {
						stop();
						resolve();
					}
				}
			});
		});
		ports.onGap();
		await restored;
	};
	await restore("two");
	await restore();
	expect(observed).toEqual([
		["changed", "two"],
		["other", "two"],
		["changed", null],
	]);
	expect(host.readInitialObservations()).toEqual([]);
});

it("授权指纹不一致时不能打开；端点仅认原令牌，Worker 不接受错槽、错参或无来源启动", async () => {
	await expect(extensionsFixture({ ...contract, version: "v2" })).rejects.toThrow();
	const { control, session, ports } = await extensionsFixture();
	const host = session.extensionHost!;
	expect(host.hasEndpoint(defineSessionExtensionEndpoint<string, string>("sample", "echo"))).toBe(false);
	await expect(control.request("session.extension", { slot: 4, input: "x" })).rejects.toMatchObject({
		code: "failed",
		source: "worker",
	});
	await expect(control.request("session.extension", { slot: 0, input: 1 })).rejects.toMatchObject({
		code: "failed",
		source: "worker",
	});
	await expect(host.invoke(endpoint, "invalid")).rejects.toMatchObject({ code: "failed", source: "worker" });
	await expect(ports.startInternalInput()).rejects.toThrow();
	await expect(control.request("session.startInternalInput", {})).rejects.toMatchObject({ code: "unavailable" });
	await expect(control.request("session.startInternalInput", { text: "untrusted" })).rejects.toMatchObject({
		code: "invalid",
	});
});

it("只按控制端明确许可交锁，等待扩展命令和重读状态时不能让出写者", async () => {
	const plain = await extensionsFixture();
	expect(plain.ports.activeFamily()!.canHandoff()).toBe(false);
	const { ports, session, pending } = await extensionsFixture({
		...contract,
		canHandoff: (events) => events[0]?.type === "session.extension" && events[0].payload === "one",
	});
	const active = ports.activeFamily()!;
	expect(active.canHandoff()).toBe(true);
	const controller = new AbortController();
	const held = session.extensionHost!.invoke(endpoint, "hold", controller.signal);
	await pending;
	expect(active.canHandoff()).toBe(false);
	controller.abort();
	await expect(held).rejects.toThrow();
	expect(active.canHandoff()).toBe(false);
});

it("已发调用仅按原请求信号取消，失败仍刷新已提交观察，其他调用不受影响", async () => {
	const { session, pending } = await extensionsFixture();
	const host = session.extensionHost!;
	const controller = new AbortController();
	const held = host.invoke(endpoint, "hold", controller.signal);
	await pending;
	await expect(host.invoke(endpoint, "normal")).resolves.toBe("normal");
	controller.abort();
	await expect(held).rejects.toThrow();
	expect(host.readInitialObservations()[0]).toMatchObject({ payload: "cancelled" });
});

// 使用最小回环会话提供其余端口，实际历史经 workerPorts 生成快照并按协议分片到控制端。
async function fixture(
	rejectFirstRelease = false,
	initial = Array.from({ length: 5000 }, (_, i) => message(i)),
	historyTree = false,
	preview?: { read(id: string): Promise<ConversationDocument>; allowed(): boolean },
) {
	const source = await connect({
		open: () => ({ sessionId: "s", position: 0 }),
		observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: "s", edges: [] } }),
		"session.view"() {
			const data = JSON.stringify({
				path: row.path,
				document: empty,
				state: { messageCount: 0 },
				busy: false,
				queue: { entries: [], paused: false },
			});
			return { data, total: data.length, revision: 1 };
		},
		control: () => ({ accepted: true }),
		"session.release": () => ({ accepted: true }),
	});
	let reads = 0;
	const entries = new Proxy(initial, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		},
	});
	let document: ConversationDocument = { ...empty, entries, activeLeafId: entries.at(-1)!.id };
	let busy = false;
	let queued = false;
	let notifyFailed = false;
	const backend = {
		async createAssembly() {
			return {
				...source.session,
				...(historyTree && { historyTree: true as const }),
				familyRows: () => (preview ? [row, { ...row, id: "child", path: "branch" }] : [row]),
				...(preview && { readInactiveDocument: preview.read }),
				conversationView: { readDocument: () => document },
				executionController: { ...source.session.executionController, isBusy: () => busy },
				queueController: {
					...source.session.queueController!,
					readQueueState: () => ({
						paused: queued,
						entries: queued ? [{ id: "queued", behavior: "followUp" as const, displayText: "next" }] : [],
					}),
				},
				historyController: {
					...source.session.historyController,
					async forkSession(id: string) {
						return { path: id, text: "question" };
					},
					async switchBranch(leafId: string) {
						document = { ...document, activeLeafId: leafId, revision: document.revision + 1 };
						if (notifyFailed) throw new Error("Post-commit notification unavailable");
						return { leafId };
					},
					async setName(name: string) {
						document = { ...document, name, revision: document.revision + 1 };
					},
				},
			};
		},
	};
	const { handlers, release } = workerPorts(scope, backend, () => true);
	const linked = await connect(
		{
			...handlers,
			async "session.release"() {
				if (rejectFirstRelease) {
					rejectFirstRelease = false;
					return { accepted: false };
				}
				await release();
				return { accepted: true };
			},
		},
		undefined,
		preview?.allowed,
	);
	onTestFinished(release);
	reads = 0;
	return {
		...linked,
		reads: () => reads,
		setQueued(value: boolean) {
			queued = value;
		},
		failNotification() {
			notifyFailed = true;
		},
		refresh: async () => {
			busy = !busy;
			await linked.session.corePorts.turnControl.abort();
		},
		update(next: ConversationDocument["entries"], activeLeafId = next.at(-1)!.id) {
			document = { ...document, entries: next, activeLeafId, revision: document.revision + 1 };
		},
		entries,
	};
}

it("未声明历史树时 Worker 拒绝绕过代理的请求，命令不能附带会话身份或冒用其他返回类型", async () => {
	const { control } = await fixture(false, [message(0)]);
	const cmd = { kind: "history", revision: 0, input: { action: "switchBranch", id: "entry-0" } } as const;
	await expect(control.request("session.command", cmd)).rejects.toMatchObject({ code: "failed", source: "worker" });
	const foreign = { ...cmd, input: { ...cmd.input, sessionId: "other" } };
	await expect(control.request("session.command", foreign)).rejects.toMatchObject({
		code: "invalid",
		source: "control",
	});
	await expect(
		control.request("session.command", { ...cmd, input: { action: "deleteMessage", id: "" } }),
	).rejects.toMatchObject({ code: "invalid", source: "control" });
	await expect(
		control.request("session.command", {
			...cmd,
			input: { action: "appendBranchSummary", parentId: null, summary: "文".repeat(50000) },
		}),
	).rejects.toMatchObject({ code: "invalid", source: "control" });
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({ ...scope, role: "control", peer: "worker", transport: a });
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			"session.command": () => ({ value: { leafId: null } }),
			"session.preview": ({ sessionId }) => ({
				sessionId: sessionId === "wrong" ? "other" : sessionId,
				entries:
					sessionId === "wrong"
						? []
						: [{ type: "message", message: { role: "system", timestamp: 1, content: "private" } }],
			}),
		},
	});
	onTestFinished(() => {
		client.close();
		worker.close();
	});
	await client.connect();
	await expect(client.request("session.command", cmd)).rejects.toMatchObject({ code: "invalid", source: "worker" });
	for (const sessionId of ["wrong", "system"])
		await expect(client.request("session.preview", { sessionId, tail: 1 })).rejects.toMatchObject({
			code: "invalid",
			source: "worker",
		});
});

it("分叉回执必须属于刚登记的子会话，不能把根或未知路径交给窗口", async () => {
	const { session } = await fixture(false, [message(0)]);
	for (const path of [row.path, "unverified.branch"])
		await expect(session.historyController.forkSession(path)).rejects.toThrow(/fork/i);
});

it("同族尾页按需分片，过大不交付残页，撤权后不返回迟到内容", async () => {
	let allowed = true;
	let text = "文".repeat(50000);
	let owner = "child";
	const { ports, control, session } = await fixture(false, [message(0)], true, {
		allowed: () => allowed,
		async read() {
			const entries = [message(0, "not requested"), message(1, text)];
			if (text === "revoked") allowed = false;
			return {
				...empty,
				identity: { sessionId: owner, cwd: scope.cwd, agentId: scope.agentId, createdAt: 1 },
				entries,
				activeLeafId: "entry-1",
			};
		},
	});
	const family = ports.activeFamily()!;
	const read = () => family.preview("child", 1);
	await expect(family.preview("other", 1)).rejects.toThrow();
	await expect(control.request("session.preview", { sessionId: "child", tail: 129 })).rejects.toMatchObject({
		code: "invalid",
	});
	await expect(
		control.request("session.preview", { sessionId: "child", tail: 1 }, { requestId: "old" }),
	).rejects.toMatchObject({ code: "invalid" });
	expect(await read()).toMatchObject([{ message: { content: text } }]);
	text = "文".repeat(100000);
	expect(await family.preview("child", 2)).toEqual([]);
	owner = "other";
	await expect(read()).rejects.toThrow();
	owner = "child";
	text = "revoked";
	await expect(read()).rejects.toThrow("Inactive branch unavailable");
	expect(session.historyReader.readHistory()).toHaveLength(1);
	expect(family.canHandoff()).toBe(true);
});

it("同族翻页只向持锁 Worker 索取原修订，跨帧可连续回看，撤权及改树后原页失效", async () => {
	let allowed = true;
	let revision = 5;
	let revoke = false;
	const text = "文".repeat(50000);
	const { ports, session } = await fixture(false, [message(0), message(1)], true, {
		allowed: () => allowed,
		async read(id) {
			if (revoke) allowed = false;
			return {
				...empty,
				revision,
				identity: { sessionId: id, cwd: scope.cwd, agentId: scope.agentId, createdAt: 1 },
				entries: [message(0, text), message(1), message(2)],
				activeLeafId: "entry-2",
			};
		},
	});
	const family = ports.activeFamily()!;
	const last = await family.readWindow("child", { tail: true, limit: 2 });
	expect(last).toMatchObject({ total: 3, revision, entries: [{ entryId: "entry-1" }, { entryId: "entry-2" }] });
	const previous = () => family.readWindow("child", { offset: 0, limit: 1, revision: last.revision });
	expect((await previous()).entries).toMatchObject([{ entryId: "entry-0", message: { content: text } }]);
	revision++;
	await expect(previous()).rejects.toThrow();
	revision--;
	revoke = true;
	await expect(previous()).rejects.toThrow("Inactive branch unavailable");
	const active = await family.readWindow("s", { tail: true, limit: 1 });
	await session.historyController.switchBranch("entry-0");
	await expect(family.readWindow("s", { offset: 0, limit: 1, revision: active.revision })).rejects.toThrow(/Stale/);
});

it("原预览不能冒充分页，同族错位、错修订、缺行或越界页均不交付", async () => {
	const { control } = await connect({
		open: () => ({ sessionId: "s", position: 0 }),
		observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: "s", edges: [] } }),
		"session.view"() {
			const data = JSON.stringify({
				path: row.path,
				document: empty,
				state: { messageCount: 0 },
				queue: { paused: false, entries: [] },
				busy: false,
			});
			return { data, total: data.length, revision: 1 };
		},
		"session.preview": ({ sessionId }) => ({
			sessionId,
			entries: sessionId === "empty" ? [] : [{ type: "error", message: "error", timestamp: "now" }],
			...(sessionId !== "missing" && {
				page: {
					offset: sessionId === "shift" ? 2 : 1,
					total: sessionId === "overflow" ? 1 : 4,
					revision: sessionId === "stale" ? 2 : 1,
				},
			}),
		}),
		"session.release": () => ({ accepted: true }),
	});
	for (const sessionId of ["empty", "missing", "shift", "stale", "overflow"]) {
		await expect(
			control.request("session.preview", { sessionId, tail: 1, page: { offset: 1, revision: 1 } }),
		).rejects.toMatchObject({ code: "invalid", source: "worker" });
	}
	await expect(
		control.request("session.preview", { sessionId: "child", tail: 1, page: { offset: -1, revision: 1 } }),
	).rejects.toMatchObject({ code: "invalid", source: "control" });
});

it("同族交锁不能抢在命令回执、流式输出或待发消息之前", async () => {
	const { ports, session, refresh, setQueued } = await fixture(false, [message(0)]);
	const active = ports.activeFamily()!;
	expect(active.activeId).toBe("s");
	expect(active.canHandoff()).toBe(true);
	const rename = session.historyController.setName("new-title");
	expect(active.canHandoff()).toBe(false);
	await rename;
	expect(active.canHandoff()).toBe(true);
	await refresh();
	expect(active.canHandoff()).toBe(false);
	setQueued(true);
	await refresh();
	expect(active.canHandoff()).toBe(false);
	setQueued(false);
	await session.corePorts.turnControl.abort();
	expect(active.canHandoff()).toBe(true);
	await session.lifecycle.dispose();
	expect(active.canHandoff()).toBe(false);
});

it("待发消息阻止历史操作，后端提交后通知失败仍刷新视图但不伪造成功", async () => {
	const { session, setQueued, failNotification } = await fixture(false, [message(0), message(1)], true);
	const select = () => session.historyController.switchBranch("entry-0");
	setQueued(true);
	await expect(select()).rejects.toMatchObject({ code: "session_busy" });
	expect(session.conversationView!.readDocument().activeLeafId).toBe("entry-1");
	expect(session.queueController!.readQueueState().entries).toHaveLength(1);
	setQueued(false);
	await session.corePorts.turnControl.abort();
	failNotification();
	await expect(select()).rejects.toMatchObject({ code: "failed", source: "worker" });
	expect(session.conversationView!.readDocument()).toMatchObject({ activeLeafId: "entry-0", revision: 1 });
});

it("历史树命令按可见文档修订执行；过期、并发和忙碌时不提交，刷新后可重新选择", async () => {
	const { session, entries, update, refresh, control } = await fixture(false, [message(0), message(1)], true);
	const read = () => session.conversationView!.readDocument();
	const select = () => session.historyController.switchBranch("entry-0");
	update([...entries, message(2)]);
	await expect(select()).rejects.toMatchObject({ code: "session_busy" });
	expect(read().activeLeafId).toBe("entry-2");
	await refresh();
	await expect(select()).rejects.toMatchObject({ code: "session_busy" });
	await expect(
		control.request("session.command", {
			kind: "history",
			revision: read().revision,
			input: { action: "switchBranch", id: "entry-0" },
		}),
	).resolves.toEqual({ value: { busy: true } });
	await refresh();
	expect(read().activeLeafId).toBe("entry-2");
	const switched = select();
	expect(session.executionController.isBusy()).toBe(true);
	await expect(select()).rejects.toMatchObject({ code: "session_busy" });
	await expect(switched).resolves.toEqual({ leafId: "entry-0" });
	expect(session.executionController.isBusy()).toBe(false);
	expect(read().activeLeafId).toBe("entry-0");
});

it("大历史冷开分段保留超帧正文和顺序，追加时只替换尾部", async () => {
	const text = "A🌊".repeat(128 * 1024);
	const original = Array.from({ length: 46 }, (_, i) => message(i, `${i}:${text}`));
	const { session, ports, refresh, update } = await fixture(false, original);
	const view = session.conversationView!.readDocument();
	expect(view.entries).toEqual(original);
	update([...original, message(46, "追加")]);
	await refresh();
	expect(session.conversationView!.readDocument().entries[0] === view.entries[0]).toBe(true);
	expect(ports.activeFamily()!.read("s", 2)).toMatchObject([
		{ message: { content: `45:${text}` } },
		{ message: { content: "追加" } },
	]);
	expect(session.historyReader.readHistory()).toHaveLength(47);
}, 30000);

it.each(["revision", "start", "count", "missing", "short"])("跨段 %s 不一致不能交付部分历史", async (fault) => {
	const header = {
		path: "file",
		document: empty,
		state: { messageCount: 2 },
		busy: false,
		queue: { entries: [], paused: false },
	};
	let released = false;
	await expect(
		connect({
			open: () => ({ sessionId: "s", position: 0 }),
			observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: "s", edges: [] } }),
			"session.view"({ start }) {
				const data = JSON.stringify(!start ? [header, [message(0)]] : fault === "short" ? [] : [message(1)]);
				return {
					data,
					total: data.length,
					revision: start && fault === "revision" ? 2 : 1,
					...(start && fault === "missing"
						? {}
						: {
								segment: {
									start: start && fault !== "start" ? start : 0,
									end: start ? 2 : 1,
									count: start && fault === "count" ? 3 : 2,
								},
							}),
				};
			},
			"session.release"() {
				released = true;
				return { accepted: true };
			},
		}),
	).rejects.toThrow(/Worker/);
	expect(released).toBe(true);
});

it("五千条历史未变时反复更新执行状态和读取尾页，不再扫描或复制原前缀", async () => {
	const { session, ports, reads, refresh } = await fixture();
	const original = session.conversationView!.readDocument();
	const full = session.historyReader.readHistory();
	expect(full).toHaveLength(5000);
	const tail = () => ports.activeFamily()!.read("s", 40);
	expect(tail()).toEqual(full.slice(-40));
	let headReads = 0;
	const first = original.entries[0];
	const id = first.id;
	Object.defineProperty(first, "id", {
		get: () => {
			headReads++;
			return id;
		},
	});
	const arrays = new Set([original.entries]);
	for (let i = 0; i < 10; i++) {
		await refresh();
		expect(session.executionController.isBusy()).toBe(i % 2 === 0);
		expect(tail()).toEqual(full.slice(-40));
		arrays.add(session.conversationView!.readDocument().entries);
	}
	expect({ workerReads: reads(), headReads, arrays: arrays.size }).toEqual({
		workerReads: 0,
		headReads: 0,
		arrays: 1,
	});
});

it("改名与切换活动叶不复用旧元数据，追加和替换前缀后完整历史及尾页一致", async () => {
	const { session, ports, update, entries, refresh } = await fixture();
	const read = () => session.conversationView!.readDocument();
	const original = read();
	await session.historyController.setName("新标题");
	expect(read().name).toBe("新标题");
	expect(original.name).toBeUndefined();
	expect(read().entries === original.entries).toBe(true);
	const next = [...entries, message(entries.length)];
	update(next);
	await refresh();
	expect(original.entries).toHaveLength(5000);
	expect(read().entries).toHaveLength(5001);
	expect(ports.activeFamily()!.read("s", 1)).toMatchObject([{ message: { content: "正文 5000" } }]);
	update(next, "entry-10");
	await refresh();
	expect(session.historyReader.readHistory()).toHaveLength(11);
	expect(ports.activeFamily()!.read("s", 1)).toMatchObject([{ message: { content: "正文 10" } }]);
	update([message(0, "替换"), ...next.slice(1)]);
	await refresh();
	const full = session.historyReader.readHistory();
	expect(full[0]).toMatchObject({ message: { content: "替换" } });
	expect(ports.activeFamily()!.read("s", 40)).toEqual(full.slice(-40));
});

it("交锁失败不能抹掉归属或恢复正文访问，原句柄重试成功后释放目录", async () => {
	const { session, ports } = await fixture(true);
	const pending = session.lifecycle.dispose();
	expect(() => session.conversationView!.readDocument()).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await expect(pending).rejects.toThrow("Worker release rejected");
	expect(() => ports.activeFamily()!.read("s", 1)).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await session.lifecycle.dispose();
	expect(ports.activeFamily()).toBeUndefined();
});

it("撤权后旧句柄不可读，目录只保留未交锁的归属信息", async () => {
	const { session, ports, control } = await fixture();
	const live = ports.activeFamily()!;
	expect(live.rows[0].firstMessage).toBe("start");
	control.close();
	expect(() => live.read("s", 1)).toThrow();
	expect(() => session.historyReader.readHistory()).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await session.lifecycle.dispose();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
});
