import type {
	AgentPluginRuntimeEffect,
	AgentPluginSystemPromptInvocation,
	AgentPluginSystemPromptProviderContribution,
	AgentPluginToolContribution,
} from "@tengen/coding-agent/plugin-runtime";
import { type DurableReply, isDurableToolFrame, operationDigest } from "@tengen/runtime-node/durable";
import { assertEffectPermission } from "../plugins/system-prompt-operations.js";
import type { ManagedToolLeaseOptions } from "./managed-tool-lease.js";

type Frame = DurableReply<"tools.frame">;
type Source = AgentPluginSystemPromptProviderContribution | AgentPluginToolContribution;
type Batch = { source: Source; effects: readonly AgentPluginRuntimeEffect[] };
export type CommittedTool = { name: string; callId: string; operationId: string };

export function pluginModel({
	id,
	provider,
	api,
	input,
	contextWindow,
	maxTokens,
}: AgentPluginSystemPromptInvocation["model"]) {
	return { id, provider, api, input: [...input], contextWindow, maxTokens };
}

/** 只在原挂接、原轮次保留候选。工具回执成功不等于 Pi 已提交该结果。 */
export function managedPluginFrame(
	plugins: NonNullable<ManagedToolLeaseOptions["plugins"]>,
	tools: readonly AgentPluginToolContribution[],
	denied: readonly AgentPluginToolContribution[],
	providers: readonly AgentPluginSystemPromptProviderContribution[],
	session: { id: string; cwd: string; scenario: string },
	signal: AbortSignal,
) {
	const permissions = new Map<string, ReturnType<typeof plugins.capturePermissions>>();
	const pending = new Map<string, Batch & { callId: string; name: string }>();
	const owners = new Map(tools.map((tool) => [tool.name, tool]));
	let initial: Promise<Batch[]> | undefined;
	let visible: Set<string> | undefined;
	// 预留同批候选的总预算；不能由此改变实际可用工具或交付模型。
	let preview: Frame | undefined;
	function checked(active: Set<string>, blocks: Frame["blocks"]): Frame {
		const frame = { hidden: [...owners.keys()].filter((name) => !active.has(name)), blocks };
		if (!isDurableToolFrame(frame)) throw new Error("Invalid plugin frame");
		return frame;
	}
	function check(source: Source) {
		signal.throwIfAborted();
		const { pluginId, handlerId, activationId } = source;
		if (
			!plugins.source.readPluginIds().includes(pluginId) ||
			plugins.readHandlerInvocationRejection(
				"name" in source ? "tool" : "system-prompt",
				pluginId,
				handlerId,
				activationId,
			) !== undefined
		)
			throw new Error("Retired plugin effect source");
		let grant = permissions.get(pluginId);
		if (!grant) {
			grant = plugins.capturePermissions(pluginId);
			permissions.set(pluginId, grant);
		}
		return grant.plugin;
	}
	function apply(batch: Batch, active: Set<string>, blocks: Frame["blocks"]) {
		const { source, effects } = batch;
		const plugin = check(source);
		for (const effect of effects) {
			assertEffectPermission(plugin, effect);
			if (effect.type === "setToolEnabled") {
				// 原包可能整组开关；策略裁掉的自有项始终不可用，不应拖垮其余工具。
				if (denied.some((tool) => tool.pluginId === source.pluginId && tool.name === effect.toolName)) continue;
				if (owners.get(effect.toolName)?.pluginId !== source.pluginId)
					throw new Error("Unbound plugin tool effect");
				if (effect.enabled) active.add(effect.toolName);
				else active.delete(effect.toolName);
			} else if (effect.type === "addBlock" && effect.block.id.startsWith(`plugin.${source.pluginId}.`)) {
				const { id, content, enabled, priority } = effect.block;
				// 插件名允许点号，不能直接拼接插件名和局部 ID 来区分来源。
				const owner = source.pluginId;
				if (enabled)
					blocks.push({ owner, id: `plugin.${owner}.${operationDigest([owner, id])}`, content, priority });
			} else throw new Error("Unsupported project plugin effect");
		}
	}
	async function prepare(request: AbortSignal) {
		const batches: Batch[] = [];
		for (const provider of providers) {
			const plugin = check(provider);
			if (
				!plugin.grantedPermissions.some(
					(p) => p === "agent.systemPrompt.write" || p === "agent.systemPrompt.fullControl",
				)
			)
				throw new Error("Missing prompt provider permission");
			const { model, conversation, runtime } = plugins.context(false);
			const { pluginId, id, handlerId, activationId } = provider;
			const timeout = provider.timeoutMs ?? 3000;
			const active = AbortSignal.any([signal, request, ...(timeout > 0 ? [AbortSignal.timeout(timeout)] : [])]);
			active.throwIfAborted();
			const effects = await plugins.source.invokeSystemPrompt(
				{
					pluginId,
					providerId: id,
					handlerId,
					activationId,
					session: { ...session },
					model: pluginModel(model),
					conversation: { messageCount: conversation.messageCount, messages: [] },
					runtime: { activeToolNames: [], availableToolNames: [], runIndex: runtime.runIndex },
					trigger: { kind: "agent-run", timestamp: Date.now() },
				},
				active,
			);
			active.throwIfAborted();
			batches.push({ source: provider, effects: structuredClone(effects) });
		}
		return batches;
	}
	return {
		async project(committed: readonly CommittedTool[], request: AbortSignal): Promise<Frame> {
			const active = new Set(owners.keys());
			const blocks: Frame["blocks"] = [];
			initial ??= prepare(request);
			for (const batch of await initial) apply(batch, active, blocks);
			for (const { operationId, name, callId } of committed) {
				const batch = pending.get(operationId);
				if (!batch) continue;
				if (batch.name !== name || batch.callId !== callId) throw new Error("Invalid plugin effect receipt");
				apply(batch, active, blocks);
			}
			request.throwIfAborted();
			signal.throwIfAborted();
			preview = checked(active, blocks);
			visible = active;
			return preview;
		},
		allows(name: string) {
			return visible?.has(name) === true;
		},
		stage({ operationId, name, callId }: CommittedTool, effects: readonly AgentPluginRuntimeEffect[]) {
			const source = owners.get(name);
			if (!source || !visible?.has(name) || !preview || pending.has(operationId))
				throw new Error("Unbound plugin effects");
			const batch = { source, name, callId, effects: structuredClone(effects) };
			const active = new Set(owners.keys());
			for (const key of preview.hidden) active.delete(key);
			const blocks = [...preview.blocks];
			apply(batch, active, blocks);
			preview = checked(active, blocks);
			pending.set(operationId, batch);
		},
		async release() {
			// project 已将失败交给调用方，回收只等待原代请求退出。
			if (initial) await Promise.allSettled([initial]);
			for (const grant of permissions.values()) grant.release();
			permissions.clear();
			pending.clear();
		},
	};
}
