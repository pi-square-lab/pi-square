import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isJsonValue } from "@earendil-works/chord/json";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	GenerationTask,
	hook,
	InboxDoc,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { controls } from "./admission.js";
import { assistantMessage } from "./assistant-message.js";
import { request } from "./model.js";
import { type DurableOperations, managedOperations } from "./operation.js";
import { type ToolDeclaration, turnBinding } from "./product.js";
import type { DurableSession } from "./session.js";

export function sessionRegistry(session: DurableSession) {
	const {
		events,
		bridge,
		queue,
		binding: { read, sessionId, operations },
	} = session;
	const registry = createRegistry();
	const pending = new Map<
		TaskId,
		{ startedAt: number; phases: { label: string; atMs: number }[]; toolCallId: string }
	>();
	const hooks = defineExtension({
		name: "tengen",
		hooks: [
			session.compaction.hook,
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const turnId = session.readActiveTurnId();
					if (api.conversationId !== session.root.id || !turnId || !bridge.product) return;
					if (!context.abortSignal) throw new Error("Missing Turn cancellation");
					if (session.participants) await session.participants.flush();
					const view = request({ messages: [...messages] });
					await bridge.product.prepare(
						turnId,
						structuredClone(view.messages),
						[...session.projection.inputs],
						context.abortSignal,
						session.projection.document.identity.createdAt,
						session.binding.contexts,
					);
				},
				async onYield(answer, api, context) {
					const turnId = session.readActiveTurnId();
					if (api.conversationId !== session.root.id || !turnId || !bridge.product || !context.abortSignal) return;
					if (queue.intent) {
						delete queue.intent.continuation;
						delete queue.intent.internalContinuation;
					}
					const suspended = () =>
						session.binding.internalInput && (queue.readQueueState().paused || queue.readPendingMessageCount());
					const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
					if (
						inbox?.items.length ||
						suspended() ||
						queue.intent?.stop ||
						queue.intent?.priorities?.length ||
						queue.readPendingMessageCount() ||
						context.abortSignal.aborted
					)
						return;
					const next = await bridge.product.continuation(turnId, assistantMessage(answer), context.abortSignal);
					const key = bridge.product?.lease.takeContinuationKey?.();
					if (!next || suspended() || queue.intent?.stop || turnId !== session.readActiveTurnId()) return;
					if (key) {
						const digest = createHash("sha256").update(key).digest("hex");
						const state = await api.snapshot(controls, api.conversationId, context);
						if (
							state?.continuations?.[digest] ||
							suspended() ||
							queue.intent?.stop ||
							turnId !== session.readActiveTurnId()
						)
							return;
						queue.intent = { ...queue.intent, run: session.projection.active, continuation: digest };
					}
					if (session.binding.internalInput) {
						bridge.product.check();
						queue.intent = { ...queue.intent, run: session.projection.active, internalContinuation: true };
					}
					return { kind: "continue", continue: next };
				},
			}),
			hook(ToolTask, {
				async beforeTool(call, api, context) {
					const product = bridge.product;
					if (api.conversationId !== session.root.id) return;
					const dynamic = product?.operationTools.find((op) => op.name === call.name);
					const operation = dynamic ?? operations?.tools.find((op) => op.name === call.name);
					if (!product) return operation ? { block: "operation_denied" } : undefined;
					try {
						const turnId = session.readActiveTurnId();
						const signal = context.abortSignal;
						const tool = product.tool(call.name);
						if (!tool) return { block: "tool_not_loaded" };
						if (operation) {
							if (!product.activeNames().includes(call.name)) return { block: "tool_not_loaded" };
							if (
								!signal ||
								(dynamic &&
									(tool.name !== dynamic.name ||
										!isDeepStrictEqual(structuredClone(tool.inputSchema), dynamic.parameters))) ||
								(operation.plugin && !product.lease.invokeOperation) ||
								(operation.supportsParallelToolCalls && !tool.supportsParallelToolCalls) ||
								!(await product.lease.authorizeOperation?.(
									tool,
									structuredClone(call.arguments),
									signal,
									operation.target,
								))
							)
								return { block: "operation_denied" };
						}
						if (
							!turnId ||
							!signal ||
							!(await product.lease.snapshot.toolPolicy.authorize(
								{ sessionId, turnId, toolName: call.name, input: structuredClone(call.arguments) },
								signal,
							))
						)
							return { block: "tool_denied" };
						product.check();
						signal.throwIfAborted();
					} catch {
						return { block: "tool_authorization_failed" };
					}
				},
			}),
		],
	});
	registry.install(hooks);
	function registration(definition: ToolDeclaration) {
		const toolName = definition.name;
		return defineTool({
			name: toolName,
			description: definition.description,
			parameters: definition.inputSchema,
			// 用户编辑稿和反馈是下一步的执行依据，不能按普通工具的 50 KiB / 2000 行裁剪。
			...(definition.preserveInteraction === true && { outputLimits: { maxBytes: 1024 * 1024, maxLines: 230000 } }),
			replay: "unsafe",
			executionMode: definition.supportsParallelToolCalls ? "parallel" : "sequential",
			async execute(args, api, context) {
				const turnId = session.readActiveTurnId();
				const product = bridge.product;
				const signal =
					context.abortSignal &&
					(product?.lease.revoked
						? AbortSignal.any([context.abortSignal, product.lease.revoked])
						: context.abortSignal);
				const toolCallId = api.callId;
				const startedAt = Date.now();
				const phases: { label: string; atMs: number }[] = [];
				pending.set(api.taskId, { startedAt, phases, toolCallId });
				events.emit({ type: "tool.start", toolName, toolCallId, startedAt, args: structuredClone(args) });
				try {
					const tool = product ? product.tool(toolName) : read;
					if (
						!turnId ||
						!signal ||
						!tool ||
						tool.name !== toolName ||
						!args ||
						typeof args !== "object" ||
						Array.isArray(args) ||
						api.conversationId !== session.root.id
					)
						throw new Error("Missing tool binding");
					signal.throwIfAborted();
					const values = Object.fromEntries(Object.entries(args));
					const current = () =>
						!signal.aborted && session.readActiveTurnId() === turnId && pending.has(api.taskId);
					const input = tool.validateInput?.(values) ?? values;
					product?.check();
					signal.throwIfAborted();
					const result = await tool.execute({
						sessionId,
						turnId,
						toolCallId,
						input,
						signal,
						messages: product?.request().messages,
						onUpdate(partialResult) {
							if (current()) events.emit({ type: "tool.update", toolName, toolCallId, partialResult });
						},
						reportPhase(label) {
							if (!current()) return;
							const atMs = Date.now() - startedAt;
							phases.push({ label, atMs });
							events.emit({ type: "tool.phase", toolName, toolCallId, label, atMs });
						},
					});
					signal.throwIfAborted();
					product?.check();
					// 插件可以正常返回 void，旧合同的 details.result 此时为 undefined。与 JSON 一样省略可选空字段，不放宽对非法值的拒绝。
					const raw = result.details;
					const details =
						raw && typeof raw === "object" && Object.getPrototypeOf(raw) === Object.prototype
							? Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined))
							: raw;
					if (!current() || (details !== undefined && !isJsonValue(details)))
						throw new Error("Invalid tool result");
					const payload = !result.isError ? product?.lease.stagedTool?.(toolCallId) : undefined;
					if (payload !== undefined) {
						if (!isJsonValue(payload)) throw new Error("Invalid product effect");
						await api.commit(async (tx) => {
							const task = await tx.task(api.taskId);
							const ref = await tx.doc(turnBinding, api.conversationId);
							if (!task?.owner || task.abortRequested || !current() || ref.turnId !== turnId)
								throw new Error("Expired product effect");
							ref.effects ??= [];
							ref.effects.push({
								task: api.taskId,
								generation: task.owner,
								callId: toolCallId,
								toolName,
								payload,
							});
						}, context);
					}
					return {
						output: [...result.content],
						isError: result.isError ?? false,
						...(details !== undefined && { details }),
					};
				} catch {
					const code =
						toolName === "read"
							? signal?.aborted
								? "read_cancelled"
								: "managed_read_failed"
							: signal?.aborted
								? "tool_cancelled"
								: "tool_failed";
					return { output: [{ type: "text" as const, text: code }], isError: true };
				}
			},
		});
	}
	const started: Parameters<typeof managedOperations>[2] = (taskId, toolName, toolCallId, args) => {
		const startedAt = Date.now();
		pending.set(taskId, { startedAt, phases: [], toolCallId });
		events.emit({ type: "tool.start", toolCallId, toolName, startedAt, args: structuredClone(args) });
	};
	function install(tools: readonly ToolDeclaration[], dynamic: DurableOperations["tools"] = []) {
		const reserved = new Set([
			"subagent_master",
			...(operations?.tools ?? []).map((t) => t.name),
			...dynamic.map((t) => t.name),
		]);
		const ordinary = tools.filter((tool) => !reserved.has(tool.name)).map(registration);
		const managed =
			operations && dynamic.length ? managedOperations(session, operations, started, dynamic).tools : undefined;
		// Pi 同名 install 验证后同步替换，避免先卸载、分两次发布形成空窗或遗留旧路由。
		registry.install(defineExtension({ name: "tengen.catalog", tools: [...ordinary, ...(managed ?? [])] }));
	}
	if (read) install([read]);
	if (operations) registry.install(managedOperations(session, operations, started));
	bridge.onCatalog = (product) => install(product.catalog(), product.operationTools);
	// 只有真实 Task 的结果 Entry 落盘后才对外结算。
	function committed(entry: EntryRecord) {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || !entry.byTaskId) return;
		const timing = pending.get(entry.byTaskId);
		if (!timing) return;
		pending.delete(entry.byTaskId);
		if (timing.toolCallId !== message.toolCallId) throw new Error("Durable tool identity mismatch");
		const turnId = session.readActiveTurnId();
		if (turnId && !message.isError && !bridge.product?.lease.revoked?.aborted)
			bridge.product?.lease.committedTool?.(turnId, message.toolCallId);
		events.emit({
			type: "tool.end",
			...timing,
			toolName: message.toolName,
			isError: message.isError,
			durationMs: Date.now() - timing.startedAt,
			result: { content: message.content, details: message.details },
		});
	}
	return { registry, committed, clear: () => pending.clear() };
}
