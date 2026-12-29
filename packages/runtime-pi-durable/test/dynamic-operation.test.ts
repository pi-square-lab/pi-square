import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import { RuntimeHost, RuntimeModel } from "@pi-square/runtime-core";
import { PassthroughContextStrategy, type RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { expect, it, onTestFinished } from "vitest";
import { createDurableSessionBackend, type DurableOperations } from "../src/index.js";

const model = {
	id: "offline",
	provider: "fixture",
	name: "Offline",
	api: "openai-responses" as const,
	baseUrl: "https://example.invalid",
	input: ["text" as const],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};
const name = "project_lookup";
const targetA = `desktop:${"a".repeat(64)}`;
const targetB = `desktop:${"b".repeat(64)}`;
const declaration = {
	name,
	description: "Project lookup",
	parameters: Type.Object({ item: Type.String() }),
	target: targetA,
};

async function fixture(fixed: DurableOperations["tools"] = []) {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/dynamic-pi");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "run-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const frames: string[][] = [];
	const starts: { target: string; input: unknown }[] = [];
	const gates: string[] = [];
	const direct: string[] = [];
	const state = {
		dynamic: [declaration] as DurableOperations["tools"],
		allow: true,
		revoke: false,
		unknown: false,
		failAfterTool: false,
		changedFrame: false,
		restore: 0,
	};
	const tool: RuntimeToolDefinition = {
		name,
		label: name,
		description: declaration.description,
		inputSchema: declaration.parameters,
		async execute({ toolCallId }) {
			direct.push(toolCallId);
			throw new Error("Unexpected direct execution");
		},
	};
	const sessionId = "tools";
	async function open(sessionPath?: string) {
		const runtime = new RuntimeModel({
			initialModel: model,
			initialThinkingLevel: "off",
			catalog: { refresh() {}, find: () => model, listAvailable: () => [model] },
			credentials: { resolve: async () => "offline", refreshAuth: async () => undefined },
		});
		const host = new RuntimeHost({
			sessionBackend: createDurableSessionBackend({
				directory,
				async bind() {
					return {
						sessionId,
						cwd: directory,
						agentId: "coding",
						revision: "r1",
						model: runtime,
						stream(_, context) {
							frames.push(context.tools?.map((t) => t.name) ?? []);
							if (state.failAfterTool && context.messages.at(-1)?.role === "toolResult")
								throw new Error("Model unavailable");
							const output = createAssistantMessageEventStream();
							const message = createAssistantMessage({
								api: model.api,
								provider: model.provider,
								model: model.id,
							});
							const call =
								context.messages.at(-1)?.role === "user" && context.tools?.some((t) => t.name === name);
							message.stopReason = call ? "toolUse" : "stop";
							message.content.push(
								call
									? { type: "toolCall", id: `call-${frames.length}`, name, arguments: { item: "book" } }
									: { type: "text", text: "done" },
							);
							output.push({ type: "done", reason: message.stopReason, message });
							return output;
						},
						product: {
							async acquire(context) {
								const revoked = new AbortController();
								const tools = new Map<string, RuntimeToolDefinition>();
								if (state.dynamic.length || fixed.length)
									tools.set(name, state.changedFrame ? { ...tool, inputSchema: Type.Object({}) } : tool);
								return {
									modelBinding: await runtime.bind(context),
									operationTools: state.dynamic,
									catalog: state.changedFrame ? [tool] : undefined,
									revoked: revoked.signal,
									async authorizeOperation(_tool, _input, _signal, target) {
										gates.push(target);
										if (state.revoke) revoked.abort();
										return state.allow;
									},
									snapshot: {
										id: "stable",
										instructions: [],
										tools,
										toolPolicy: { authorize: async () => true },
										contextProviders: [],
										contextStrategy: new PassthroughContextStrategy(),
										observers: [],
										tokenBudget: 30000,
										reservedOutputTokens: 1024,
									},
									async release() {
										revoked.abort();
									},
								};
							},
							async restore() {
								state.restore++;
								throw new Error("No original lease");
							},
						},
						operations: {
							subject: "project",
							tools: fixed,
							async start({ target, operationId }, input) {
								starts.push({ target, input });
								return state.unknown
									? { operationId, status: "unknown" }
									: { operationId, status: "succeeded", output: `confirmed-${target.at(-1)}` };
							},
							async get({ operationId }) {
								return { operationId, status: "unknown" };
							},
							async cancel({ operationId }) {
								return { operationId, status: "unknown" };
							},
						},
						async dispose() {},
					};
				},
			}),
		});
		onTestFinished(() => host.close());
		const session = await host.createConversation({
			sessionId,
			cwd: directory,
			executionMode: "sandbox",
			sessionPath,
		});
		return { host, session };
	}
	return { open, starts, frames, gates, direct, state };
}

it("按轮增删和换代只经原操作端口派发，跨冷重开原键不重放", async () => {
	const { open, starts, frames, gates, direct, state } = await fixture();
	const { session, host } = await open();
	const first = { messageId: "one", text: "lookup" };
	const receipt = await session.prompt(first);
	expect(receipt.status).toBe("completed");
	expect(starts).toEqual([{ target: targetA, input: { item: "book" } }]);
	expect(session.readMessages()).toContainEqual(
		expect.objectContaining({
			role: "toolResult",
			toolName: name,
			isError: false,
			content: [{ type: "text", text: "confirmed-a" }],
		}),
	);
	state.dynamic = [];
	await session.prompt("no tools");
	expect(frames.at(-1)).toEqual([]);
	state.dynamic = [{ ...declaration, target: targetB }];
	await session.prompt("new handler");
	expect(gates).toEqual([targetA, targetB]);
	expect(starts.map((x) => x.target)).toEqual([targetA, targetB]);
	expect(await session.prompt(first)).toEqual(receipt);
	const path = session.sessionPath!;
	const history = session.readHistory();
	await host.close();
	state.dynamic = [];
	const next = await open(path);
	expect(next.session.readHistory()).toEqual(history);
	expect(await next.session.prompt(first)).toEqual(receipt);
	await next.session.prompt("safe follow up");
	expect(frames).toEqual([[name], [name], [], [name], [name], []]);
	expect(starts).toHaveLength(2);
	expect(direct).toEqual([]);
	expect(state.restore).toBe(0);
});

it("授权拒绝与迟到撤权均不能触发物理派发或直接执行", async () => {
	const { open, starts, gates, direct, state } = await fixture();
	const { session } = await open();
	state.changedFrame = true;
	await session.prompt("wrong schema");
	expect(gates).toEqual([]);
	state.changedFrame = false;
	state.allow = false;
	await session.prompt("denied");
	expect(session.readMessages()).toContainEqual(expect.objectContaining({ role: "toolResult", isError: true }));
	state.allow = true;
	state.revoke = true;
	await session.prompt("retired");
	expect(gates).toEqual([targetA, targetA]);
	expect(starts).toEqual([]);
	expect(direct).toEqual([]);
});

it("拒绝跨域目标、重复声明和与固定工具同名，失败不占用提交键", async () => {
	const { open, state, frames, starts } = await fixture([{ ...declaration, target: "fixed" }]);
	const { session } = await open();
	const prompt = { text: "lookup", messageId: "one" };
	await expect(session.prompt(prompt)).rejects.toThrow();
	expect(frames).toEqual([]);
	state.dynamic = [];
	await session.prompt(prompt);
	expect(starts.map((x) => x.target)).toEqual(["fixed"]);
	const other = await fixture();
	const isolated = await other.open();
	other.state.dynamic = [{ ...declaration, target: "not-desktop" }];
	await expect(isolated.session.prompt(prompt)).rejects.toThrow();
	other.state.dynamic = [{ ...declaration, parameters: Type.Object({}) }];
	await expect(isolated.session.prompt(prompt)).rejects.toThrow();
	other.state.dynamic = [declaration, { ...declaration, target: targetB }];
	await expect(isolated.session.prompt(prompt)).rejects.toThrow();
	expect(other.frames).toEqual([]);
});

it("工具已提交但模型失败，重开后不能把原轮继续到另一个同名租约", async () => {
	const { open, state, starts, frames } = await fixture();
	const { session, host } = await open();
	state.failAfterTool = true;
	const path = session.sessionPath!;
	expect((await session.prompt("run")).status).toBe("failed");
	await host.close();
	state.failAfterTool = false;
	state.dynamic = [{ ...declaration, target: targetB }];
	const next = await open(path);
	await expect(next.host.continue(next.session.sessionId)).rejects.toThrow();
	expect(frames).toHaveLength(2);
	expect((await next.session.prompt("new turn")).status).toBe("completed");
	expect(starts.map((x) => x.target)).toEqual([targetA, targetB]);
});

it("原动态操作未决时冷重开不能按同名新工具恢复或补发", async () => {
	const { open, state, starts, direct } = await fixture();
	const { session, host } = await open();
	const path = session.sessionPath!;
	state.unknown = true;
	await expect(session.prompt("unconfirmed")).rejects.toThrow();
	await host.close();
	state.unknown = false;
	state.dynamic = [{ ...declaration, target: targetB }];
	await expect(open(path)).rejects.toThrow(/Unverified Durable operation|operation_unknown/);
	expect(starts.map((x) => x.target)).toEqual([targetA]);
	expect(direct).toEqual([]);
});
