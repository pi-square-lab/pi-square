import type {
	AgentPluginRuntimeEffect,
	AgentPluginSystemPromptInvocation,
	AgentPluginSystemPromptProviderContribution,
	AgentPluginToolContribution,
	SystemPromptDraft,
	SystemPromptOperation,
} from "@pi-square/coding-agent/plugin-runtime";
import { applySystemPromptOperations } from "@pi-square/coding-agent/plugin-runtime";
import { type DurableReply, isDurableToolFrame, operationDigest } from "@pi-square/runtime-node/durable";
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
	let preview: { active: Set<string>; draft: SystemPromptDraft } | undefined;
	function checked(active: Set<string>, draft: SystemPromptDraft): Frame {
		// 停用不删除，重新启用时也不能突破同一份总预算。
		const blocks = draft.blocks.map(({ source, id, content, priority }) => {
			if (!source.pluginId) throw new Error("Unbound plugin block");
			return { owner: source.pluginId, id, content, priority };
		});
		const hidden = [...owners.keys()].filter((name) => !active.has(name));
		if (!isDurableToolFrame({ hidden, blocks })) throw new Error("Invalid plugin frame");
		return { hidden, blocks: blocks.filter((_, index) => draft.blocks[index].enabled) };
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
	function apply(batch: Batch, active: Set<string>, draft: SystemPromptDraft) {
		const operations: SystemPromptOperation[] = [];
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
				continue;
			}
			if (effect.type === "requestContinuation") throw new Error("Unsupported project plugin effect");
			const owner = source.pluginId;
			const id = effect.type === "addBlock" ? effect.block.id : effect.blockId;
			if (!id.startsWith(`plugin.${owner}.`)) throw new Error("Unbound plugin block");
			// 插件名允许点号；先按完整来源隔离目标，再应用原产品的操作语义。
			const blockId = `plugin.${owner}.${operationDigest([owner, id])}`;
			operations.push(
				effect.type === "addBlock"
					? { ...effect, block: { ...effect.block, id: blockId } }
					: { ...effect, blockId },
			);
		}
		if (!operations.length) return draft;
		try {
			return applySystemPromptOperations(draft, source.pluginId, operations);
		} catch (cause) {
			throw new Error("Invalid plugin frame", { cause });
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
			let draft: SystemPromptDraft = { blocks: [], metadata: { cwd: session.cwd, dateTime: "" } };
			initial ??= prepare(request);
			for (const batch of await initial) draft = apply(batch, active, draft);
			for (const { operationId, name, callId } of committed) {
				const batch = pending.get(operationId);
				if (!batch) continue;
				if (batch.name !== name || batch.callId !== callId) throw new Error("Invalid plugin effect receipt");
				draft = apply(batch, active, draft);
			}
			request.throwIfAborted();
			signal.throwIfAborted();
			const frame = checked(active, draft);
			preview = { active, draft };
			visible = active;
			return frame;
		},
		allows(name: string) {
			return visible?.has(name) === true;
		},
		stage({ operationId, name, callId }: CommittedTool, effects: readonly AgentPluginRuntimeEffect[]) {
			const source = owners.get(name);
			if (!source || !visible?.has(name) || !preview || pending.has(operationId))
				throw new Error("Unbound plugin effects");
			const batch = { source, name, callId, effects: structuredClone(effects) };
			const active = new Set(preview.active);
			const draft = apply(batch, active, preview.draft);
			checked(active, draft);
			preview = { active, draft };
			pending.set(operationId, batch);
		},
		async release() {
			// project 已将失败交给调用方，回收只等待原代请求退出。
			if (initial) await Promise.allSettled([initial]);
			for (const grant of permissions.values()) grant.release();
			permissions.clear();
			pending.clear();
			preview = undefined;
			visible = undefined;
			initial = undefined;
		},
	};
}
