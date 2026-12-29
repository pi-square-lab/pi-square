import type { EcosystemHookRuntime } from "@pi-square/ecosystem-adapter";
import type {
	RuntimeSnapshotAcquireContext,
	RuntimeSnapshotProvider,
	RuntimeToolDefinition,
} from "@pi-square/runtime-core/kernel";
import { isCodingAgentSessionExecutionToolName } from "../../execution/session/runtime.js";
import {
	ASK_USER_QUESTION_TOOL_DESCRIPTION,
	AskUserQuestionToolInputSchema,
	CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME,
} from "../../features/ask-user-question/tool/index.js";
import { TOOL_SEARCH_DESCRIPTION, toolSearchSchema } from "../../features/tool-disclosure/tool-search-tool.js";
import type { AgentPluginRuntimeConfig } from "../../model-context/index.js";
import type { PluginToolEffectCommits } from "../../plugins/runtime/tool-effect-commits.js";
import { boundPlugin, invokeManagedPlugin } from "../../plugins/runtime/tool-runtime.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../tool-policy/disclosure/tool-search-name.js";

type Declaration = Pick<RuntimeToolDefinition, "name" | "description" | "inputSchema" | "supportsParallelToolCalls">;

/** 只捕获工具声明上限，实际可见性和执行入口由本代 Composer 逐帧裁决。 */
export async function acquireProductTurn(
	context: RuntimeSnapshotAcquireContext,
	sources: {
		capabilities: RuntimeSnapshotProvider;
		plugins: AgentPluginRuntimeConfig | undefined;
		available: ReadonlyMap<string, RuntimeToolDefinition>;
		effects: PluginToolEffectCommits;
		hooks: EcosystemHookRuntime;
		/** 仅可信宿主明确声明的可查文本作业；普通插件走原 invoker。 */
		operations?: readonly {
			name: string;
			target: string;
			plugin?: { pluginId: string; toolId: string; activationId: string };
		}[];
	},
) {
	const lease = await sources.capabilities.acquire(context);
	try {
		// acquire 会同步新的插件选择与 MCP；不能在其之前冻结上一轮目录。
		const { plugins, available } = sources;
		const declarations = new Map<string, Declaration>(available);
		for (const plugin of plugins?.toolContributions ?? []) {
			if (isCodingAgentSessionExecutionToolName(plugin.name)) continue;
			declarations.set(plugin.name, {
				name: plugin.name,
				description: plugin.description,
				inputSchema: plugin.parameters,
			});
		}
		// 逐帧提供的提问工具不在静态快照内。登记 schema 不授予执行权，仍按当帧 handler 和场景裁决。
		declarations.set(CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME, {
			name: CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME,
			description: ASK_USER_QUESTION_TOOL_DESCRIPTION,
			inputSchema: AskUserQuestionToolInputSchema,
		});
		declarations.set(TOOL_SEARCH_TOOL_NAME, {
			name: TOOL_SEARCH_TOOL_NAME,
			description: TOOL_SEARCH_DESCRIPTION,
			inputSchema: toolSearchSchema,
		});
		if (!lease.modelBinding) throw new Error("Missing product model binding");
		context.signal.throwIfAborted();
		for (const [name, tool] of lease.snapshot.tools) if (!declarations.has(name)) declarations.set(name, tool);
		const binding = sources.effects.bind(context.operationId, plugins);
		return {
			snapshot: lease.snapshot,
			modelBinding: lease.modelBinding,
			catalog: [...declarations.values()],
			invokeOperation: sources.operations && invokeManagedPlugin,
			async authorizeOperation(tool: RuntimeToolDefinition, _input: unknown, signal: AbortSignal, target: string) {
				const source = boundPlugin(tool);
				const grant = sources.operations?.find((op) => op.name === tool.name && op.target === target)?.plugin;
				return (
					!signal.aborted &&
					!!source &&
					!!grant &&
					grant.pluginId === source.pluginId &&
					grant.toolId === source.id &&
					grant.activationId === source.activationId
				);
			},
			committedTool: binding.committedTool,
			stagedTool: binding.stagedTool,
			effectSources: [
				...(plugins?.toolContributions ?? []),
				...(plugins?.systemPromptProviderContributions ?? []),
			].map((c) => [c.pluginId, c.id, c.activationId, c.handlerId]),
			restoreTools: (
				receipts: readonly { toolName: string; callId: string; payload: unknown; details: unknown }[],
				consumed: (key: string) => boolean,
			) =>
				binding.restoreTools(
					receipts,
					(name, id) => plugins?.toolContributions?.some((t) => t.name === name && t.pluginId === id) === true,
					consumed,
				),
			takeContinuationKey: binding.takeContinuationKey,
			async release() {
				binding.release();
				try {
					sources.hooks.finishCurrentTurn();
				} finally {
					await lease.release();
				}
			},
		};
	} catch (error) {
		await lease.release();
		throw error;
	}
}
