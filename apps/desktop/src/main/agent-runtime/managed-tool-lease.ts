import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Type, validateToolArguments } from "@pi-square/ai";
import { isCodingAgentSessionExecutionToolName, resolveActiveToolNames } from "@pi-square/coding-agent/host-services";
import {
	type AgentPluginHandlerResult,
	type AgentPluginToolContribution,
	type AgentPluginToolInvocation,
	projectPluginToolParameters,
	stripMdIntroParameter,
} from "@pi-square/coding-agent/plugin-runtime";
import { InitializationRollbackScope } from "@pi-square/runtime-core";
import type { RuntimeToolDefinition, RuntimeToolResult } from "@pi-square/runtime-core/kernel";
import type { McpRuntimeToolSource } from "@pi-square/runtime-mcp";
import { operationDigest } from "@pi-square/runtime-node/durable";
import type { DesktopCodingAgentPluginRuntimeSource } from "../plugins/coding-agent-plugin-runtime-source.js";
import type { PluginAgentContributionService } from "../plugins/plugin-agent-contribution-service.js";
import type { capturePluginEffectPermissions } from "../plugins/plugin-catalog.js";
import { managedPluginFrame, pluginModel } from "./managed-plugin-frame.js";

/** 唯一可发给 Worker 的部分。版本只用来定位本轮声明，不是执行许可。 */
export interface ManagedToolDeclaration {
	readonly name: string;
	readonly description: string;
	readonly parameters: Readonly<Record<string, unknown>>;
	readonly source: "plugin" | "mcp";
	readonly owner: string;
	readonly version: string;
}

export interface ManagedToolCall {
	readonly sessionId: string;
	readonly turnId: string;
	readonly toolCallId: string;
	readonly name: string;
	readonly version: string;
	readonly input: Readonly<Record<string, unknown>>;
	readonly signal: AbortSignal;
}

export type ManagedToolOutcome =
	| { status: "denied" | "unknown" }
	| { status: "succeeded"; source: "plugin"; result: AgentPluginHandlerResult<unknown> }
	| { status: "succeeded"; source: "mcp"; result: RuntimeToolResult };

interface PluginAccess extends Pick<PluginAgentContributionService, "readHandlerInvocationRejection"> {
	readonly source: Pick<
		DesktopCodingAgentPluginRuntimeSource,
		"readAgentPlugins" | "readPluginIds" | "handlerLeaseProvider" | "invokeTool" | "invokeSystemPrompt"
	>;
	readonly allowMessages?: boolean;
	readonly allowEffects?: boolean;
	capturePermissions: typeof capturePluginEffectPermissions;
	context(includeMessages: boolean): Pick<AgentPluginToolInvocation, "model" | "conversation" | "runtime">;
}

export interface ManagedToolLeaseOptions {
	readonly sessionId: string;
	readonly turnId: string;
	readonly cwd: string;
	readonly signal: AbortSignal;
	readonly plugins?: PluginAccess;
	/** 由组合根持有的原项目资源；本轮只释放 bindForTurn 返回的连接租约。 */
	readonly mcp?: McpRuntimeToolSource;
	readonly authorize: {
		/** 同步复核该来源和工具当前是否仍在本轮权限上限内。 */
		allow(tool: ManagedToolDeclaration): boolean;
		/** 只确认当前调用身份和实际参数，不复用目录授权或 MCP autoApprove。 */
		approve(call: ManagedToolCall, tool: ManagedToolDeclaration): Promise<boolean>;
	};
}

export interface ManagedToolLease {
	readonly tools: readonly ManagedToolDeclaration[];
	readonly frame?: ReturnType<typeof managedPluginFrame>;
	sharesMessages(name: string): boolean;
	invoke(call: ManagedToolCall): Promise<ManagedToolOutcome>;
	release(): Promise<void>;
}

type Bound = { declaration: ManagedToolDeclaration } & (
	| { plugin: AgentPluginToolContribution }
	| { tool: RuntimeToolDefinition; fingerprint: string }
);

// 先通过规范 JSON 校验，拒绝不属于私有调用协议的值，再冻结本轮独占的副本。
function snapshot<T>(value: T): T {
	const copy = structuredClone(value);
	operationDigest(copy);
	function freeze(item: unknown) {
		if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
		Object.freeze(item);
		for (const child of Object.values(item)) freeze(child);
	}
	freeze(copy);
	return copy;
}

// 只用于未派发前的询问；已进入原执行器的调用必须等其返回，不能用取消信号伪造终态。
async function untilRetired<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T | undefined> {
	if (signal.aborted) return;
	let retire!: () => void;
	const retired = new Promise<undefined>((resolve) => {
		retire = () => resolve(undefined);
		signal.addEventListener("abort", retire, { once: true });
	});
	try {
		return await Promise.race([read(), retired]);
	} finally {
		signal.removeEventListener("abort", retire);
	}
}

function pluginRequest(
	plugin: AgentPluginToolContribution,
	call: ManagedToolCall,
	cwd: string,
	{ model, conversation, runtime }: ReturnType<PluginAccess["context"]>,
): AgentPluginToolInvocation {
	return {
		pluginId: plugin.pluginId,
		toolId: plugin.id,
		toolName: plugin.name,
		handlerId: plugin.handlerId,
		activationId: plugin.activationId,
		input: call.input,
		session: { id: call.sessionId, cwd, scenario: "project" },
		model: pluginModel(model),
		conversation: {
			messageCount: conversation.messageCount,
			messages: plugin.context?.conversation === "messages" ? conversation.messages : [],
		},
		runtime,
		trigger: { kind: "tool-call", toolCallId: call.toolCallId, timestamp: Date.now() },
	};
}

/** 每次只从 Main 已发布的工具源取一代。跨进程的操作占位、收据和去重仍由 OperationHost 持有。 */
export async function acquireManagedToolLease(options: ManagedToolLeaseOptions): Promise<ManagedToolLease> {
	const { sessionId, turnId, cwd, plugins, mcp, authorize } = options;
	const closed = new AbortController();
	const signal = AbortSignal.any([options.signal, closed.signal]);
	signal.throwIfAborted();
	if (!sessionId.trim() || !turnId.trim() || !cwd.trim()) throw new Error("Missing managed tool scope");
	const nonce = randomUUID();
	const bindings = new Map<string, Bound>();
	const resources = new InitializationRollbackScope();
	const config = plugins?.source.readAgentPlugins();
	let frame: ManagedToolLease["frame"];
	const denied = new Set(config?.toolPolicyContributions?.flatMap((policy) => policy.deny ?? []));
	function declaration(
		source: ManagedToolDeclaration["source"],
		owner: string,
		name: string,
		description: string,
		schema: ManagedToolDeclaration["parameters"],
		identity: string,
	) {
		if (
			!owner.trim() ||
			!name.trim() ||
			denied.has(name) ||
			isCodingAgentSessionExecutionToolName(name) ||
			[
				"get_goal",
				"create_goal",
				"update_goal",
				"subagent_master",
				"todo",
				"exit_plan_mode",
				"ask_user_question",
				"tool_search",
			].includes(name)
		)
			return;
		const parameters = snapshot(schema);
		const version = operationDigest([
			nonce,
			sessionId,
			turnId,
			source,
			owner,
			name,
			description,
			parameters,
			identity,
		]);
		const tool = Object.freeze({ name, description, parameters, source, owner, version });
		if (authorize.allow(tool) !== true) return;
		if (bindings.has(name)) throw new Error("Ambiguous managed tool name");
		return tool;
	}
	function permitted(bound: Bound): boolean {
		if (signal.aborted || authorize.allow(bound.declaration) !== true) return false;
		if (!("plugin" in bound)) return true;
		const { pluginId, handlerId, activationId } = bound.plugin;
		return (
			!!plugins &&
			plugins.source.readPluginIds().includes(pluginId) &&
			plugins.readHandlerInvocationRejection("tool", pluginId, handlerId, activationId) === undefined
		);
	}
	try {
		if (plugins) {
			const selected: AgentPluginToolContribution[] = [];
			const available = new Set(plugins.source.readPluginIds());
			const capabilities = new Set<string>();
			for (const tool of config?.toolContributions ?? []) {
				if (
					!tool.activationId ||
					((tool.rendersCard || tool.context?.conversation === "messages") && !plugins.allowMessages) ||
					!available.has(tool.pluginId) ||
					!resolveActiveToolNames("project", [tool], capabilities).length
				)
					continue;
				const id = operationDigest([
					tool.id,
					tool.activationId,
					tool.handlerId,
					tool.context?.conversation ?? "summary",
					!!tool.rendersCard,
				]);
				const entry = declaration(
					"plugin",
					tool.pluginId,
					tool.name,
					tool.description,
					projectPluginToolParameters(tool),
					id,
				);
				if (!entry) continue;
				const plugin = structuredClone(tool);
				selected.push(plugin);
				bindings.set(tool.name, { declaration: entry, plugin });
			}
			const providers = plugins.allowEffects
				? structuredClone(
						(config?.systemPromptProviderContributions ?? []).filter(
							(p) =>
								p.activationId &&
								available.has(p.pluginId) &&
								(p.context?.systemPrompt ?? "none") === "none" &&
								(p.context?.conversation ?? "summary") === "summary",
						),
					).sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id))
				: [];
			if (selected.length || providers.length) {
				const owner = await plugins.source.handlerLeaseProvider.bindForTurn(
					{ toolContributions: selected, systemPromptProviderContributions: providers },
					{ sessionId, turnId, signal },
				);
				resources.defer({ id: "plugin", rollback: () => owner.release() });
			}
			if (plugins.allowEffects) {
				frame = managedPluginFrame(
					plugins,
					selected,
					(config?.toolContributions ?? []).filter((tool) => denied.has(tool.name)),
					providers,
					{ id: sessionId, cwd, scenario: "project" },
					signal,
				);
				resources.defer({ id: "plugin-frame", rollback: frame.release });
			}
		}
		signal.throwIfAborted();
		if (mcp) {
			const view = await untilRetired(signal, () => mcp.refresh());
			if (!view) throw new Error("Managed MCP catalog retired");
			for (const { tool, serverName, fingerprint } of view.tools) {
				signal.throwIfAborted();
				if (!tool.bindForTurn || !serverName || !fingerprint) continue;
				const entry = declaration("mcp", serverName, tool.name, tool.description, tool.inputSchema, fingerprint);
				if (!entry) continue;
				const owner = tool.bindForTurn({ sessionId, operationId: turnId, reason: "turn", signal });
				resources.defer({ id: `mcp:${entry.name}`, rollback: () => owner.release() });
				if (
					owner.tool.name !== entry.name ||
					owner.tool.description !== entry.description ||
					operationDigest(owner.tool.inputSchema) !== operationDigest(entry.parameters)
				)
					throw new Error("MCP binding changed");
				bindings.set(entry.name, { declaration: entry, tool: { ...owner.tool }, fingerprint });
			}
		}
		signal.throwIfAborted();
		for (const bound of bindings.values()) if (!permitted(bound)) throw new Error("Managed tool binding retired");
	} catch (error) {
		closed.abort();
		return resources.rollback(error, "Managed tool acquisition and rollback failed");
	}

	const used = new Set<string>();
	const pending = new Set<Promise<ManagedToolOutcome>>();
	let closing: Promise<void> | undefined;
	async function invoke(request: ManagedToolCall): Promise<ManagedToolOutcome> {
		let dispatched = false;
		try {
			const { name, version, toolCallId } = request;
			const bound = bindings.get(name);
			if (
				!bound ||
				(frame && !frame.allows(name)) ||
				version !== bound.declaration.version ||
				!toolCallId.trim() ||
				sessionId !== request.sessionId ||
				turnId !== request.turnId ||
				!permitted(bound) ||
				request.signal.aborted
			)
				return { status: "denied" };
			if (used.has(toolCallId)) return { status: "unknown" };
			used.add(toolCallId);
			const active = AbortSignal.any([signal, request.signal]);
			const input = snapshot(request.input);
			if (!input || typeof input !== "object" || Array.isArray(input)) return { status: "denied" };
			const { description, parameters } = bound.declaration;
			// 审批和收据绑定模型原参，不能在核账后再对业务参数做类型转换。
			function matches(schema: ManagedToolDeclaration["parameters"], args: ManagedToolCall["input"]) {
				const checked: unknown = validateToolArguments(
					{ name, description, parameters: Type.Unsafe({ ...schema }) },
					{ type: "toolCall", name, id: toolCallId, arguments: structuredClone(args) },
				);
				return isDeepStrictEqual(args, checked);
			}
			if (!matches(parameters, input)) return { status: "denied" };
			let handlerInput = input;
			if ("plugin" in bound && bound.plugin.rendersCard) {
				handlerInput = stripMdIntroParameter(input);
				if (!matches(bound.plugin.parameters, handlerInput)) return { status: "denied" };
			}
			if (
				"tool" in bound &&
				bound.tool.validateInput &&
				!isDeepStrictEqual(input, bound.tool.validateInput(structuredClone(input)))
			)
				return { status: "denied" };
			const call = Object.freeze({ sessionId, turnId, toolCallId, name, version, input, signal: active });
			if ((await untilRetired(active, () => authorize.approve(call, bound.declaration))) !== true || active.aborted)
				return { status: "denied" };
			if ("plugin" in bound) {
				if (!plugins) return { status: "denied" };
				const context = plugins.context(bound.plugin.context?.conversation === "messages");
				if (frame) context.runtime.activeToolNames = context.runtime.activeToolNames.filter(frame.allows);
				const invocation = pluginRequest(bound.plugin, { ...call, input: handlerInput }, cwd, context);
				const timeout = bound.plugin.timeoutMs;
				const run = timeout && timeout > 0 ? AbortSignal.any([active, AbortSignal.timeout(timeout)]) : active;
				if (!permitted(bound) || run.aborted) return { status: "denied" };
				dispatched = true;
				const result = await plugins.source.invokeTool(invocation, run);
				if (run.aborted || !permitted(bound)) return { status: "unknown" };
				return { status: "succeeded", source: "plugin", result };
			}
			// 同名重连或批准期间移除的服务器不能顶替旧租约。只调用 bindForTurn 捕获的实现。
			if (!mcp) return { status: "denied" };
			const view = await untilRetired(active, () => mcp.refresh());
			const current = view?.tools.filter((binding) => binding.tool.name === name);
			if (
				current?.length !== 1 ||
				current[0].fingerprint !== bound.fingerprint ||
				current[0].serverName !== bound.declaration.owner ||
				!permitted(bound) ||
				active.aborted
			)
				return { status: "denied" };
			dispatched = true;
			const result = await bound.tool.execute({ sessionId, turnId, toolCallId, input, signal: active });
			// 原 MCP 适配器也把传输异常投影成 isError，不能从该标记推断服务端没有执行。
			if (result.isError || active.aborted || !permitted(bound)) return { status: "unknown" };
			return { status: "succeeded", source: "mcp", result };
		} catch {
			// 不转交底层异常中的原始参数、端点或凭据。派发前可以拒绝，派发后只能保留未决。
			return { status: dispatched ? "unknown" : "denied" };
		}
	}
	return {
		frame,
		tools: Object.freeze([...bindings.values()].map((bound) => bound.declaration)),
		sharesMessages(name) {
			const entry = bindings.get(name);
			return !!entry && "plugin" in entry && entry.plugin.context?.conversation === "messages";
		},
		invoke(request) {
			const result = invoke(request);
			pending.add(result);
			return result.finally(() => pending.delete(result));
		},
		release() {
			closed.abort();
			closing ??= Promise.allSettled(pending).then(() => resources.dispose("Managed tool lease release failed"));
			return closing;
		},
	};
}
