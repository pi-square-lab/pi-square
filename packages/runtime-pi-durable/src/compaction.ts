import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CompactionTask, hook, type TaskId } from "@earendil-works/pi-durable";
import type { RuntimeContextSummaryRequest, RuntimeSessionContextController } from "@pi-square/runtime-core";
import type { ContextCompactionRecord, ManualContextCompactionInput } from "@pi-square/runtime-core/kernel";
import { controls, inspectInbox } from "./admission.js";
import { unsupported } from "./ports.js";
import { reconcileBarrier } from "./recovery.js";
import type { DurableSession } from "./session.js";

// 仅用于 Task 已结算且屏障已核销的业务失败；存储与归属错误仍阻断。
export class SummaryDeclined extends Error {}

export class Compaction implements RuntimeSessionContextController {
	private running?: Promise<unknown>;
	get busy() {
		return Boolean(this.running);
	}
	private task?: TaskId;
	private manual?: { input: ManualContextCompactionInput; record: ContextCompactionRecord };
	private auto?: boolean;
	get automatic() {
		return this.auto;
	}
	readonly hook = hook(CompactionTask, {
		beforeCompact: async (range, api, context) => {
			const { bridge, binding, projection } = this.session;
			if (!binding.product || api.conversationId !== this.session.root.id) return;
			// 不能让产品拒绝或策略错误退回 Pi 的缺省摘要模型。
			try {
				const product = bridge.product;
				const signal = context.abortSignal;
				if (!product || !signal) return { kind: "decline" };
				product.check();
				signal.throwIfAborted();
				const { snapshot, modelBinding } = product.lease;
				const common = { sessionId: binding.sessionId, modelBinding, customInstructions: range.instructions };
				let summary: string | undefined;
				if (range.reason === "manual" && snapshot.manualCompactionStrategy) {
					const input = { ...common, document: projection.document };
					const record = await snapshot.manualCompactionStrategy.compactManual(input, signal);
					if (record.firstKeptEntryId !== `pi:entry:${range.firstKept}`) return { kind: "decline" };
					this.manual = { input, record };
					summary = record.summary;
				} else if (snapshot.contextSummaryStrategy) {
					const records = range.messages.flatMap((m) =>
						m.role === "system"
							? []
							: [
									{
										type: m.role,
										modelVisible: true,
										content: JSON.stringify({
											role: m.role,
											content:
												m.role === "assistant"
													? m.content
															.filter((block) => block.type !== "thinking")
															.map((block) =>
																block.type === "toolCall"
																	? {
																			type: block.type,
																			id: block.id,
																			name: block.name,
																			arguments: block.arguments,
																		}
																	: { type: block.type, text: block.text },
															)
													: m.content,
										}),
									},
								],
					);
					summary = (await snapshot.contextSummaryStrategy.summarizeContext({ ...common, records }, signal))
						.summary;
				}
				product.check();
				signal.throwIfAborted();
				if (summary?.trim()) return { kind: "summary", summary };
			} catch {
				return { kind: "decline" };
			}
			return { kind: "decline" };
		},
	});
	private controller?: AbortController;
	constructor(private readonly session: DurableSession) {}
	readState() {
		return {
			isCompacting: this.busy,
			autoCompactionEnabled: this.auto ?? this.session.bridge.product?.lease.compaction?.automatic ?? false,
		};
	}
	setAutoCompactionEnabled(enabled: boolean) {
		if (enabled && !this.session.binding.product) unsupported("auto compaction");
		this.auto = enabled;
	}
	async summarize(request: RuntimeContextSummaryRequest) {
		this.session.assertOpen();
		if (this.session.busy) throw new Error("Durable session busy");
		const { signal, ...input } = request;
		if (!input.records.length || input.records.some((record) => record.modelVisible !== true))
			throw new Error("Expected model-visible summary input");
		const controller = new AbortController();
		const cancellation = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const running = this.summarizeTransient(structuredClone(input), cancellation);
		this.controller = controller;
		this.running = running;
		try {
			return await running;
		} finally {
			this.running = undefined;
			this.controller = undefined;
		}
	}
	// 调用方提供临时材料，不应占用 Pi 的压缩屏障、更新模型选择或写入会话。
	private async summarizeTransient(input: Omit<RuntimeContextSummaryRequest, "signal">, signal: AbortSignal) {
		const { product, sessionId } = this.session.binding;
		if (!product) return unsupported("external summary");
		await this.session.bridge.released();
		signal.throwIfAborted();
		const lease = await product.acquire({
			sessionId,
			operationId: crypto.randomUUID(),
			reason: "context_summary",
			signal,
		});
		try {
			const active = lease.revoked ? AbortSignal.any([signal, lease.revoked]) : signal;
			active.throwIfAborted();
			const strategy = lease.snapshot.contextSummaryStrategy;
			if (!strategy) return unsupported("external summary");
			const result = await strategy.summarizeContext(
				{ ...input, sessionId, modelBinding: lease.modelBinding },
				active,
			);
			active.throwIfAborted();
			return result;
		} finally {
			await lease.release();
		}
	}
	abortCompaction() {
		void this.cancel().catch(() => console.warn("Durable compaction cancellation failed"));
	}
	async cancel() {
		this.controller?.abort();
		if (this.task) await this.session.harness.abortTask(this.task, ctx);
	}
	async stop() {
		const pending = this.running;
		await this.cancel();
		// 调用者仍从原 compact Promise 接收错误；关闭方只等待收尾。
		if (pending) await Promise.allSettled([pending]);
	}
	async compact(request?: { readonly customInstructions?: string }, queuedId?: string) {
		this.session.assertOpen();
		if (this.session.busy) throw new Error("Durable session busy");
		this.controller = new AbortController();
		const running = this.perform(this.controller.signal, request?.customInstructions, queuedId);
		this.running = running;
		try {
			return await running;
		} finally {
			this.running = undefined;
			this.controller = undefined;
		}
	}
	private async perform(signal: AbortSignal, instructions?: string, queuedId?: string) {
		const { session } = this;
		const { root, bridge, harness } = session;
		let bound = false;
		try {
			await root.commit(async (tx) => {
				const { state, live, inbox } = await inspectInbox(tx, root.id);
				if (
					live.run ||
					state.compact?.id !== queuedId ||
					inbox.items.some((item) => !state.compact || state.compact.before.includes(item.id)) ||
					state.barrier ||
					state.paused ||
					state.withdrawing
				)
					throw new Error("Durable compaction blocked");
				const page = await tx.scanTasks(
					{ conversationId: root.id, kind: CompactionTask.definition.name, order: "descending" },
					1,
				);
				session.assertOpen();
				signal.throwIfAborted();
				await bridge.begin(tx, root.id, undefined, signal, "manual_compaction");
				bound = true;
				state.barrier = { previous: page.items[0]?.id ?? 0 };
			}, ctx);
			const id = await root.compact(instructions, ctx);
			this.task = id;
			if (signal.aborted) await this.cancel();
			await root.commit(async (tx) => {
				const state = await tx.doc(controls, root.id);
				if (!state.barrier) throw new Error("Lost compaction barrier");
				state.barrier.task = id;
			}, ctx);
			const task = await harness.waitForTask(id, ctx);
			const write = await root.commit((tx) => reconcileBarrier(tx, root), ctx);
			// 元数据可以在任务结算与屏障核销之间追加，末条并不一定是本次摘要。
			if (
				!write ||
				task.state.outcome.status !== "completed" ||
				task.state.outcome.result.submissionId !== write.submissionId
			)
				throw new SummaryDeclined("No committed Durable summary");
			const summary = session.projection.document.entries.find(
				(entry) => entry.type === "compaction" && session.projection.entryNumber(entry.id) === write.entryId,
			);
			if (summary?.type !== "compaction") throw new Error("Missing Durable compaction projection");
			if (this.manual)
				await bridge.product?.lease.snapshot.manualCompactionStrategy?.onManualCompactionCommitted?.(
					// Pi 会包装摘要正文；提交回调必须能按最终摘要与保留点定位同一条记录。
					{
						...this.manual.record,
						summary: summary.summary,
						summaryMessage: summary.summaryMessage ?? this.manual.record.summaryMessage,
					},
					this.manual.input,
					signal,
					session.projection.document,
				);
			return summary;
		} finally {
			this.manual = undefined;
			if (bound) bridge.end();
			this.task = undefined;
		}
	}
}
