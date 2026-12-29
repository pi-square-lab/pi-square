import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@pi-square/ai";
import { RuntimeModel } from "@pi-square/runtime-core";
import { PassthroughContextStrategy } from "@pi-square/runtime-core/kernel";
import type { DurableProductLease } from "@pi-square/runtime-pi-durable";
import { CodingAgentToolDisclosureRuntime } from "../../src/features/tool-disclosure/tool-disclosure-runtime.js";
import { TOOL_SEARCH_DESCRIPTION, toolSearchSchema } from "../../src/features/tool-disclosure/tool-search-tool.js";
import type { AgentPluginRuntimeConfig, AgentPluginToolContribution } from "../../src/model-context/index.js";
import { CodingAgentPluginRunOrchestrator } from "../../src/plugins/runtime/run-orchestrator.js";
import { PluginToolEffectCommits } from "../../src/plugins/runtime/tool-effect-commits.js";
import {
	boundPlugin,
	CodingAgentPluginToolRuntime,
	invokeManagedPlugin,
} from "../../src/plugins/runtime/tool-runtime.js";

export const model = {
	id: "offline",
	provider: "fake",
	api: "openai-responses",
	name: "Fake",
	input: ["text" as const],
	reasoning: false,
	baseUrl: "https://model.invalid",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};

// 两种进程拓扑都通过相同的披露、工具、结果门和恢复策略，不能让测试模型直接派发插件。
export function operationProduct(
	directory: string,
	family: string,
	stage: string,
	installed?: AgentPluginToolContribution,
) {
	const runtime = new RuntimeModel({
		initialModel: model,
		initialThinkingLevel: "off",
		credentials: { resolve: async () => "fake", refreshAuth: async () => undefined },
		catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
	});
	if (
		installed &&
		(installed.name !== "render_remotion_video" ||
			!installed.activationId ||
			installed.pluginId !== "remotion-renderer")
	)
		throw new Error("Unexpected isolated plugin");
	const scenario = installed ? "project" : "cli";
	const name = installed?.name ?? "render";
	const parameters =
		installed?.parameters ?? Type.Object({ item: Type.String(), quantity: Type.Optional(Type.Number()) });
	const batch = stage.startsWith("batch");
	const progressive = ["parked", "resume-parked", "missing-post", "replaced-plugin"].includes(stage);
	const projected = stage.startsWith("projected");
	const managedPlugin = progressive || projected;
	const disclosure = new CodingAgentToolDisclosureRuntime({
		readConfiguredMode: () => "progressive",
		readPluginTools: () => [{ name, pluginId: installed?.pluginId ?? "fixture" }],
		readMcpCatalog: () => [],
	});
	const effectStage = stage.startsWith("effects");
	const plugin = {
		pluginId: installed?.pluginId ?? "fixture",
		toolId: installed?.id ?? name,
		activationId: installed?.activationId ?? (stage === "replaced-plugin" ? "fixture-v2" : "fixture-v1"),
	};
	const readAgentPlugins = (): AgentPluginRuntimeConfig => ({
		toolContributions: installed
			? [installed]
			: [
					{
						...plugin,
						id: "render",
						name,
						handlerId: "render-v1",
						parameters,
						description: "Managed render",
						scope_use: ["cli"],
					},
				],
	});
	const effects = new PluginToolEffectCommits();
	const orchestrator = new CodingAgentPluginRunOrchestrator({
		session: { id: family, cwd: directory, scenario },
		readAgentPlugins,
		effectCommits: effects,
	});
	const plugins = new CodingAgentPluginToolRuntime({
		readAgentPlugins,
		effectCommits: effects,
		runOrchestrator: orchestrator,
		resolveActivation: () => ({ mode: "scope", scenario }),
		invokeTool: async () => {
			if (stage !== "effects") throw new Error("Unmanaged plugin invocation");
			appendFileSync(join(directory, "handlers"), "render\n", { flush: true });
			return { value: "prepared", effects: [{ type: "setToolEnabled", toolName: "render", enabled: false }] };
		},
	});
	async function product(binding: { operationId: string } | { turnId: string }): Promise<DurableProductLease> {
		const effectsLease = effects.bind(
			"operationId" in binding ? binding.operationId : binding.turnId,
			readAgentPlugins(),
		);
		return {
			modelBinding: await runtime.bind(),
			stagedTool: effectsLease.stagedTool,
			committedTool: effectsLease.committedTool,
			restoreTools: (proofs, consumed) =>
				effectsLease.restoreTools(proofs, (name, id) => name === "render" && id === "fixture", consumed),
			catalog: progressive
				? [
						{ name, description: "Managed render", inputSchema: parameters },
						{ name: "tool_search", description: TOOL_SEARCH_DESCRIPTION, inputSchema: toolSearchSchema },
					]
				: undefined,
			invokeOperation: managedPlugin ? invokeManagedPlugin : undefined,
			// 该隔离贡献未声明结果拦截器；仍需精确认领原工具和调用身份。
			restoreOperation: (toolName, callId) =>
				progressive && stage !== "missing-post" && toolName === name && callId === "render-call"
					? {
							async finish(result) {
								return result;
							},
						}
					: undefined,
			authorizeOperation: async (tool) =>
				tool.name === name &&
				stage !== "denied" &&
				(!managedPlugin || boundPlugin(tool)?.activationId === plugin.activationId),
			snapshot: {
				id: stage === "upgrade" ? "product-v2" : "product-v1",
				instructions: [],
				modelCallFrameComposer:
					managedPlugin || effectStage
						? {
								async compose(context) {
									const { frame, availableTools } = plugins.compose(context, context.frame.tools);
									const composed = await orchestrator.compose({
										context: { ...context, frame },
										availableTools,
										createDraft: () => ({ blocks: [], metadata: { cwd: directory, dateTime: "2026-12-17" } }),
									});
									if (effectStage || projected) return { ...frame, tools: composed.tools };
									const { listed, unlisted } = disclosure.partition({
										activation: { mode: "scope", scope: scenario },
										eligible: composed.tools,
									});
									return { ...frame, tools: listed, unlistedTools: unlisted };
								},
							}
						: undefined,
				contextProviders: [],
				contextStrategy: new PassthroughContextStrategy(),
				toolPolicy: {
					authorize: async ({ input }) =>
						!(batch && typeof input === "object" && input && "item" in input && input.item === "denied"),
				},
				tokenBudget: 30000,
				reservedOutputTokens: 1000,
				observers: [],
				inputRequestPreparer: {
					async prepare(request) {
						const payload = request.payload;
						if (
							installed &&
							(!payload ||
								typeof payload !== "object" ||
								!("attachments" in payload) ||
								!Array.isArray(payload.attachments) ||
								payload.attachments[0]?.path !== join(directory, "sample"))
						)
							throw new Error("Missing input attachment");
						return {
							action: "continue",
							input: {
								message: {
									role: "user",
									content: installed ? `${request.displayText} [sample]` : request.displayText,
									timestamp: 1,
								},
							},
						};
					},
				},
				tools: new Map([
					[
						name,
						{
							name,
							label: "Render",
							supportsParallelToolCalls: batch,
							description: "Managed render",
							inputSchema: parameters,
							async execute() {
								throw new Error("Direct execution prohibited");
							},
						},
					],
				]),
			},
			async release() {
				effectsLease.release();
			},
		};
	}
	return { runtime, product, plugin, managedPlugin, projected, effectStage, batch, name, parameters };
}
