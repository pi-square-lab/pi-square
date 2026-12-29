import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, defineDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { Context, Message, UserMessage } from "@pi-square/ai";
import type { RuntimeTurnPrompt } from "@pi-square/runtime-core";
import {
	type AgentRunPreparationResult,
	composeModelCallSystemPrompt,
	type ModelCallFrame,
	type RuntimeSnapshotAcquireContext,
	type RuntimeSnapshotLease,
	type RuntimeToolDefinition,
	type RuntimeToolExecutionRequest,
	type RuntimeToolResult,
	type RuntimeTurnModelBinding,
	resolveModelCallFrame,
	type SessionContextRecord,
	type SessionInput,
} from "@pi-square/runtime-core/kernel";

import type { DurableOperations } from "./operation.js";

export type ToolDeclaration = Pick<
	RuntimeToolDefinition,
	"name" | "description" | "inputSchema" | "supportsParallelToolCalls"
> & { readonly preserveInteraction?: true };
/** catalog 只声明本代可能物化的工具上限；真正的执行者只能来自本次已绑定的请求帧。 */
export type DeferredResult = { finish(result: RuntimeToolResult, signal: AbortSignal): Promise<RuntimeToolResult> };
export interface DurableProductLease extends RuntimeSnapshotLease {
	/** 当前 Run 不得合并其他来源的输入，指定优先也必须等下一轮重新绑定。 */
	readonly isolateInput?: boolean;
	readonly modelBinding: RuntimeTurnModelBinding;
	readonly catalog?: readonly ToolDeclaration[];
	/** 仅本轮有效的 Host 路由；同一声明必须存在于本轮产品目录中。 */
	readonly operationTools?: DurableOperations["tools"];
	readonly revoked?: AbortSignal;
	/** 自动压缩只接纳提供摘要策略及明确保留预算的产品代次。 */
	readonly compaction?: {
		readonly automatic: boolean;
		readonly keepRecentTokens: number;
		/** 触发摘要的预留空间，不改变回答的输出上限。 */
		readonly reserveTokens?: number;
	};
	/** 受管插件仍走原帧。只把最终物理派发换成已绑定的 Host 调用。 */
	invokeOperation?(
		tool: RuntimeToolDefinition,
		request: RuntimeToolExecutionRequest,
		issue: (input: unknown, signal: AbortSignal) => Promise<string | undefined>,
	): Promise<RuntimeToolResult | DeferredResult>;
	/** 重启后仅由能按原身份重建结果门的装配提供，无此能力时禁止交付。 */
	restoreOperation?(name: string, callId: string): DeferredResult | undefined;
	authorizeOperation?(
		tool: RuntimeToolDefinition,
		input: unknown,
		signal: AbortSignal,
		target: string,
	): Promise<boolean>;
	takeContinuationKey?(): string | undefined;
	readonly effectSources?: readonly (readonly (string | undefined)[])[];
	stagedTool?(callId: string): unknown;
	restoreTools?(
		receipts: readonly { toolName: string; callId: string; payload: unknown; details: unknown }[],
		consumed: (key: string) => boolean,
	): void;
	committedTool?(turnId: string, toolCallId: string): void;
}
export interface DurableProduct {
	/** 仅在 acceptsPrompt 明确接受带模型键的请求时，允许将推理覆盖随原输入排队。 */
	readonly queuedReasoning?: true;
	/** 持久准入前的同步检查，不获取租约。"direct" 仅允许在当前事务直接绑定，不进入队列。 */
	acceptsPrompt?(request: Readonly<RuntimeTurnPrompt>): boolean | "direct";
	/** 仅显式继续：按原代次纯投影已绑定的静态上下文，禁止重新执行输入 Hook 或产生副作用。 */
	restorePromptContext?(request: Readonly<RuntimeTurnPrompt>): readonly SessionContextRecord[];
	acquire(context: RuntimeSnapshotAcquireContext): Promise<DurableProductLease>;
	/** 只能按原版重绑，不得降级调用 acquire 读取当前版本。 */
	restore?(reference: BindingReference): Promise<DurableProductLease>;
}

type BindingReference = { snapshot: string; model: string; policy: string; turnId: string };
export type EffectProof = { task: TaskId; generation: TaskId; callId: string; toolName: string; payload: JsonValue };
export const turnBinding = defineDoc<
	BindingReference & { effects?: EffectProof[]; dynamicOperations?: true; contextTrigger?: true }
>({
	kind: "pi-square.binding",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ snapshot: "", model: "", policy: "", turnId: "" }),
	checkpointWhen: () => true,
});

function contextMessages(input: SessionInput) {
	return [...(input.context ?? []), ...(input.trailingContext ?? [])].flatMap((record): UserMessage[] =>
		record.modelVisible
			? [{ role: "user", content: record.content, timestamp: record.timestamp ?? input.message.timestamp }]
			: [],
	);
}

export class ProductTurn {
	readonly deferred = new Map<TaskId, DeferredResult>();
	private readonly prepared = new Map<string, SessionInput>();
	private restored?: SessionInput;
	private started = false;
	private preparation?: AgentRunPreparationResult;
	private frame?: ModelCallFrame;
	private view?: Context;
	private disposed = false;
	private toolsStopped = false;
	private dynamic?: DurableOperations["tools"];
	readonly revoked?: AbortSignal;
	constructor(
		readonly lease: DurableProductLease,
		readonly sessionId: string,
		private readonly operations?: DurableOperations,
		private readonly grant?: AbortSignal,
	) {
		this.revoked = grant && lease.revoked ? AbortSignal.any([grant, lease.revoked]) : (grant ?? lease.revoked);
	}

	// 在租约已被接管后、首次异步持久化前捕获声明。失败仍由原释放路径结算。
	get operationTools(): DurableOperations["tools"] {
		if (this.dynamic) return this.dynamic;
		const declaredTools = this.lease.operationTools;
		if (declaredTools !== undefined && !Array.isArray(declaredTools))
			throw new Error("Invalid dynamic operation catalog");
		const tools: DurableOperations["tools"] = declaredTools ? structuredClone(declaredTools) : [];
		if (tools.length) {
			if (!this.operations || !this.lease.authorizeOperation) throw new Error("Missing dynamic operation host");
			const names = new Set(this.operations.tools.map((t) => t.name));
			const targets = new Set(this.operations.tools.map((t) => t.target));
			const catalog = this.catalog();
			for (const tool of tools) {
				const declared = catalog.filter((t) => t.name === tool.name);
				if (
					!tool.name.trim() ||
					names.has(tool.name) ||
					targets.has(tool.target) ||
					!/^desktop:[a-f0-9]{64}$/.test(tool.target) ||
					declared.length !== 1 ||
					!isDeepStrictEqual(structuredClone(declared[0].inputSchema), tool.parameters)
				)
					throw new Error("Invalid dynamic operation binding");
				names.add(tool.name);
				targets.add(tool.target);
			}
		}
		this.dynamic = tools;
		return tools;
	}
	async persist(tx: Tx, id: ConversationId, revision: string, turnId: string) {
		const reference = this.reference(revision, turnId);
		const state = await tx.doc(turnBinding, id);
		delete state.effects;
		if (this.grant) state.contextTrigger = true;
		else delete state.contextTrigger;
		if (this.operationTools.length) state.dynamicOperations = true;
		else delete state.dynamicOperations;
		Object.assign(state, reference);
	}
	reference(revision: string, turnId: string): BindingReference {
		const {
			snapshot,
			modelBinding: { model },
		} = this.lease;
		if (!snapshot.id) throw new Error("Missing snapshot identity");
		const policy = createHash("sha256")
			.update(
				JSON.stringify([
					revision,
					snapshot.id,
					snapshot.tokenBudget,
					snapshot.reservedOutputTokens,
					this.catalog().map((t) => [t.name, t.inputSchema, ...(t.preserveInteraction ? ["interaction-v1"] : [])]),
					...(this.lease.effectSources ? [this.lease.effectSources] : []),
					...(this.operationTools.length ? [["desktop-operations-v1", this.operationTools]] : []),
					...(this.operations?.tools.flatMap(({ name, target, acceptanceOnly }) =>
						acceptanceOnly ? [["acceptance-only", name, target]] : [],
					) ?? []),
					...(this.operations?.tools.flatMap(({ name, target, stopTurnOnCancel }) =>
						stopTurnOnCancel ? [["stop-on-cancel", name, target]] : [],
					) ?? []),
					// 受管声明不能在重开时被移除，或被同名新代次替换后绕过原结果门。
					...(this.operations?.tools.flatMap(({ name, plugin, target }) =>
						plugin ? [[name, target, plugin.pluginId, plugin.toolId, plugin.activationId]] : [],
					) ?? []),
				]),
			)
			.digest("hex");
		return { snapshot: snapshot.id, model: `${model.provider}/${model.id}`, policy, turnId };
	}
	catalog(): readonly ToolDeclaration[] {
		return this.lease.catalog ?? [...this.lease.snapshot.tools.values()];
	}
	check() {
		if (this.disposed || this.revoked?.aborted) throw new Error("Turn binding revoked");
	}
	async release() {
		if (this.disposed) return;
		this.disposed = true;
		this.deferred.clear();
		await this.lease.release();
	}
	restoreContext(message: UserMessage, context: readonly SessionContextRecord[]) {
		if (context.length) this.restored = { message, context };
	}
	async prepare(
		turnId: string,
		messages: Message[],
		requests: readonly (RuntimeTurnPrompt | undefined)[],
		signal: AbortSignal,
		createdAt: number,
		additional?: readonly SessionContextRecord[],
	) {
		this.view = undefined;
		this.frame = undefined;
		this.check();
		const { snapshot, modelBinding } = this.lease;
		const common = { sessionId: this.sessionId, turnId, modelBinding, signal };
		// 继续不新增输入。原 Entry 已被压缩或在模型视图中无法唯一定位时，不能猜测插入点。
		const restored = this.restored;
		const anchor =
			restored &&
			messages.filter(
				(m) =>
					m.role === "user" &&
					m.timestamp === restored.message.timestamp &&
					isDeepStrictEqual(m.content, restored.message.content),
			);
		if (anchor && anchor.length !== 1) throw new Error("Original product input unavailable");
		for (const request of requests) {
			if (!request) continue;
			const key = request.messageId;
			if (!key || this.prepared.has(key)) continue;
			const prepared = await snapshot.inputRequestPreparer?.prepare(
				{ payload: request, displayText: request.text, messageId: key },
				{ ...common, queueing: this.prepared.size > 0 },
			);
			if (prepared?.action === "handled") throw new Error("Prompt handled without model admission");
			if (!prepared && (request.promptRef || request.attachments?.length))
				throw new Error("Missing product input preparer");
			this.prepared.set(
				key,
				prepared?.input ?? {
					messageId: key,
					context: request.context,
					message: {
						role: "user",
						content: [{ type: "text", text: request.text }, ...(request.images ?? [])],
						timestamp: Date.now(),
					},
				},
			);
		}
		const inputs = [...this.prepared.values()];
		const input = inputs[0];
		// 只替换本轮用户消息的模型视图，不能改写原始 Entry 或把隐藏上下文投给 UI。
		let index = requests.length - 1;
		for (let i = messages.length - 1; i >= 0 && index >= 0; i--) {
			const current = messages[i];
			if (current.role !== "user") continue;
			const original = requests[index--];
			if (!original?.messageId) continue;
			const value = this.prepared.get(original.messageId);
			if (!value) throw new Error("Missing prepared input");
			messages.splice(
				i,
				1,
				...contextMessages({ ...value, trailingContext: [] }),
				value.message,
				...contextMessages({ ...value, context: [] }),
			);
		}
		if (restored && anchor) {
			const index = messages.indexOf(anchor[0]);
			if (index < 0) throw new Error("Original product input replaced");
			messages.splice(index, 0, ...contextMessages(restored));
		}
		const providers = await Promise.all(
			snapshot.contextProviders.map((provider) =>
				provider.provide(
					{
						sessionId: this.sessionId,
						turnId,
						input,
						conversation: {
							sessionId: this.sessionId,
							createdAt,
							version: messages.length,
							messages: structuredClone(messages),
							events: [],
						},
					},
					signal,
				),
			),
		);
		messages.unshift(...providers.flat());
		const frame = await resolveModelCallFrame(snapshot, { ...common, input, messages });
		if (!this.started && input) {
			this.preparation = await snapshot.agentRunPreparer?.prepare({
				...common,
				input,
				messages,
				resolveSystemPrompt: async () => composeModelCallSystemPrompt(frame),
			});
			this.started = true;
		}
		if (this.preparation?.context && input) {
			const source = messages.indexOf(input.message);
			if (source >= 0)
				messages.splice(
					source + 1 + contextMessages({ ...input, context: [] }).length,
					0,
					...contextMessages({ message: input.message, context: this.preparation.context }),
				);
		}
		if (additional?.length && input)
			messages.push(...contextMessages({ message: input.message, context: additional }));
		const transformed =
			(await snapshot.modelCallContextTransformer?.transform({ ...common, messages }, signal)) ?? messages;
		const finalized =
			(await snapshot.modelCallMessageFinalizer?.finalize({ ...common, messages: transformed }, signal)) ??
			transformed;
		this.check();
		signal.throwIfAborted();
		this.frame = frame;
		this.view = {
			messages: [...finalized],
			// 覆盖指令后旧布局的字符偏移已经失效。
			...(!this.preparation?.instructionOverride && {
				systemPromptStableLength: frame.systemPromptStableLength,
				promptCacheSystemPromptBlocks: frame.promptCacheSystemPromptBlocks,
			}),
			systemPrompt: composeModelCallSystemPrompt({
				instructions: this.preparation?.instructionOverride ?? frame.instructions,
			}),
		};
	}
	activeNames() {
		return [...(this.frame?.tools.keys() ?? [])];
	}
	request() {
		this.check();
		if (!this.view || !this.frame) throw new Error("Missing product request");
		return { ...this.view, promptCacheKey: this.frame.promptCacheKey, tools: [...this.frame.tools.values()] };
	}
	stopTools() {
		this.toolsStopped = true;
	}
	tool(name: string) {
		this.check();
		if (this.toolsStopped) return undefined;
		return this.frame?.tools.get(name) ?? this.frame?.unlistedTools?.get(name);
	}
	async continuation(turnId: string, answer: Message, signal: AbortSignal) {
		this.check();
		const { snapshot, modelBinding } = this.lease;
		const result = await snapshot.continuationPolicy?.collect({
			sessionId: this.sessionId,
			turnId,
			modelBinding,
			signal,
			messages: [...(this.view?.messages ?? []), answer],
		});
		this.check();
		signal.throwIfAborted();
		const first = result?.[0];
		return first && ("message" in first ? first.message : first).content;
	}
}
