import type { Message } from "@pi-square/ai";
import { type CliTextOptions, projectImages } from "@pi-square/cli-host/durable/text-binding";
import { projectPluginToolResult, toPluginConversation } from "@pi-square/coding-agent/plugin-runtime";
import type { ManagedMcpRuntimeToolSource } from "@pi-square/runtime-mcp";
import {
	type DurableApproval,
	type DurableContext,
	type DurableHandlers,
	type DurableJson,
	type DurableProcessScope,
	type DurableReply,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { mainT } from "../i18n/index.js";
import { imageCacheRoot } from "../image-cache/image-cache-service.js";
import type { managedDesignHistory } from "./managed-design-history.js";
import type { CommittedTool } from "./managed-plugin-frame.js";
import {
	acquireManagedToolLease,
	type ManagedToolLease,
	type ManagedToolLeaseOptions,
	type ManagedToolOutcome,
} from "./managed-tool-lease.js";

export type ConfirmOperation = (detail: string, signal: AbortSignal) => Promise<boolean>;
export interface ProjectToolSources {
	designHistory: ReturnType<typeof managedDesignHistory>;
	acquireMcp(): Promise<ManagedMcpRuntimeToolSource>;
	messages(family: string, turnId: string): Message[];
	plugins(): Omit<NonNullable<ManagedToolLeaseOptions["plugins"]>, "context">;
}

// 只有同版项目组合根理解带外卡片；旧文本路径不能把它当正文或省略后报成功。
function outcome(
	request: CommittedTool,
	result: ManagedToolOutcome,
	structured: boolean,
	frame: ManagedToolLease["frame"],
): DurableReply<"tools.invoke"> {
	const { operationId } = request;
	if (result.status !== "succeeded") return { operationId, status: result.status };
	let output: string | undefined;
	if (result.source === "plugin") {
		if (result.result.effects.length && frame) frame.stage(request, result.result.effects);
		if (!result.result.effects.length || frame) {
			const value = result.result.value;
			if (value !== undefined) operationDigest(value);
			const { cards, text, rest } = projectPluginToolResult(value);
			if (structured) output = JSON.stringify({ version: 1, text, cards });
			else if (!cards?.length) output = typeof rest === "string" ? rest : JSON.stringify(rest ?? null);
		}
	} else if (result.result.content.length && result.result.content.every((block) => block.type === "text")) {
		output = result.result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	}
	return output !== undefined && Buffer.byteLength(output) <= 16384
		? { operationId, status: "succeeded", output }
		: { operationId, status: "unknown" };
}

type Active = {
	turnId: string;
	modelKey: string;
	connection: AbortSignal;
	signal: AbortSignal;
	lease: ManagedToolLease;
	design?: Promise<void>;
	approved: Map<string, DurableApproval>;
	running: Map<string, { approval: DurableApproval; controller: AbortController }>;
	detach(): void;
};
export function managedToolBridge(options: {
	source: "plugin" | "mcp";
	models: readonly CliTextOptions["model"][];
	confirm: ConfirmOperation;
	allowMessages(family: string): boolean;
	loadOnDemand(family: string): boolean;
	committed?(family: string, connection: AbortSignal, turnId: string): Promise<readonly CommittedTool[]>;
	verify(): void;
	resolve(family: string): DurableProcessScope | undefined;
	connection(family: string): AbortSignal | undefined;
	signal: AbortSignal;
}) {
	const { models, source } = options;
	const turns = new Map<string, Active>();
	const runs = new WeakMap<AbortSignal, number>();
	let resources: ProjectToolSources | undefined;
	let mcp: Promise<ManagedMcpRuntimeToolSource> | undefined;
	const closing = new Set<Promise<void>>();
	function current(context: DurableContext) {
		const active = turns.get(context.family);
		return active &&
			!active.signal.aborted &&
			active.connection === context.connection &&
			context.connection === options.connection(context.family) &&
			options.resolve(context.family)
			? active
			: undefined;
	}
	async function retire(family: string, active: Active) {
		if (turns.get(family) !== active) return;
		turns.delete(family);
		active.detach();
		const release = active.lease.release();
		closing.add(release);
		try {
			await release;
		} finally {
			closing.delete(release);
		}
	}
	const handlers: DurableHandlers = {
		async "tools.acquire"(request, context) {
			const { family, connection } = context;
			const scope = options.resolve(family);
			const model = models.find((candidate) => `${candidate.provider}/${candidate.id}` === request.modelKey);
			const page = getDesktopSandboxAuthorizationBroker().pageSignal;
			options.verify();
			if (
				!page ||
				!connection ||
				connection !== options.connection(family) ||
				!scope ||
				request.revision !== scope.revision ||
				turns.has(family) ||
				!model
			)
				throw new Error("Invalid tool lease");
			const attachment = AbortSignal.any([connection, options.signal]);
			const signal = AbortSignal.any([attachment, page]);
			if (!resources) throw new Error("Missing project tool owner");
			// 在异步领取目录前固定本轮策略；设置改动只影响下一轮。
			const progressive = options.loadOnDemand(family);
			if (source === "mcp") mcp ??= resources.acquireMcp();
			const approved = new Map<string, DurableApproval>();
			const names: string[] = [];
			const owner = resources;
			const allowMessages = options.allowMessages(family);
			const images = projectImages(imageCacheRoot, family);
			const runIndex = (runs.get(connection) ?? 0) + 1;
			const lease = await acquireManagedToolLease({
				sessionId: family,
				turnId: request.turnId,
				cwd: scope.cwd,
				signal,
				mcp: mcp && (await mcp).source,
				plugins:
					source === "plugin"
						? {
								...resources.plugins(),
								allowMessages,
								allowEffects: allowMessages && !!options.committed,
								context: (includeMessages) => {
									const messages = allowMessages ? owner.messages(family, request.turnId) : [];
									// 提供器和未申请正文的工具只看数量；不转换图片或私有推理。
									const conversation = includeMessages
										? toPluginConversation(
												messages.map((m) => {
													if (m.role === "user") return images.project(m);
													if (m.role === "assistant")
														return { ...m, content: m.content.filter((part) => part.type === "text") };
													return m;
												}),
												true,
											)
										: { messages: [], messageCount: messages.length };
									return {
										model,
										conversation,
										runtime: { activeToolNames: [...names], availableToolNames: [...names], runIndex },
									};
								},
							}
						: undefined,
				authorize: {
					allow(tool) {
						options.verify();
						return (
							tool.source === source &&
							!!options.resolve(family) &&
							!signal.aborted &&
							connection === options.connection(family)
						);
					},
					async approve(call, tool) {
						const item = approved.get(call.toolCallId);
						approved.delete(call.toolCallId);
						return (
							!!item &&
							item.target === `desktop:${tool.version}` &&
							item.digest === operationDigest(call.input) &&
							item.deadline > Date.now() &&
							!signal.aborted
						);
					},
				},
			});
			if (signal.aborted || context.signal.aborted || turns.has(family)) {
				await lease.release();
				throw new Error("Tool lease retired");
			}
			const release = () => {
				void retire(family, active).catch(() => console.warn("Managed tool release failed"));
			};
			// 换页立即撤权并释放 handler；保留原轮的回收句柄，直到 Worker 收到释放确认。
			const revokePage = () => {
				void lease.release().catch(() => console.warn("Managed page tool release failed"));
			};
			const active: Active = {
				turnId: request.turnId,
				modelKey: request.modelKey,
				connection,
				signal,
				lease,
				approved,
				running: new Map(),
				detach() {
					attachment.removeEventListener("abort", release);
					page.removeEventListener("abort", revokePage);
				},
			};
			runs.set(connection, runIndex);
			turns.set(family, active);
			attachment.addEventListener("abort", release, { once: true });
			page.addEventListener("abort", revokePage, { once: true });
			names.push(...lease.tools.map((t) => t.name));
			return {
				tools: lease.tools.map((t) => ({ ...t, parameters: t.parameters as Record<string, DurableJson> })),
				...(progressive && lease.tools.length > 0 && { progressive: true as const }),
			};
		},
		async "tools.project"({ turnId, revision, modelKey }, context) {
			const active = current(context);
			const frame = active?.lease.frame;
			if (
				!active ||
				!frame ||
				!options.committed ||
				active.turnId !== turnId ||
				active.modelKey !== modelKey ||
				options.resolve(context.family)?.revision !== revision
			)
				throw new Error("Unbound plugin projection");
			const committed = await options.committed(context.family, active.connection, turnId);
			options.verify();
			if (current(context) !== active) throw new Error("Retired plugin projection");
			if (
				resources &&
				source === "plugin" &&
				resources.plugins().source.readPluginIds().includes("pi-square-ui-design")
			) {
				active.design ??= resources.designHistory(
					context.family,
					active.connection,
					turnId,
					modelKey,
					AbortSignal.any([active.signal, context.signal]),
					options.confirm,
				);
				await active.design;
				options.verify();
				if (current(context) !== active) throw new Error("Retired plugin projection");
			}
			const projected = await frame.project(committed, context.signal);
			options.verify();
			if (current(context) !== active) throw new Error("Retired plugin projection");
			return projected;
		},
		async "tools.retire"({ turnId, revision }, context) {
			const active = turns.get(context.family);
			if (
				!active ||
				active.connection !== context.connection ||
				active.connection.aborted ||
				active.connection !== options.connection(context.family) ||
				turnId !== active.turnId ||
				options.resolve(context.family)?.revision !== revision
			)
				return { accepted: false };
			await retire(context.family, active);
			return { accepted: true };
		},
		"tools.cancel"(request, context) {
			const active = current(context);
			const pending = active?.running.get(request.operationId);
			if (
				!pending ||
				request.turnId !== active?.turnId ||
				pending.approval.target !== request.target ||
				pending.approval.digest !== request.digest ||
				pending.approval.taskId !== request.taskId ||
				pending.approval.callId !== request.callId
			)
				return { accepted: false };
			pending.controller.abort();
			return { accepted: true };
		},
		async "tools.invoke"(request, context) {
			const active = current(context);
			const { operationId, turnId, callId, name, input, version } = request;
			const approval = active?.approved.get(callId);
			if (
				!active ||
				!approval ||
				active.running.has(operationId) ||
				turnId !== active.turnId ||
				approval.operationId !== operationId ||
				approval.taskId !== request.taskId ||
				approval.target !== request.target ||
				request.target !== `desktop:${version}` ||
				approval.digest !== request.digest ||
				operationDigest(input) !== request.digest
			)
				return { operationId, status: "denied" };
			options.verify();
			const controller = new AbortController();
			active.running.set(operationId, { approval, controller });
			try {
				return outcome(
					{ operationId, name, callId },
					await active.lease.invoke({
						sessionId: context.family,
						turnId,
						toolCallId: callId,
						name,
						version,
						input,
						signal: AbortSignal.any([context.signal, controller.signal]),
					}),
					options.allowMessages(context.family),
					active.lease.frame,
				);
			} finally {
				active.running.delete(operationId);
			}
		},
	};
	return {
		handlers,
		attach(sources: ProjectToolSources) {
			if (resources) throw new Error("Duplicate tool owner");
			resources = sources;
		},
		describe(item: DurableApproval, context: DurableContext) {
			const active = current(context);
			const tool = active?.lease.tools.find((t) => item.target === `desktop:${t.version}`);
			if (
				!active ||
				!tool ||
				(active.lease.frame && !active.lease.frame.allows(tool.name)) ||
				!item.preview ||
				operationDigest(JSON.parse(item.preview)) !== item.digest
			)
				return;
			const detail = mainT(
				active.lease.sharesMessages(tool.name) ? "runtime.projectToolMessages" : "runtime.projectToolArguments",
				{
					source: tool.source,
					owner: tool.owner,
					tool: tool.name,
					args: item.preview,
				},
			);
			return {
				async confirm(signal: AbortSignal) {
					if (!(await options.confirm(detail, signal)) || signal.aborted || current(context) !== active)
						return false;
					options.verify();
					active.approved.set(item.callId, item);
					return true;
				},
			};
		},
		async close() {
			await Promise.all([...closing, ...Array.from(turns, ([family, active]) => retire(family, active))]);
			await (await mcp)?.dispose();
		},
	};
}
