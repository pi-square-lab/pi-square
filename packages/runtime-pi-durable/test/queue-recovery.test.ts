import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createAssistantMessageEventStream } from "@pi-square/ai";
import type { RuntimeRecalledQueuedMessage, SessionEvent } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { readDurableHistoryWindow, verifyDurableFamilyBackup } from "../src/index.js";
import { acquireFamily } from "../src/storage/lease.js";
import { openQueue, reply, type Scenario, sessionId } from "./queue-fixture.js";

async function fixture(scenario: Scenario = {}) {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/queue");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "session-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const open = async (path?: string) => {
		const run = await openQueue(directory, scenario, path);
		onTestFinished(() => run.host.close());
		return run;
	};
	return { ...(await open()), directory, open };
}

it("受限产品在写入 Inbox 前拒绝不支持的消息，不暂停或占用后续消息 ID", async () => {
	const held = createAssistantMessageEventStream();
	let first = true;
	const { session, calls, control, host, open } = await fixture({
		response: () => {
			if (!first) return reply();
			first = false;
			return held;
		},
		acceptsPrompt: (input) => !input.images?.length,
	});
	const active = session.prompt("first");
	await expect.poll(() => calls.length).toBe(1);
	const input = {
		text: "next",
		messageId: "same-id",
		images: [{ type: "image" as const, mimeType: "image/png", data: "AA==" }],
	};
	await expect(session.prompt({ ...input, streamingBehavior: "followUp" })).rejects.toThrow(
		"Unsupported Durable product input",
	);
	await expect(host.queuePromptIfRunning(sessionId, input)).rejects.toThrow("Unsupported Durable product input");
	expect(control.read().ids).toEqual([]);
	for await (const event of reply()) held.push(event);
	expect((await active).status).toBe("completed");
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	expect((await next.session.prompt({ text: "next", messageId: "same-id" })).status).toBe("completed");
	expect(next.session.readMessages()).toHaveLength(4);
});

it("仅直发的输入在暂停时不入队，恢复后同键可提交，重提不重新排队", async () => {
	const { session, control, calls, host } = await fixture({
		acceptsPrompt: (input) => (input.text === "bound" ? "direct" : true),
	});
	const input = { text: "bound", messageId: "one" };
	await control.change(0, { kind: "pause" });
	await expect(session.prompt(input)).rejects.toThrow("Unsupported queued product input");
	expect(control.read().ids).toEqual([]);
	await host.resumeQueue(sessionId);
	const first = await session.prompt(input);
	expect(first.status).toBe("completed");
	await control.change(control.read().revision, { kind: "pause" });
	expect(await session.prompt(input)).toEqual(first);
	expect(calls).toHaveLength(1);
});

it("队列模型经冷重开与召回保持原键，批量放置也不合并不同选择", async () => {
	const { host, session, open, control } = await fixture({ acceptsPrompt: () => true });
	await control.change(0, { kind: "pause" });
	const input = { text: "other", messageId: "b", modelKey: "fixture/other", streamingBehavior: "followUp" as const };
	await session.prompt({ text: "default", messageId: "a", streamingBehavior: "followUp" });
	const queued = await session.prompt(input);
	await session.prompt({ ...input, messageId: "c", text: "draft" });
	await session.prompt({ ...input, messageId: "d", text: "main", modelKey: "fixture/queue" });
	const ids = control.read().ids;
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	expect(next.host.getQueueState(sessionId).paused).toBe(true);
	expect(next.control.read().ids).toEqual(ids);
	expect(await next.session.prompt(input)).toMatchObject({ status: "queued", queueItemId: queued.queueItemId });
	await expect(next.session.prompt({ ...input, modelKey: "fixture/queue" })).rejects.toThrow(/conflict/);
	await expect(next.host.recallQueuedMessageAsync(sessionId, ids[2])).resolves.toMatchObject({
		id: ids[2],
		messageId: "c",
		text: "draft",
		modelKey: input.modelKey,
	});
	expect(next.calls).toEqual([]);
	await next.host.updateSettings(sessionId, { followUpMode: "all" });
	await next.host.resumeQueue(sessionId);
	await expect.poll(() => next.session.readMessages().length).toBe(6);
	expect(next.models).toEqual(["fixture/queue", "fixture/other", "fixture/queue"]);
	expect(next.bindings).toEqual(["default", "other", "main"]);
	await next.host.close();
	const reopened = await open(path);
	expect((await reopened.session.prompt(input)).status).toBe("completed");
	expect(reopened.calls).toEqual([]);
});

it("暂停后立即发送后排指定模型的消息，随后仍以默认模型执行原队首", async () => {
	const { host, session, control, models, bindings } = await fixture({ acceptsPrompt: () => true });
	await control.change(0, { kind: "pause" });
	await session.prompt({ text: "default", streamingBehavior: "followUp" });
	await session.prompt({ text: "priority", modelKey: "fixture/other", streamingBehavior: "followUp" });
	expect(await host.sendQueuedMessageNow(sessionId, control.read().ids[1])).toBe("started");
	await expect.poll(() => session.readMessages().length).toBe(4);
	expect(bindings).toEqual(["priority", "default"]);
	expect(models).toEqual(["fixture/other", "fixture/queue"]);
});

it("未显式允许的模型及推理覆盖不入队，拒绝后同键仍可排队", async () => {
	const { session, control } = await fixture();
	await control.change(0, { kind: "pause" });
	const input = { text: "next", messageId: "key", streamingBehavior: "followUp" as const };
	await expect(session.prompt({ ...input, modelKey: "fixture/other" })).rejects.toThrow(/queued model override/);
	expect(control.read().ids).toEqual([]);
	expect((await session.prompt(input)).status).toBe("queued");
	const allowed = await fixture({ acceptsPrompt: () => true });
	await allowed.control.change(0, { kind: "pause" });
	await expect(allowed.session.prompt({ ...input, modelKey: "fixture/other", reasoning: "high" })).rejects.toThrow(
		/queued model override/,
	);
	expect(allowed.control.read().ids).toEqual([]);
});

it("推理覆盖须同时显式授权、指定模型并通过级别格式检查，拒绝不占用输入键", async () => {
	const input = {
		text: "draft",
		messageId: "draft",
		modelKey: "fixture/other",
		reasoning: "high",
		streamingBehavior: "followUp" as const,
	};
	const implicit = await fixture({ queuedReasoning: true });
	await implicit.control.change(0, { kind: "pause" });
	await expect(implicit.session.prompt(input)).rejects.toThrow(/queued model override/);
	const { session, control } = await fixture({ queuedReasoning: true, acceptsPrompt: () => true });
	await control.change(0, { kind: "pause" });
	await expect(session.prompt({ ...input, modelKey: undefined })).rejects.toThrow(/queued model override/);
	for (const reasoning of ["", "HIGH", "2high", "high ", "high/low", "a".repeat(33)])
		await expect(session.prompt({ ...input, reasoning })).rejects.toThrow(/queued model override/);
	expect(control.read().ids).toEqual([]);
	expect((await session.prompt({ ...input, reasoning: `a-0_${"b".repeat(28)}` })).status).toBe("queued");
});

it("推理覆盖随原输入冷重开、召回和优先发送；none 不等于 off，后续普通消息仍用默认模型", async () => {
	const { host, session, control, open } = await fixture({ queuedReasoning: true, acceptsPrompt: () => true });
	await control.change(0, { kind: "pause" });
	const input = {
		text: "reason",
		messageId: "b",
		modelKey: "fixture/other",
		reasoning: "high",
		streamingBehavior: "followUp" as const,
	};
	await session.prompt({ ...input, text: "first", messageId: "a", reasoning: "none" });
	const queued = await session.prompt(input);
	await session.prompt({ ...input, text: "recall", messageId: "c", reasoning: "low" });
	await session.prompt({ ...input, text: "disabled", messageId: "d", reasoning: "off" });
	await session.prompt({ text: "default", streamingBehavior: "followUp" });
	const ids = control.read().ids;
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	expect(next.control.read().ids).toEqual(ids);
	expect(await next.session.prompt(input)).toMatchObject({ status: "queued", queueItemId: queued.queueItemId });
	await expect(next.session.prompt({ ...input, reasoning: "low" })).rejects.toThrow(/conflict/);
	await expect(next.host.recallQueuedMessageAsync(sessionId, ids[2])).resolves.toMatchObject({
		id: ids[2],
		messageId: "c",
		text: "recall",
		modelKey: input.modelKey,
		reasoning: "low",
	});
	expect(next.calls).toEqual([]);
	await next.host.updateSettings(sessionId, { followUpMode: "all" });
	expect(await next.host.sendQueuedMessageNow(sessionId, ids[1])).toBe("started");
	await expect.poll(() => next.session.readMessages().length).toBe(8);
	expect(next.bindings).toEqual(["reason", "first", "disabled", "default"]);
	expect(next.models).toEqual(["fixture/other", "fixture/other", "fixture/other", "fixture/queue"]);
	expect(next.reasoning).toEqual(["high", "none", undefined, undefined]);
	await next.host.close();
	const done = await open(path);
	expect((await done.session.prompt(input)).status).toBe("completed");
	expect(done.calls).toEqual([]);
});

it("撤销推理覆盖或不再允许原级别时，重开保留原消息且不发起模型调用", async () => {
	let granted = true;
	const scenario: Scenario = {
		queuedReasoning: true,
		acceptsPrompt: (request) => granted && request.reasoning === "high",
	};
	const { host, session, control, open } = await fixture(scenario);
	await control.change(0, { kind: "pause" });
	await session.prompt({ text: "first", modelKey: "fixture/other", reasoning: "high", streamingBehavior: "steer" });
	const path = session.sessionPath!;
	const before = control.read();
	await host.close();
	delete scenario.queuedReasoning;
	const limited = await open(path);
	await expect(limited.host.resumeQueue(sessionId)).rejects.toThrow(/queued model unavailable/);
	expect(limited.control.read()).toEqual(before);
	expect(limited.calls).toEqual([]);
	await limited.host.close();
	scenario.queuedReasoning = true;
	const next = await open(path);
	granted = false;
	await expect(next.host.sendQueuedMessageNow(sessionId, before.ids[0])).rejects.toThrow(/queued model unavailable/);
	expect(next.control.read()).toEqual(before);
	expect(next.calls).toEqual([]);
	granted = true;
	await next.host.resumeQueue(sessionId);
	await expect.poll(() => next.reasoning).toEqual(["high"]);
});

it("实际绑定静默关闭指定推理时不允许直接派发或消费已排队的消息", async () => {
	const { host, session, control, calls } = await fixture({ queuedReasoning: true, acceptsPrompt: () => true });
	const input = { text: "no downgrade", modelKey: "fixture/queue", reasoning: "high", messageId: "held" };
	await expect(session.prompt(input)).rejects.toThrow(/unavailable/);
	await control.change(0, { kind: "pause" });
	await session.prompt({ ...input, streamingBehavior: "followUp" });
	const before = control.read();
	await expect(host.resumeQueue(sessionId)).rejects.toThrow(/unavailable/);
	expect(control.read()).toEqual(before);
	expect(session.readMessages()).toEqual([]);
	expect(calls).toEqual([]);
	await expect(control.change(before.revision, { kind: "recall", id: before.ids[0] })).resolves.toMatchObject(input);
});

it("模型被撤权或目录误回退时保留原提交，不派发给默认模型", async () => {
	let granted = true;
	const { session, control, host, calls } = await fixture({ acceptsPrompt: () => granted });
	await control.change(0, { kind: "pause" });
	const input = {
		text: "missing",
		messageId: "key",
		modelKey: "fixture/missing",
		streamingBehavior: "followUp" as const,
	};
	await session.prompt(input);
	const before = control.read();
	granted = false;
	await expect(host.resumeQueue(sessionId)).rejects.toThrow(/queued model unavailable/);
	expect(control.read()).toEqual(before);
	granted = true;
	await expect(host.sendQueuedMessageNow(sessionId, before.ids[0])).rejects.toThrow(/unavailable/);
	expect(control.read()).toEqual(before);
	expect(session.readMessages()).toEqual([]);
	expect(calls).toEqual([]);
	await expect(control.change(before.revision, { kind: "recall", id: before.ids[0] })).resolves.toMatchObject({
		modelKey: input.modelKey,
	});
});

it("预算与 Inbox 事务一致：并发只接纳一项，已提交键可重提，拒绝项未占键", async () => {
	const { session, control, host, calls, open } = await fixture({ maxQueueBytes: 1024 });
	await control.change(0, { kind: "pause" });
	const path = session.sessionPath!;
	const inputs = ["a", "b"].map((messageId) => ({
		messageId,
		text: "汉".repeat(210),
		streamingBehavior: "followUp" as const,
	}));
	const results = await Promise.allSettled(inputs.map((input) => session.prompt(input)));
	expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
	const accepted = results.findIndex((r) => r.status === "fulfilled");
	const rejected = inputs[1 - accepted];
	const before = control.read();
	expect(before.ids).toHaveLength(1);
	expect(await session.prompt(inputs[accepted])).toMatchObject({ status: "queued", queueItemId: before.ids[0] });
	await expect(session.prompt(rejected)).rejects.toThrow("queue capacity");
	expect(control.read()).toEqual(before);
	expect(calls).toEqual([]);
	await host.close();
	const next = await open(path);
	expect(next.control.read().ids).toEqual(before.ids);
	expect((await next.host.recallQueuedMessageAsync(sessionId, before.ids[0]))?.text).toBe(inputs[accepted].text);
	expect((await next.session.prompt({ ...rejected, text: "edited" })).status).toBe("queued");
	expect(await next.host.clearQueueAsync(sessionId)).toEqual({ steering: [], followUp: ["edited"] });
	expect(next.calls).toEqual([]);
});

it("旧队列超出新宿主回执预算时，在移除前拒绝撤回和清空", async () => {
	const scenario: Scenario = {};
	const { session, control, host, open } = await fixture(scenario);
	await control.change(0, { kind: "pause" });
	await session.prompt({ text: "海".repeat(600), streamingBehavior: "followUp" });
	const path = session.sessionPath!;
	await host.close();
	scenario.maxQueueBytes = 1024;
	const next = await open(path);
	const before = next.control.read();
	await expect(next.host.recallQueuedMessageAsync(sessionId, before.ids[0])).rejects.toThrow("queue capacity");
	await expect(next.host.clearQueueAsync(sessionId)).rejects.toThrow("queue capacity");
	expect(next.control.read()).toEqual(before);
	expect(next.host.getQueueState(sessionId).entries[0].displayText).toBe("海".repeat(600));
	expect(await next.host.removeQueuedMessageAsync(sessionId, before.ids[0])).toBe(true);
	expect(next.control.read().ids).toEqual([]);
});

it("同栈重排把 B 放到压缩之后，立即发送 B 必须拒绝，不能绑定 B 却消费 A", async () => {
	const { host, session, control, bindings, calls } = await fixture();
	await control.change(0, { kind: "pause" });
	for (const text of ["A", "B"]) await session.prompt({ text, streamingBehavior: "followUp" });
	await host.queueSessionContextCompactionAsync(sessionId);
	const [a, b, compact] = control.read().ids;
	const reorder = host.reorderQueuedMessagesAsync(sessionId, [a, compact, b]);
	const promote = host.sendQueuedMessageNow(sessionId, b);
	await Promise.all([reorder, expect(promote).rejects.toThrow()]);
	expect(control.read().ids).toEqual([a, compact, b]);
	expect(host.getQueueState(sessionId).paused).toBe(true);
	expect(bindings).toEqual([]);
	expect(calls).toEqual([]);
});

it("排队压缩策略拒绝，发布一次失败回执并继续后置消息", async () => {
	const held = createAssistantMessageEventStream();
	let summaries = 0;
	const { host, session, calls } = await fixture({
		response: (index) => (index === 2 ? held : reply()),
		summarize() {
			summaries++;
			throw new Error("private summary failure");
		},
	});
	const events: SessionEvent[] = [];
	session.subscribe((event) => events.push(event));
	await session.prompt("seed");
	const first = session.prompt("working");
	await expect.poll(() => calls.length).toBe(2);
	await host.queueSessionContextCompactionAsync(sessionId);
	await session.prompt({ text: "later", streamingBehavior: "followUp" });
	for await (const event of reply()) held.push(event);
	expect((await first).status).toBe("completed");
	await expect
		.poll(() => events.some((event) => event.type === "error" || event.type === "compaction.end"))
		.toBe(true);
	expect(summaries).toBe(1);
	expect(events.filter((event) => event.type === "compaction.end")).toMatchObject([
		{ success: false, reason: "manual", errorMessage: expect.stringMatching(/\S/) },
	]);
	expect(JSON.stringify(events)).not.toContain("private summary failure");
	await expect.poll(() => calls[2]).toContain("later");
	expect(session.readDocument().entries.some((entry) => entry.type === "compaction")).toBe(false);
});

it("前轮终态同步取回 A，之后 B 获取模型绑定失败也必须交还已撤回草稿", async () => {
	const held = createAssistantMessageEventStream();
	const { host, session, calls, control, bindings } = await fixture({
		response: () => held,
		acquire(text) {
			if (text === "B") throw new Error("Binding unavailable");
		},
	});
	const first = session.prompt("working");
	await expect.poll(() => calls.length).toBe(1);
	for (const text of ["A", "B"]) await session.prompt({ text, messageId: text, streamingBehavior: "followUp" });
	const [a, b] = control.read().ids;
	let recall: Promise<RuntimeRecalledQueuedMessage | null> | undefined;
	session.subscribe((event) => {
		if (event.type === "conversation.turn.completed") recall ??= host.recallQueuedMessageAsync(sessionId, a);
	});
	for await (const event of reply()) held.push(event);
	await first;
	if (!recall) throw new Error("No completed turn");
	await expect(recall).resolves.toMatchObject({ id: a, text: "A", messageId: "A" });
	await expect.poll(() => bindings).toContain("B");
	expect(control.read().ids).toEqual([b]);
	expect(calls).toHaveLength(1);
});

it.each(["isolated", "model"])("指定优先的用户消息保留在原 Inbox，工具返回后另取租约：%s", async (mode) => {
	let started = false;
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const { host, session, bindings, calls, models } = await fixture({
		isolateInput: (text) => mode === "isolated" && text === "scheduled",
		acceptsPrompt: mode === "model" ? () => true : undefined,
		response: (index) => reply(index === 1),
		operations: {
			subject: "owner",
			tools: [{ name: "render", description: "Render", parameters: { type: "object" }, target: "fixture:v1" }],
			async start({ operationId }) {
				started = true;
				await gate;
				return { operationId, status: "succeeded" };
			},
			async cancel() {
				throw new Error("Unexpected cancellation");
			},
			async get() {
				throw new Error("Unexpected lookup");
			},
		},
	});
	const first = session.prompt("scheduled");
	try {
		await expect.poll(() => started).toBe(true);
		const item = await host.queuePromptIfRunning(sessionId, {
			text: "interactive",
			messageId: "user",
			...(mode === "model" && { modelKey: "fixture/other", streamingBehavior: "steer" as const }),
		});
		if (item.status !== "queued" || !item.id) throw new Error("Expected queued input");
		await host.sendQueuedMessageNow(sessionId, item.id);
	} finally {
		finish();
	}
	expect((await first).status).toBe("completed");
	await expect.poll(() => calls.length).toBe(3);
	expect(calls[1]).not.toContain("interactive");
	expect(calls[2]).toContain("interactive");
	expect(bindings).toEqual(["scheduled", "interactive"]);
	expect(models).toEqual(["fixture/queue", "fixture/queue", mode === "model" ? "fixture/other" : "fixture/queue"]);
});

it("受管操作执行中清空后续消息，成功提交后新消息不应被永久暂停", async () => {
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let started = false;
	const { host, session, calls } = await fixture({
		response: (index) => reply(index === 1),
		operations: {
			subject: "isolated",
			tools: [{ name: "render", description: "Render", parameters: { type: "object" }, target: "fixture:v1" }],
			async start({ operationId }) {
				started = true;
				await gate;
				return { operationId, status: "succeeded" };
			},
			async cancel() {
				throw new Error("Unexpected cancellation");
			},
			async get() {
				throw new Error("Unexpected lookup");
			},
		},
	});
	const first = session.prompt("render");
	try {
		await expect.poll(() => started).toBe(true);
		await session.prompt({ text: "discard", streamingBehavior: "followUp" });
		expect(await host.clearQueueAsync(sessionId)).toEqual({ steering: [], followUp: ["discard"] });
	} finally {
		finish();
	}
	expect((await first).status).toBe("completed");
	expect((await session.prompt("fresh")).status).toBe("completed");
	expect(calls).toHaveLength(3);
	expect(calls[2]).toContain("fresh");
	expect(host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
});

async function submissions(directory: string, path: string) {
	const lease = await acquireFamily(directory, sessionId, path);
	try {
		return await lease.offline(async (copy) => {
			const storage = await openNodeSqliteStorage(copy);
			try {
				const page = await storage.scanSubmissions({ order: "ascending" }, 10, undefined, ctx);
				return page.items.map(({ id, requestId, status, reason }) => ({ id, requestId, status, reason }));
			} finally {
				await storage.close(ctx);
			}
		});
	} finally {
		await lease.release();
	}
}

it("首条撤回真实提交后强退，重开只完成原集合、保留已提交历史和后续新消息", async () => {
	const { host, session, directory, open } = await fixture();
	await session.prompt({ text: "seed", messageId: "seed" });
	const path = session.sessionPath;
	if (!path) throw new Error("Missing queue database");
	await host.close();
	// SQLite 在 COMMIT 后才调用 receive。停在第一条撤回已提交、其余两条仍在 Inbox 的窗口。
	const script = `
		import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
		import { openQueue, sessionId } from "./queue-fixture.ts";
		const { host, session, control } = await openQueue(process.argv[1], {}, process.argv[2]);
		await control.change(control.read().revision, {kind:"pause"});
		for (const text of ["A", "B", "C"]) await session.prompt({ text, messageId:text, streamingBehavior:"followUp" });
		const commit = SqliteStorage.prototype.commit;
		SqliteStorage.prototype.commit = function(batches, receive, context) {
			const withdraw = batches.some(batch => batch.some(w => w.type === "submission" && w.value.status === "unanswered" && w.value.reason === "aborted"));
			return commit.call(this, batches, withdraw ? () => process.exit(77) : receive, context);
		};
		await host.clearQueueAsync(sessionId);
		throw new Error("Missing clear interruption");
	`;
	const child = spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script, directory, path],
		{
			cwd: import.meta.dirname,
			env: { SystemRoot: process.env.SystemRoot },
			encoding: "utf8",
			timeout: 15000,
			killSignal: "SIGKILL",
		},
	);
	if (child.error) throw child.error;
	expect(child.status, child.stderr).toBe(77);
	const wal = await readFile(`${path}-wal`);
	expect(wal.byteLength).toBeGreaterThan(0);
	const before = await submissions(directory, path);
	const restored = await verifyDurableFamilyBackup(directory, sessionId, path);
	expect(restored).toMatchObject([{ id: sessionId, firstMessage: "seed" }]);
	const preview = await readDurableHistoryWindow(directory, sessionId, path);
	expect(preview.total).toBe(2);
	expect(await submissions(directory, path)).toEqual(before);
	expect(await readFile(`${path}-wal`)).toEqual(wal);
	expect(before).toMatchObject([
		{ requestId: "user:seed", status: "done" },
		{ requestId: "user:A", status: "unanswered", reason: "aborted" },
		{ requestId: "user:B", status: "queued" },
		{ requestId: "user:C", status: "queued" },
	]);
	const reopened = await open(path);
	expect(reopened.host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
	expect(reopened.calls).toEqual([]);
	expect((await reopened.session.prompt({ text: "fresh", messageId: "fresh" })).status).toBe("completed");
	expect(reopened.calls).toHaveLength(1);
	await reopened.host.close();
	const after = await submissions(directory, path);
	expect(after).toMatchObject([
		before[0],
		...before.slice(1).map((row) => ({ ...row, status: "unanswered", reason: "aborted" })),
		{ requestId: "user:fresh", status: "done" },
	]);
}, 25000);
