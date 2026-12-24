import { join } from "node:path";
import { contentSummary, contentTarget, contentTool } from "@tengen/cli-host/durable/text-binding";
import { type DurableHandlers, operationDigest } from "@tengen/runtime-node/durable";
import { z } from "zod";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { listPlugins, pluginAgentContributionService } from "../plugins/plugin-catalog.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "../plugins/plugin-runtime-service.js";
import type { DesktopApprovalBinding } from "./durable-approvals.js";
import { bindDurablePageOperation } from "./durable-page-operation.js";

const pluginId = "content-creation";
const count = z.number().int().nonnegative();
const summary = z.object({
	revision: count,
	counts: z.object({ nodes: count, assets: count, jobs: count, models: count }),
	diagnostics: z.object({ error: count, warning: count, info: count }),
	connectionCount: count,
	readiness: z.enum(["empty", "incomplete", "ready", "running", "partial", "completed"]),
});
export function contentInstallation() {
	const plugin = listPlugins().find((p) => p.id === pluginId);
	if (
		!plugin?.enabled ||
		plugin.devWatch ||
		!plugin.grantedPermissions.includes("agent.toolHandler.execute") ||
		!plugin.grantedPermissions.includes("agent.tools.register")
	)
		return;
	return {
		version: plugin.activeVersion,
		root: plugin.rootPath,
		installedAt: plugin.installedAt,
		updatedAt: plugin.updatedAt,
		source: plugin.source,
	};
}

/** 启动时 Renderer 尚未激活工具。每次申请只捕获这一代的贡献，不允许批准后改选同名 handler。 */
export function contentOperations(
	binding: Pick<DesktopApprovalBinding, "resolveApproval" | "resolveScope"> & {
		version: string;
		verify(): void;
		signal: AbortSignal;
		model: { id: string; provider: string };
	},
) {
	const source = getDesktopCodingAgentPluginRuntimeSource();
	const target = contentTarget(binding.version),
		digest = operationDigest(contentSummary);
	const pages = new Map<string, ReturnType<typeof bindDurablePageOperation>>();
	function contribution() {
		if (contentInstallation()?.version !== binding.version || !source.readPluginIds().includes(pluginId)) return;
		const tools = source
			.readAgentPlugins()
			?.toolContributions?.filter(
				(t) => t.pluginId === pluginId && t.name === contentTool && t.id === "execute-content-creation-operation",
			);
		const tool = tools?.length === 1 ? tools[0] : undefined;
		return tool?.activationId && tool.scope_use?.includes("project") && !tool.requires?.length ? tool : undefined;
	}
	const handlers: DurableHandlers = {
		"approval.request"(item, ctx) {
			const scope = binding.resolveScope(ctx.family);
			if (
				!scope ||
				scope.revision !== item.revision ||
				item.target !== target ||
				item.digest !== digest ||
				item.preview !== undefined ||
				binding.signal.aborted
			)
				return { accepted: false };
			const tool = contribution();
			if (!tool) return { accepted: false };
			const current = () => {
				binding.verify();
				const active = contribution();
				return !!active && active.handlerId === tool.handlerId && active.activationId === tool.activationId;
			};
			// 该声明只允许顺序调用。一个会话最多保留当前作业，后继请求不能复用旧裁决。
			const page = bindDurablePageOperation({
				...binding,
				scope,
				authorized: (key) => key.target === target && key.digest === digest && current(),
				describe: () => ({
					toolName: contentTool,
					capability: "file.write",
					target: pluginId,
					resolvedTarget: join(scope.cwd, "content-creation.json"),
					title: mainT("runtime.contentApproval"),
					message: mainT("runtime.contentDetails", { cwd: scope.cwd, version: binding.version }),
				}),
				onUnavailable: () => getAppLogger("agent-runtime").warn("Content approval unavailable"),
				async invoke(key, signal) {
					if (!current()) return { status: "failed" };
					const lease = pluginAgentContributionService.bindAgentHandlersForTurn({ toolContributions: [tool] });
					try {
						const { value, effects } = await source.invokeTool(
							{
								pluginId,
								toolId: tool.id,
								toolName: tool.name,
								activationId: tool.activationId,
								handlerId: tool.handlerId,
								input: structuredClone(contentSummary),
								session: { id: scope.family, cwd: scope.cwd, scenario: "project" },
								model: { ...binding.model, api: "openai-responses", input: ["text"] },
								conversation: { messages: [], messageCount: 0 },
								runtime: { activeToolNames: [tool.name], availableToolNames: [tool.name], runIndex: 1 },
								trigger: { kind: "tool-call", toolCallId: key.callId, timestamp: Date.now() },
							},
							AbortSignal.any([signal, AbortSignal.timeout(30000)]),
						);
						if (effects.length || !current()) throw new Error("Unverified content response");
						return { status: "succeeded", output: JSON.stringify(summary.parse(value)) };
					} finally {
						await lease.release();
					}
				},
			});
			pages.get(ctx.family)?.dispose();
			pages.set(ctx.family, page);
			return page.handlers["approval.request"]!(item, ctx);
		},
		"approval.retire": (item, ctx) =>
			pages.get(ctx.family)?.handlers["approval.retire"]?.(item, ctx) ?? { accepted: false },
		"operation.present": (key, ctx) =>
			pages.get(ctx.family)?.handlers["operation.present"]?.(key, ctx) ?? {
				operationId: key.operationId,
				status: "unknown",
			},
		"operation.inspect": (key, ctx) =>
			pages.get(ctx.family)?.handlers["operation.inspect"]?.(key, ctx) ?? {
				operationId: key.operationId,
				status: "unknown",
			},
	};
	binding.signal.addEventListener(
		"abort",
		() => {
			for (const page of pages.values()) page.dispose();
			pages.clear();
		},
		{ once: true },
	);
	return handlers;
}
