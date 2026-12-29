import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type StreamFunction,
} from "@pi-square/ai";
import { RuntimeHost, RuntimeModel } from "@pi-square/runtime-core";
import { PassthroughContextStrategy } from "@pi-square/runtime-core/kernel";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createDurableSessionBackend,
	type ManualChildRequest,
	type ManualChildRow,
	type ManualChildren,
	manualChildTool,
	manualTeamTool,
} from "../index.js";
import { type Round, rounds } from "./contracts.js";
import { model, reply } from "./fixture.js";
import { preflightChildren } from "./index.js";
import { manualPolicy } from "./manual.js";

const team = { reviewer: "Review only", analyst: "Analyze only", planner: "Plan only" };
const dispatch = (type: string) => ({ action: "dispatch", tasks: [{ type, summary: type, prompt: `${type} input` }] });

async function fixture(approve: ManualChildren["approve"], revoked = new AbortController().signal) {
	const directory = await mkdtemp(join(import.meta.dirname, ".pi-square-manual-"));
	const config = { sessionId: "parent", cwd: directory, executionMode: "sandbox" as const };
	const models = [model, { ...model, id: "other" }];
	const approvals: ManualChildRequest[] = [];
	const calls: Context[] = [];
	let result: string | undefined;
	let request: Record<string, unknown>;
	let instructions: ManualChildren["instructions"] = team;
	let rows: readonly ManualChildRow[] = [];
	let history!: () => Promise<Round[]>;
	let stop!: Parameters<ManualChildren["changed"]>[1];
	let read!: Parameters<ManualChildren["changed"]>[2];
	const host = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				const runtime = new RuntimeModel({
					initialModel: model,
					initialThinkingLevel: "off",
					catalog: {
						refresh() {},
						listAvailable: () => models,
						find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
					},
					credentials: { resolve: async () => "isolated", refreshAuth: async () => undefined },
				});
				const tool = typeof instructions === "string" ? manualChildTool : manualTeamTool;
				return {
					...config,
					agentId: "fixture",
					revision: "fixture",
					model: runtime,
					historyTree: true,
					attachSession(session) {
						history = () => session.root.commit(rounds, ctx);
					},
					children: manualPolicy({
						instructions,
						revoked,
						approve(request, signal) {
							approvals.push(request);
							return approve(request, signal);
						},
						changed(items, interrupt, result) {
							rows = items;
							stop = interrupt;
							read = result;
							return {
								source: "tool",
								type: "session.extension",
								extensionId: "fixture",
								event: "rows",
								payload: rows,
							};
						},
					}),
					product: {
						async acquire(context) {
							return {
								modelBinding: await runtime.bind(context),
								snapshot: {
									id: context.operationId,
									instructions: [],
									tools: new Map([[tool.name, tool]]),
									toolPolicy: { authorize: async () => true },
									contextProviders: [],
									contextStrategy: new PassthroughContextStrategy(),
									tokenBudget: 32000,
									reservedOutputTokens: 2048,
									observers: [],
								},
								async release() {},
							};
						},
					},
					stream(_, context) {
						calls.push(context);
						const last = context.messages.at(-1);
						if (last?.role === "user") return reply(request);
						if (last?.role === "toolResult" && last.content[0]?.type === "text") result = last.content[0].text;
						return reply("parent answer");
					},
					async dispose() {},
				};
			},
		}),
	});
	onTestFinished(async () => {
		await host.close();
		await rm(directory, { recursive: true, force: true });
	});
	return {
		approvals,
		calls,
		rows: () => rows,
		history: () => history(),
		read: (id: string) => read(id),
		stop: (id: string) => stop([id]),
		async open(sessionPath?: string, policy: ManualChildren["instructions"] = team) {
			instructions = policy;
			const session = await host.createConversation({ ...config, sessionPath });
			return {
				session,
				path: session.sessionPath!,
				close: () => host.disposeSession(config.sessionId),
				async send(action: Record<string, unknown>, messageId?: string, modelKey?: string) {
					result = undefined;
					request = action;
					await session.prompt({ text: "private parent context", messageId, modelKey });
					return result;
				},
			};
		},
	};
}

function answer(...texts: string[]) {
	const stream = createAssistantMessageEventStream();
	const message = createAssistantMessage({ model: model.id, api: model.api, provider: model.provider });
	message.usage.input = 2;
	message.usage.output = texts.length;
	for (const text of texts) message.content.push({ type: "text", text });
	stream.push({ type: "done", reason: "stop", message });
	return stream;
}

it("同支追加逐次批准完整文本，按原子任务汇总结果、用量，冷开和重提不重发", async () => {
	const frames: Context[] = [];
	const run = await fixture(async ({ prompt }) =>
		prompt === "deny"
			? undefined
			: (_, frame) => {
					frames.push(frame);
					return answer("answer:", prompt);
				},
	);
	const first = await run.open();
	await first.send(dispatch("analyst"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [{ id }] = run.rows();
	const item = { action: "append", id, prompt: "next", summary: "additional analysis" };
	await expect(first.send(item, "different", "local/other")).resolves.toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(1);
	await expect(first.send({ ...item, prompt: "deny" }, "declined", "local/test")).resolves.toContain("CHILD_DENIED");
	expect(run.approvals.at(-1)).toMatchObject({
		role: "analyst",
		prior: [{ prompt: "analyst input", answer: "answer:analyst input" }],
	});
	await first.send(item, "next");
	await expect
		.poll(run.rows)
		.toMatchObject([
			{ id, summary: item.summary, status: "completed", resultCount: 2, usage: { input: 4, output: 4 } },
		]);
	expect(frames[1]).toMatchObject({
		messages: [
			{ role: "user", content: "analyst input" },
			{ role: "assistant", content: [{ text: "answer:" }, { text: "analyst input" }] },
			{ role: "user", content: "next" },
		],
		tools: [],
	});
	expect(await run.read(id)).toBe("answer:next");
	const rows = run.rows();
	await first.close();
	const next = await run.open(first.path);
	expect(run.rows()).toEqual(rows);
	await next.send(item, "next");
	await next.send({ action: "append", id, prompt: "last" });
	await expect.poll(run.rows).toMatchObject([{ id, status: "completed", resultCount: 3, summary: item.summary }]);
	expect(run.approvals.at(-1)).toMatchObject({
		summary: item.summary,
		prior: [
			{ prompt: "analyst input", answer: "answer:analyst input" },
			{ prompt: "next", answer: "answer:next" },
		],
	});
	expect(run.approvals).toHaveLength(4);
	expect(frames).toHaveLength(3);
	expect(JSON.stringify(frames)).not.toMatch(/private parent context|deny/);
	expect(await next.send({ action: "result", id })).toBe("answer:last");
});

it("编辑隐藏追加轮时只显示此前用量和正文，不把隐藏内容发去审批；切回可续接", async () => {
	const run = await fixture(
		async ({ prompt }) =>
			() =>
				answer(`result ${prompt}`),
	);
	const first = await run.open();
	await first.send(dispatch("reviewer"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [initial] = run.rows();
	const add = { action: "append", id: initial.id, prompt: "private addition" };
	const count = first.session.readDocument().entries.length;
	await first.send(add);
	await expect.poll(run.rows).toMatchObject([{ resultCount: 2, usage: { input: 4 } }]);
	const old = first.session.readDocument().entries[count].id;
	await first.session.navigateForEdit(old);
	await expect(first.send(add)).resolves.toContain("CHILD_DENIED");
	expect(run.rows()).toEqual([initial]);
	expect(await run.read(initial.id)).toBe("result reviewer input");
	await first.close();
	const next = await run.open(first.path);
	expect(run.rows()).toEqual([initial]);
	await expect(next.send(add)).resolves.toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(2);
	await next.session.switchBranch(old);
	await next.send({ ...add, prompt: "again" });
	await expect.poll(run.rows).toMatchObject([{ resultCount: 3, usage: { input: 6 } }]);
});

it("等待追加审批时仍可核对原收据；撤权后的迟到许可不能提交新轮", async () => {
	const grant = new AbortController();
	let entered!: () => void;
	const pending = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let finish!: () => void;
	const consent = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const run = await fixture(async ({ prior }) => {
		if (prior) {
			entered();
			await consent;
		}
		return () => reply("first");
	}, grant.signal);
	const first = await run.open();
	await first.send(dispatch("planner"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [{ id }] = run.rows();
	const item = { action: "append", id, prompt: "more" };
	for (const change of [{ mode: "immediate" }, { mode: "queue" }, { prompt: "x".repeat(4097) }])
		expect(await first.send({ ...item, ...change })).toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(1);
	const next = first.send(item);
	try {
		await Promise.race([pending, next]);
		expect(await run.read(id)).toBe("first");
		grant.abort();
	} finally {
		finish();
	}
	expect(await next).toContain("CHILD_DENIED");
	expect(await run.history()).toHaveLength(1);
	expect(run.approvals).toHaveLength(2);
});

it("追加时占用唯一执行槽，取消后保留成功结果，重开不再派发", async () => {
	let notify!: (signal: AbortSignal | undefined) => void;
	const started = new Promise<AbortSignal | undefined>((resolve) => {
		notify = resolve;
	});
	const run = await fixture(async ({ prior }) => (_, __, options) => {
		if (!prior) return answer("first");
		notify(options?.signal);
		return createAssistantMessageEventStream();
	});
	const first = await run.open();
	await first.send(dispatch("reviewer"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [{ id }] = run.rows();
	const item = { action: "append", id, prompt: "again" };
	await first.send(item, "again");
	const signal = await started;
	expect(run.rows()).toMatchObject([{ id, status: "running", resultCount: 1 }]);
	expect(await first.send(item)).toContain("QUEUE_FULL");
	await run.stop(id);
	expect(signal?.aborted).toBe(true);
	expect(run.rows()).toMatchObject([{ id, status: "interrupted", resultCount: 1 }]);
	await first.close();
	const next = await run.open(first.path);
	await next.send(item, "again");
	expect(await run.read(id)).toBe("first");
	expect(await next.send(item)).toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(2);
});

it("追加失败保留前次成功结果，失败后不能再追加或在重开时被视作成功", async () => {
	const run = await fixture(
		async ({ prior }) =>
			() =>
				prior ? reply({ action: "list" }) : reply("good"),
	);
	const first = await run.open();
	await first.send(dispatch("planner"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [{ id }] = run.rows();
	const item = { action: "append", id, prompt: "more" };
	await first.send(item);
	await expect.poll(run.rows).toMatchObject([{ id, status: "failed", resultCount: 1 }]);
	expect(await run.read(id)).toBe("good");
	await first.close();
	const next = await run.open(first.path);
	expect(run.rows()).toMatchObject([{ id, status: "failed", resultCount: 1 }]);
	expect(await next.send({ action: "result", id })).toBe("good");
	expect(await next.send(item)).toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(2);
});

it.each([
	["short", 5],
	["x".repeat(8192), 3],
	["x".repeat(8193), 1],
	["界".repeat(8192), 1],
] as const)("追加只接受最多四轮且有界的完整前文 #%#", async (body, total) => {
	const run = await fixture(async () => () => reply(body));
	const first = await run.open();
	await first.send(dispatch("analyst"));
	await expect.poll(() => run.rows()[0]?.status).toBe("completed");
	const [{ id }] = run.rows();
	const item = { action: "append", id, prompt: "next" };
	for (let n = 2; n <= total; n++) {
		await first.send(item);
		await expect.poll(run.rows).toMatchObject([{ resultCount: n }]);
	}
	expect(await first.send(item)).toContain("CHILD_DENIED");
	expect(run.approvals).toHaveLength(total);
});

it("三个角色逐项审批，只发本项指令和输入；原支重开可查结果，同键不补发", async () => {
	const frames: Context[] = [];
	const run = await fixture(async ({ role }) => (_, context) => {
		frames.push(context);
		return reply(`private ${role} answer`);
	});
	const first = await run.open();
	for (const [role, instruction] of Object.entries(team)) {
		await first.send(dispatch(role), role);
		await expect.poll(() => run.rows().at(-1)).toMatchObject({ role, status: "completed", model: "local/test" });
		expect(run.approvals.at(-1)).toMatchObject({
			role,
			modelKey: "local/test",
			prompt: `${role} input`,
			maxTokens: 2048,
		});
		expect(frames.at(-1)).toMatchObject({
			systemPrompt: `<instructions>\n${instruction}\n</instructions>`,
			messages: [{ role: "user", content: `${role} input` }],
			tools: [],
		});
	}
	const rows = run.rows();
	expect(new Set(rows.map((row) => row.id)).size).toBe(3);
	expect(new Set(run.approvals.map((a) => a.taskId)).size).toBe(3);
	await first.close();
	await expect(run.open(first.path, team.reviewer)).rejects.toThrow(/child/);
	const next = await run.open(first.path);
	expect(run.rows()).toEqual(rows);
	await next.send(dispatch("analyst"), "analyst");
	for (const row of rows) expect(await run.read(row.id)).toBe(`private ${row.role} answer`);
	expect(await next.send({ action: "list" })).toContain('"type":"planner"');
	expect(JSON.stringify(run.calls)).not.toContain("private planner answer");
	expect(frames).toHaveLength(3);
	expect(run.approvals).toHaveLength(3);
});

it("旧审阅终态按原派发证明读取，三角色下另批新任务，混合历史重开不复用许可", async () => {
	const issued: string[] = [];
	const run = await fixture(async ({ role }) => () => {
		issued.push(role);
		return reply(`answer: ${role}`);
	});
	const old = await run.open(undefined, team.reviewer);
	await old.send(dispatch("reviewer"), "original");
	await expect.poll(() => run.rows()).toMatchObject([{ role: "reviewer", status: "completed" }]);
	const [original] = run.rows();
	await old.close();
	const next = await run.open(old.path);
	await next.send(dispatch("reviewer"), "original");
	expect(run.rows()).toEqual([original]);
	expect(await run.read(original.id)).toBe("answer: reviewer");
	expect(await next.send({ action: "append", id: original.id, prompt: "more" })).toContain("CHILD_DENIED");
	await next.send(dispatch("planner"), "new");
	await expect.poll(() => run.rows().at(-1)).toMatchObject({ role: "planner", status: "completed" });
	const rows = run.rows();
	await next.close();
	await run.open(old.path);
	expect(run.rows()).toEqual(rows);
	expect(await run.read(original.id)).toBe("answer: reviewer");
	expect(issued).toEqual(["reviewer", "planner"]);
	expect(run.approvals.map((a) => a.role)).toEqual(issued);
});

it("旧审阅回答已落盘、任务仍待结算时，三角色策略不能接管旧任务", async () => {
	const waiting = createAssistantMessageEventStream();
	const run = await fixture(async () => () => waiting);
	const old = await run.open(undefined, team.reviewer);
	await old.send(dispatch("reviewer"));
	await expect.poll(async () => (await run.history())[0].state.status).toBe("sleeping");
	const [pending] = await run.history();
	for await (const event of reply("approved")) waiting.push(event);
	await expect.poll(() => run.rows()).toMatchObject([{ status: "completed" }]);
	await old.close();
	const storage = await openNodeSqliteStorage(old.path);
	try {
		const policy = (instructions: ManualChildren["instructions"]) =>
			manualPolicy({
				instructions,
				revoked: new AbortController().signal,
				approve: async () => undefined,
				changed: () => {
					throw new Error("Unexpected activation");
				},
			});
		// 只还原最后一个子任务检查点，不改写原派发证明、模型结果和提交收据。
		const scan = vi.spyOn(storage, "scanTasks");
		scan.mockResolvedValueOnce({ items: [pending] });
		await expect(preflightChildren(storage, policy(team.reviewer), undefined, new Set())).resolves.toEqual(
			new Set([pending.child]),
		);
		scan.mockResolvedValueOnce({ items: [pending] });
		await expect(preflightChildren(storage, policy(team), undefined, new Set())).rejects.toThrow(/child/);
	} finally {
		await storage.close(ctx);
	}
});

it("旧审阅不授予其他角色；拒绝、追加、批量或越权参数不会消费额外许可", async () => {
	const run = await fixture(async () => undefined);
	const old = await run.open(undefined, team.reviewer);
	for (const role of ["analyst", "planner"]) expect(await old.send(dispatch(role))).toContain("CHILD_DENIED");
	expect(run.approvals).toEqual([]);
	expect(await old.send(dispatch("reviewer"))).toContain("CHILD_DENIED");
	expect(run.approvals.map((a) => a.role)).toEqual(["reviewer"]);
	await old.close();
	const next = await run.open(old.path);
	const [task] = dispatch("analyst").tasks;
	for (const action of [
		dispatch("writer"),
		{ action: "dispatch", tasks: [task, task] },
		{ action: "dispatch", tasks: [{ ...task, model: "another/model" }] },
		{ action: "dispatch", tasks: [{ ...task, scope: "private" }] },
		{ action: "append", id: "pi:child:2", prompt: "repeat" },
	])
		expect(await next.send(action)).toContain("CHILD_DENIED");
	expect(await next.send(dispatch("planner"))).toContain("CHILD_DENIED");
	expect(run.approvals.map((a) => a.role)).toEqual(["reviewer", "planner"]);
	expect(run.rows()).toEqual([]);
});

it("在途分析占用唯一名额，取消后冷重开不重发或交付结果", async () => {
	const streams: AbortSignal[] = [];
	const wait: StreamFunction = (_, __, options) => {
		if (options?.signal) streams.push(options.signal);
		return createAssistantMessageEventStream();
	};
	const run = await fixture(async () => wait);
	const first = await run.open();
	await first.send(dispatch("analyst"), "analysis");
	await expect.poll(() => streams.length).toBe(1);
	expect(await first.send(dispatch("planner"))).toContain("QUEUE_FULL");
	const [{ id }] = run.rows();
	await run.stop(id);
	expect(streams[0].aborted).toBe(true);
	await first.close();
	const next = await run.open(first.path);
	await next.send(dispatch("analyst"), "analysis");
	expect(run.rows()).toMatchObject([{ id, role: "analyst", status: "interrupted" }]);
	expect(await run.read(id)).toBeUndefined();
	expect(run.approvals).toHaveLength(1);
	expect(streams).toHaveLength(1);
});
