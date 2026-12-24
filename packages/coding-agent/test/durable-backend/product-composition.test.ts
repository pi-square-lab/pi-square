import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	Type,
} from "@tengen/ai";
import { RuntimeAgentRuntime, RuntimeHost } from "@tengen/runtime-core";
import { createDurableProductRuntime } from "@tengen/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import {
	AGENT_CONFIGURATION_READ,
	AGENT_CONFIGURATION_UPDATE,
	type AgentConfigurationStatus,
} from "../../src/agent-configuration/session-configuration-contract.js";
import {
	createCodingAgentRuntimeComposition,
	createCodingAgentRuntimeHostSessionConfig,
	publishCodingAgentExecutionRuntimeDefinition,
} from "../../src/composition/index.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";
import { model } from "./isolated-host.js";

async function productSession(beforeAcquire?: () => void, beforeBind?: () => void) {
	const cwd = await mkdtemp(join(tmpdir(), "tengen2-product-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const directory = join(cwd, "sessions");
	const models: Model<Api>[] = [model, { ...model, id: "second", reasoning: true }];
	const runtime = new RuntimeAgentRuntime();
	onTestFinished(() => runtime.close());
	publishCodingAgentExecutionRuntimeDefinition(runtime);
	const frames: Context[] = [];
	const selected: string[] = [];
	const reasoning: SimpleStreamOptions["reasoning"][] = [];
	const actions: unknown[] = [];
	const product = createDurableProductRuntime({
		directory,
		revision: "product-v1",
		bindProduct:
			beforeAcquire || beforeBind
				? ({ acquireTurn }) => {
						beforeBind?.();
						return {
							acquire(context) {
								beforeAcquire?.();
								return acquireTurn(context);
							},
						};
					}
				: undefined,
		stream(actual, context, options: SimpleStreamOptions | undefined) {
			reasoning.push(options?.reasoning);
			frames.push(context);
			selected.push(actual.id);
			const output = createAssistantMessageEventStream();
			const message = createAssistantMessage({ api: actual.api, provider: actual.provider, model: actual.id });
			message.stopReason = frames.length === 1 ? "toolUse" : "stop";
			message.content.push(
				frames.length === 1
					? { type: "toolCall", id: "call", name: "lookup", arguments: { item: "book" } }
					: { type: "text", text: "done" },
			);
			output.push({ type: "done", reason: message.stopReason, message });
			return output;
		},
	});
	const composition = await createCodingAgentRuntimeComposition(
		{
			cwd,
			agentDir: cwd,
			conversationDir: directory,
			createConversationPersistence: product.createConversationPersistence,
			agentRuntime: { runtime },
			scenario: "cli",
			initialModel: model,
			initialThinkingLevel: "off",
			modelRegistry: {
				refresh() {},
				getAvailable: () => models,
				find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
				getApiKey: async () => "offline",
				setServerToken() {},
				loadRemoteModels: async () => undefined,
			},
			hookConfigLayers: [],
			enableSubagents: false,
			toolDisclosure: "full",
			createToolEnvironment: () => ({ registrations: [], dispose() {} }),
			createSessionExecutionEnvironment: createCodingAgentNodeSessionExecutionEnvironment,
			resolveSystemPromptOptions: () => ({ customPrompt: "product instructions", scenario: "cli" }),
			createPluginRuntime: () => ({
				readAgentPlugins: () => ({
					toolContributions: [
						{
							pluginId: "books",
							activationId: "one",
							id: "lookup",
							handlerId: "lookup",
							name: "lookup",
							description: "lookup book",
							scope_use: ["cli"],
							parameters: Type.Object({ item: Type.String() }),
						},
					],
				}),
				async invokeTool({ input }) {
					actions.push(input);
					return { value: "found", effects: [] };
				},
			}),
		},
		product.createBackend,
	);
	onTestFinished(() => composition.dispose());
	const host = new RuntimeHost({ sessionBackend: composition.runtimeHostBackend });
	onTestFinished(() => host.close());
	const sessionId = "product-session";
	const open = (sessionPath?: string) =>
		host.createConversation(
			createCodingAgentRuntimeHostSessionConfig(
				composition.agentRuntime,
				{ sessionId, cwd, scenario: "cli", executionMode: "sandbox" },
				{ sessionDir: directory, sessionPath },
			),
		);
	return { host, open, session: await open(), runtime, frames, selected, reasoning, actions, directory };
}

it("产品重开绑定失败后释放实例和写者，原路径能再次申请", async () => {
	let reject = false;
	const { session, open, runtime, frames, actions } = await productSession(undefined, () => {
		if (reject) throw new Error("Product binding refused");
	});
	const path = session.sessionPath;
	await session.dispose();
	reject = true;
	await expect(open(path)).rejects.toThrow("Product binding refused");
	expect(runtime.snapshot().instances).toEqual([]);
	expect(frames).toEqual([]);
	reject = false;
	const reopened = await open(path);
	await expect(reopened.prompt("retry")).resolves.toMatchObject({ status: "completed" });
	expect(actions).toEqual([{ item: "book" }]);
});

it("真实产品定义在 Pi 中按轮装配：工具、换模、重开和重提不创建旧执行历史", async () => {
	const { open, session, runtime, frames, selected, actions, directory } = await productSession();
	const first = { text: "lookup", messageId: "first" };
	const receipt = await session.prompt(first);
	expect(receipt.status).toBe("completed");
	expect(frames[0].systemPrompt).toContain("product instructions");
	expect(frames[0].tools?.map((t) => t.name)).toContain("lookup");
	expect(frames[1].messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
	expect(actions).toEqual([{ item: "book" }]);
	await session.selectModel(`${model.provider}/second`);
	const path = session.sessionPath;
	expect(path).toMatch(/session\.sqlite$/);
	const timingId = `assistant-turn-timing:${receipt.turnId}`;
	expect(session.readDocument().entries.some((entry) => entry.id === timingId)).toBe(true);
	await session.dispose();
	expect(runtime.snapshot().instances).toEqual([]);
	const reopened = await open(path);
	await expect(reopened.prompt(first)).resolves.toEqual(receipt);
	expect(reopened.readDocument().entries.filter((entry) => entry.id === timingId)).toHaveLength(1);
	await expect(reopened.prompt({ text: "again", messageId: "next" })).resolves.toMatchObject({ status: "completed" });
	expect(selected).toEqual([model.id, model.id, "second"]);
	expect(frames[2].messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
	expect(actions).toHaveLength(1);
	await reopened.dispose();
	expect(runtime.snapshot().instances).toEqual([]);
	expect((await readdir(directory, { recursive: true })).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
});

it("Pi 事务内遇到并发保存即拒绝准入，待保存完成后同一输入可按新配置重提", async () => {
	let saving: Promise<AgentConfigurationStatus> | undefined;
	const { session, host, selected, actions } = await productSession(() => {
		// 在持有 Pi 准入事务时启动真实保存；其 metadata 提交只能在本次事务结束后完成。
		saving ??= session.invokeExtension(AGENT_CONFIGURATION_UPDATE, {
			expectedRevision: 0,
			selection: { template: null, overrides: { modelKey: `${model.provider}/second` } },
		});
	});
	const prompt = { text: "lookup", messageId: "pending-config" };
	// 仅给死锁回归预留终止手段，不依靠延时安排写入和准入顺序。
	const signal = AbortSignal.timeout(3000);
	await expect(host.promptWhenAvailable(session.sessionId, prompt, signal)).rejects.toThrow(
		"Durable model or credential unavailable",
	);
	expect(signal.aborted).toBe(false);
	expect(selected).toEqual([]);
	expect(session.readMessages()).toEqual([]);
	await expect(saving).resolves.toMatchObject({ desired: { revision: 1 }, pending: true });
	await expect(session.prompt(prompt)).resolves.toMatchObject({ status: "completed" });
	expect(selected).toEqual(["second", "second"]);
	expect(actions).toEqual([{ item: "book" }]);
	expect(await session.invokeExtension(AGENT_CONFIGURATION_READ, undefined)).toMatchObject({
		effectiveRevision: 1,
		pending: false,
	});
});

it("单轮请求和产品配置只覆盖本轮模型与推理，清空配置后使用显式会话选择", async () => {
	const { session, selected, reasoning } = await productSession();
	const second = `${model.provider}/second`;
	await session.prompt({ text: "temporary", modelKey: second, reasoning: "high" });
	expect(selected).toEqual(["second", "second"]);
	expect(reasoning).toEqual(["high", "high"]);
	expect(session.readState()).toMatchObject({ model: { id: model.id }, thinkingLevel: "off" });
	await session.prompt("default");
	expect(selected.at(-1)).toBe(model.id);
	await session.invokeExtension(AGENT_CONFIGURATION_UPDATE, {
		expectedRevision: 0,
		selection: { template: null, overrides: { modelKey: second, thinkingLevel: "high" } },
	});
	await session.prompt("configured");
	expect(selected.at(-1)).toBe("second");
	expect(reasoning.at(-1)).toBe("high");
	expect(session.readState()).toMatchObject({ model: { id: model.id }, thinkingLevel: "off" });
	await session.prompt({ text: "override", reasoning: "low" });
	expect(selected.at(-1)).toBe("second");
	expect(reasoning.at(-1)).toBe("low");
	await session.invokeExtension(AGENT_CONFIGURATION_UPDATE, {
		expectedRevision: 1,
		selection: { template: null, overrides: {} },
	});
	await session.selectModel(second);
	await session.prompt({ text: "override once", modelKey: `${model.provider}/${model.id}` });
	await session.prompt("default again");
	expect(selected.slice(-2)).toEqual([model.id, "second"]);
	expect(reasoning.at(-1)).toBeUndefined();
});
