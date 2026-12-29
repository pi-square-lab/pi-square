import { dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import {
	type CommitObservation,
	type Conversation,
	ConversationBusy,
	Harness,
	ROOT_CONVERSATION_ID,
	type Storage,
	type SubmissionId,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	type RuntimeModelSelectionStrategy,
	type RuntimeSessionContextDeliveryMode,
	type RuntimeSessionTurnControl,
	type RuntimeTurnPrompt,
	type RuntimeTurnPromptOutcome,
	runtimeError,
} from "@pi-square/runtime-core";
import { sessionBusyError } from "@pi-square/runtime-core/failures";
import type { SessionContextRecord } from "@pi-square/runtime-core/kernel";
import { admit, controls, inspectInbox, orderItems, owner, policy, prepare, prepareInternal } from "./admission.js";
import { installChildren } from "./children/index.js";
import { Compaction, SummaryDeclined } from "./compaction.js";
import { committedEffects } from "./effects.js";
import { SessionEvents } from "./events.js";
import { type DurableForkDirectory, verifyForks } from "./fork.js";
import { prepareContext, restoreInput } from "./input.js";
import { BindingCancelled, BindingUnavailable, interruptible, ModelBridge } from "./model.js";
import { observeOperation, subscribeOperation } from "./operation.js";
import { ProductParticipants } from "./participants.js";
import { type DurableHostBinding, InputModes } from "./ports.js";
import { turnBinding } from "./product.js";
import { type Projection, restoreProjection, submissions, turn } from "./projection.js";
import { Queue } from "./queue.js";
import { finishClear } from "./queue-commands.js";
import { forceStop } from "./queue-control.js";
import { preflight, verifyRecovery } from "./recovery.js";
import { checkBranchPath } from "./storage/lease.js";
import { type DurableSessionInfo, ownershipRows } from "./storage/offline.js";
import { sessionRegistry } from "./tool.js";

export class DurableSession implements RuntimeSessionTurnControl {
	readonly modes = new InputModes();
	readonly events: SessionEvents;
	readonly queue: Queue;
	readonly bridge: ModelBridge;
	readonly compaction: Compaction;
	readonly participants?: ProductParticipants;
	projection!: Projection;
	root!: Conversation;
	harness!: Harness;
	private storage?: Storage;
	private observer?: CommitObservation;
	private subscriptions = new AbortController();
	private internalAdmission?: AbortController;
	private closing = false;
	private retryStorageClose = false;
	private failure?: Error;
	private idlePriority?: SubmissionId;

	constructor(
		readonly path: string,
		readonly binding: DurableHostBinding,
		readonly forks?: DurableForkDirectory,
		readonly branchPath?: string,
	) {
		this.events = new SessionEvents(binding.sessionId);
		this.queue = new Queue(
			this.events,
			this.modes,
			() => this.projection.active,
			(id) => this.release(true, id),
		);
		this.bridge = new ModelBridge(binding, this.events, () => this.readActiveTurnId());
		this.compaction = new Compaction(this);
		if (binding.resources?.documentParticipants?.length)
			this.participants = new ProductParticipants(binding.resources.documentParticipants);
	}

	async open(existing: boolean, requestedModel?: string) {
		const { binding, bridge } = this;
		const storage = await openNodeSqliteStorage(this.path);
		this.storage = storage;
		const { records, recover, selected, verified } = existing
			? await preflight(storage, binding, this.branchPath)
			: { records: [], recover: undefined, selected: ROOT_CONVERSATION_ID, verified: undefined };
		if (recover?.product) this.bridge.product = recover.product;
		const tools = sessionRegistry(this);
		if (binding.children) installChildren(tools.registry, binding.children, () => this.harness, bridge.children);
		if (recover?.product) bridge.onCatalog?.(recover.product);
		this.harness = await Harness.open(
			storage,
			{
				models: () => {
					bridge.children?.install(bridge.models);
					return bridge.models;
				},
				registry: tools.registry,
				inboxPolicy: policy(
					this.modes,
					() => (this.idlePriority ? { priorities: [this.idlePriority] } : this.queue.intent),
					selected,
					() => bridge.product?.lease.isolateInput === true || this.projection?.internalRun === true,
				),
				settings: () => {
					const lease = bridge.product?.lease;
					const budget = lease?.compaction;
					return {
						extensions: binding.children
							? tools.registry
									.snapshot()
									.installed()
									.filter((ext) => ext.name !== "pi-square.child.tools")
							: undefined,
						afterFailedRun: "keep",
						retry: { enabled: true, maxRetries: 1, baseDelayMs: 100 },
						compaction: {
							enabled: Boolean(
								lease?.snapshot.contextSummaryStrategy &&
									budget &&
									(this.compaction.automatic ?? budget.automatic),
							),
							keepRecentTokens: budget?.keepRecentTokens ?? 1,
							reserveTokens: budget?.reserveTokens ?? lease?.snapshot.reservedOutputTokens ?? 0,
							backgroundTokens: 0,
						},
					};
				},
				onReport: (report) => {
					if (report.kind === "storage_failed" || report.kind === "listener_error") this.fail(report.kind);
				},
			},
			ctx,
		);
		const opened = this.branchPath
			? await this.harness.conversation(selected, ctx)
			: await this.harness.root(ctx, {
					init: async (tx, id) => {
						if (existing) throw new Error("Missing Durable root");
						const { sessionId, agentId, cwd, revision } = binding;
						Object.assign(await tx.doc(owner, id), {
							sessionId,
							agentId,
							cwd,
							revision,
							createdAt: Date.now(),
							defaultModelKey: this.currentModelKey(),
							...(binding.historyTree && { historyTree: 1 }),
							...(binding.internalInput && { internalInput: 1 }),
							...(binding.contextDelivery && { contextDelivery: 1 }),
						});
						await tx.doc(controls, id);
					},
				});
		if (!opened) throw new Error("Missing Durable conversation");
		this.root = opened;
		const rows = await ownershipRows(verified ?? (await verifyForks(storage)), this.path);
		this.projection = await restoreProjection(
			this.harness,
			this.root,
			records,
			binding.sessionId,
			binding,
			() => bridge.contextWindow,
		);
		await verifyRecovery(this.root, records, recover);
		if (existing && (await this.harness.snapshot(controls, this.root.id, ctx))?.clearing) await finishClear(this);
		// 临时模型只出现在执行记录中；恢复时不从最后一条助手消息猜测默认模型。
		if (requestedModel !== undefined) {
			await this.selectModel(requestedModel, "if-changed");
		} else if (existing) {
			const saved = await this.harness.snapshot(owner, this.root.id, ctx);
			if (saved?.defaultModelKey !== undefined && saved.defaultModelKey !== this.currentModelKey()) {
				await this.applyModel(saved.defaultModelKey, "if-changed");
			}
		}
		await this.queue.refresh(this.harness, this.root);
		binding.children?.manual?.attach(this);
		const subscribed = new Set<TaskId>();
		this.observer = this.harness.observeCommits({
			advance: (publication) => {
				for (const change of publication.changes) {
					bridge.children?.observe(change);
					if (change.type === "entry") tools.committed(change.value);
					if (binding.operations?.wait) observeOperation(this, change, this.subscriptions.signal, subscribed);
				}
				this.queue.advance(publication);
				const terminal = this.projection.advance(publication, this.events);
				binding.children?.manual?.advance(publication.changes);
				if (terminal) {
					this.subscriptions.abort();
					this.subscriptions = new AbortController();
					subscribed.clear();
					tools.clear();
					this.bridge.end();
					if (binding.contexts) binding.contexts.length = 0;
					this.queue.settled(terminal);
					// 不从提交观察者重入 Session。只有上一批事实已提交后才可准入下一轮。
					this.scheduleRelease();
				}
			},
			end: () => {
				if (!this.closing) this.fail("storage_failed");
			},
		});
		if (this.participants) await this.participants.initialize(this);
		if (recover) {
			// 只让原 Tool Task 查询并交付已证实的结果，整批结束时停止；不借重开续发模型。
			this.projection.active = recover.id;
			this.queue.intent = { run: recover.id, stop: true };
		}
		await bridge.children?.resume(this.harness);
		if (recover) {
			this.harness.resume();
			for (const { taskId, key, completed } of recover.parked)
				subscribeOperation(this, taskId, key, this.subscriptions.signal, subscribed, completed);
			if (!recover.parked.some((item) => !item.completed)) await this.wait(recover.id);
		}
		return rows;
	}

	/** 同族只有当前 Conversation 可写。非活动成员和它继承的物理前缀在本次租约内不可变。 */
	async readInactiveDocument(row: DurableSessionInfo) {
		this.assertOpen();
		const { storage, forks, binding, harness } = this;
		if (!storage || !forks || !binding.historyTree || row.familyPath !== this.path || row.id === binding.sessionId)
			throw new Error("Inactive branch unavailable");
		const root = await harness.snapshot(owner, ROOT_CONVERSATION_ID, ctx);
		if (root?.sessionId !== row.familyId) throw new Error("Unverified family root");
		const link = root.forks?.find((item) => item.sessionId === row.id && item.path === row.path);
		if (row.id === row.familyId) {
			if (row.path !== this.path || !this.branchPath) throw new Error("Unverified root path");
		} else {
			const route = forks.resolve(row.id, row.path);
			if (!link || route?.familyId !== row.familyId || route.familyPath !== this.path)
				throw new Error("Unverified branch path");
			await checkBranchPath(dirname(dirname(this.path)), row.path);
		}
		const selected = link?.id ?? ROOT_CONVERSATION_ID;
		if (selected !== row.conversationId || selected === this.root.id) throw new Error("Unverified preview owner");
		const conversation = await harness.conversation(selected, ctx);
		if (!conversation) throw new Error("Missing preview conversation");
		const records = await submissions(storage, selected, link?.at);
		const projection = await restoreProjection(harness, conversation, records, row.id, binding);
		this.assertOpen();
		return projection.document;
	}

	private currentModelKey(): string {
		const model = this.binding.model.readCurrentModel();
		if (!model) throw new Error("Missing Durable session model");
		return `${model.provider}/${model.id}`;
	}

	private async applyModel(key: string, strategy: RuntimeModelSelectionStrategy) {
		try {
			await this.binding.model.selectModel(key, strategy);
		} catch {
			// 目录与凭证解析器的原始异常可能携带认证材料，不越过宿主边界。
			throw new Error("Durable model or credential unavailable");
		}
	}

	async selectModel(key: string, strategy: RuntimeModelSelectionStrategy) {
		this.assertOpen();
		await this.applyModel(key, strategy);
		this.assertOpen();
		await this.root.commit(async (tx) => {
			// 目录解析可能乱序返回；只保存 RuntimeModel 最终接受的选择。
			const state = await tx.doc(owner, this.root.id);
			state.defaultModelKey = this.currentModelKey();
		}, ctx);
	}

	quarantine(id: string) {
		this.fail(`operation_unknown:${id}`);
	}
	private fail(code: string) {
		if (this.failure) return;
		this.subscriptions.abort();
		this.failure = new Error(`Durable session failed: ${code}`);
		// fail 发出的是故障通知，不是 Pi 提交的终态；此时写者已隔离。
		this.participants?.detach();
		const error = runtimeError("INTERNAL_ERROR", this.failure.message, false);
		const turnId = this.readActiveTurnId();
		if (turnId) {
			this.projection.active = undefined;
			this.events.emit({ type: "conversation.turn.failed", turnId, error });
		} else this.events.emit({ type: "error", error });
		this.bridge.end(true);
		queueMicrotask(() => {
			void this.harness?.close(ctx).catch(() => console.warn("Durable storage close failed"));
		});
	}
	assertOpen() {
		if (this.failure) throw this.failure;
		if (this.closing) throw new Error("Durable session closed");
	}
	assertParticipantWritable() {
		if (this.failure) throw this.failure;
		if (!this.observer) throw new Error("Durable participant writer retired");
	}
	get idleForRefresh() {
		return (
			!this.closing &&
			!this.failure &&
			!!this.projection &&
			!this.busy &&
			!this.bridge.admitting &&
			!this.participants?.notifying
		);
	}
	get busy() {
		return this.projection.active !== undefined || this.compaction.busy;
	}
	readActiveTurnId() {
		return this.projection?.active ? turn(this.projection.active) : undefined;
	}
	requestStopAtCheckpoint(id: string) {
		this.assertOpen();
		if (!this.projection.active) return "idle" as const;
		if (this.readActiveTurnId() !== id) return "stale" as const;
		if (this.queue.intent?.stop) return "already_requested" as const;
		this.queue.intent = { ...this.queue.intent, run: this.projection.active, stop: true };
		this.queue.changed();
		return "requested" as const;
	}

	/** 只执行一次取消和退订。即使取消报错，仍需独立确认存储关闭。 */
	async stop() {
		if (this.closing) return;
		this.closing = true;
		this.internalAdmission?.abort();
		this.subscriptions.abort();
		this.bridge.cancelPreparation();
		try {
			// 不在未完成族核验的回滚路径调用 abort（它本身会启用调度）。
			if (this.observer && !this.failure) {
				if (this.compaction.busy) await this.compaction.stop();
				await this.root.abort(ctx, { background: true });
			}
		} finally {
			try {
				if (this.participants) await this.participants.close();
			} finally {
				this.observer?.detach();
				this.observer = undefined;
				this.events.close();
				this.bridge.end(true);
				await Promise.all([this.bridge.released(), this.bridge.children?.close()]);
			}
		}
	}

	async closeStorage() {
		if (!this.harness || this.retryStorageClose) return this.storage?.close(ctx);
		try {
			await this.harness.close(ctx);
			await this.harness.closed;
		} catch (error) {
			// Pi 缓存首次 close 的拒绝。只有 Harness 确已终止，下一次清理才可直接
			// 请求原 Storage 确认关闭；它若仍拒绝，写者锁继续保留。
			void this.harness.closed.then((end) => {
				// Pi 保留首次故障，早于关闭的写入错误可能遮住后续关闭错误。
				this.retryStorageClose = end.kind === "failed";
			});
			throw error;
		}
	}

	// 命令回执不等待下一轮执行，后续准入失败不能吞掉已取回的草稿。
	scheduleRelease() {
		queueMicrotask(() => {
			if (!this.closing && !this.failure && !this.busy)
				void this.release(false).catch(() => {
					if (!this.closing) this.fail("queue_reconciliation_failed");
				});
		});
	}

	async release(explicit: boolean, priority?: SubmissionId): Promise<void> {
		if (this.participants) await this.participants.flush();
		let unavailable = false;
		let compact: { id: string; instructions?: string } | undefined;
		this.assertOpen();
		const released = await this.root.commit(async (tx) => {
			this.assertOpen();
			const { live, state, inbox } = await inspectInbox(tx, this.root.id);
			if (live.run || state.barrier || this.compaction.busy) {
				if (explicit) throw new Error("Durable session busy");
				return [];
			}
			if (state.clearing) {
				if (explicit) throw new Error("Durable queue clear in progress");
				return [];
			}
			if (state.operations?.length) {
				if (explicit) throw new Error(`operation_unconfirmed:${state.operations[0].operationId}`);
				return [];
			}
			if (
				priority &&
				(!inbox.items.some((item) => item.id === priority && item.mode !== "write") ||
					(state.compact && !state.compact.before.includes(priority)))
			)
				throw new Error("Missing queued input or compaction barrier");
			if (explicit) {
				state.paused = false;
				if (live.runFailure) state.resumedFailure = live.runFailure.taskId;
			}
			if (state.paused || state.withdrawing) return [];
			if (state.compact && !inbox.items.some((item) => state.compact?.before.includes(item.id))) {
				compact = { id: state.compact.id, instructions: state.compact.instructions };
				return [];
			}
			if (!inbox.items.length) return [];
			try {
				const promoted =
					priority ??
					this.queue.intent?.priorities?.find((id) => !state.compact || state.compact.before.includes(id));
				const head = orderItems(inbox.items, state.order).find(
					(i) => i.mode !== "write" && (!promoted || i.id === promoted),
				);
				if (!head || head.mode === "write") throw new Error("Missing queued input");
				const record = await tx.submission(head.id);
				if (!record?.requestId?.startsWith("user:")) throw new Error("Missing user identity");
				const request = restoreInput(head.content, record.requestId.slice(5), head.entry?.data);
				const product = this.binding.product;
				if (
					(request.reasoning !== undefined && product?.queuedReasoning !== true) ||
					(request.modelKey !== undefined && product?.acceptsPrompt?.(request) !== true)
				)
					throw new BindingUnavailable("Durable queued model unavailable");
				await this.bind(tx, request, undefined, head.id);
			} catch (error) {
				if (explicit || (!(error instanceof BindingUnavailable) && !(error instanceof BindingCancelled)))
					throw error;
				unavailable = error instanceof BindingUnavailable;
				state.paused = true;
				return [];
			}
			this.idlePriority = priority;
			try {
				return await this.root.releaseInbox(tx);
			} finally {
				this.idlePriority = undefined;
			}
		}, ctx);
		if (compact && !this.closing && !this.compaction.busy) {
			try {
				const summary = await this.compaction.compact({ customInstructions: compact.instructions }, compact.id);
				this.events.emit({
					type: "compaction.end",
					success: true,
					reason: "manual",
					tokensBefore: summary.tokensBefore,
				});
			} catch (error) {
				if (!(error instanceof SummaryDeclined)) throw error;
				this.events.emit({
					type: "compaction.end",
					success: false,
					reason: "manual",
					errorMessage: "context_compaction_failed",
				});
			}
			return this.release(false);
		}
		if (unavailable)
			this.events.emit({
				type: "error",
				error: runtimeError("INTERNAL_ERROR", "Durable model or credential unavailable", false),
			});
		if (released.length && !this.closing) this.harness.resume();
		this.queue.changed();
	}

	private async bind(tx: Tx, request?: RuntimeTurnPrompt, signal?: AbortSignal, id?: SubmissionId) {
		this.assertOpen();
		signal?.throwIfAborted();
		if (this.compaction.busy) throw new Error("Durable compaction active");
		await this.bridge.begin(tx, this.root.id, request, signal, "turn", id && turn(id));
		this.assertOpen();
	}

	async deliverContext(records: readonly SessionContextRecord[], mode: RuntimeSessionContextDeliveryMode) {
		this.assertOpen();
		const grant = this.binding.contextDelivery;
		if (!grant || (mode !== "record" && mode !== "triggerTurn"))
			throw new Error("Unsupported Durable context delivery");
		grant.signal.throwIfAborted();
		// 工具、凭证和参与者都可能等待此次调用。不能等待自身完成，也不能把通知留在失败轮的 Inbox。
		if (this.busy || this.bridge.admitting || this.participants?.notifying) throw sessionBusyError();
		const revision = this.projection.document.revision;
		const entries = prepareContext(records, mode === "triggerTurn");
		this.internalAdmission ??= new AbortController();
		const signal = AbortSignal.any([grant.signal, this.internalAdmission.signal]);
		await this.participants?.flush();
		const id = await this.root.commit(async (tx) => {
			await tx.latestEntryId(this.root.id);
			const { live, state, inbox } = await inspectInbox(tx, this.root.id);
			this.assertOpen();
			signal.throwIfAborted();
			if (
				this.projection.document.revision !== revision ||
				this.busy ||
				live.run ||
				live.runFailure ||
				state.paused ||
				state.barrier ||
				state.compact ||
				state.clearing ||
				state.withdrawing ||
				state.operations?.length ||
				inbox.items.length ||
				this.queue.intent?.stop
			)
				throw sessionBusyError();
			// Pi 要求 admit 先于任何表写入；上下文、归属与本轮产品绑定仍是同一笔提交。
			const id = mode === "triggerTurn" ? await this.root.admit(tx, { type: "continue" }) : undefined;
			if (id !== undefined) await tx.appendEntry(this.root.id, { kind: "pi-square.continue", data: id });
			for (const entry of entries) await tx.appendEntry(this.root.id, entry);
			if (id !== undefined)
				await this.bridge.begin(tx, this.root.id, undefined, signal, "turn", turn(id), undefined, grant.signal);
			this.assertOpen();
			signal.throwIfAborted();
			return id;
		}, ctx);
		if (id === undefined) return this.participants?.notify(this.projection.document);
		const cancel = () => {
			if (!this.closing && this.projection.active === id)
				void this.root.abort(ctx).catch(() => this.fail("abort_failed"));
		};
		grant.signal.addEventListener("abort", cancel, { once: true });
		try {
			if (grant.signal.aborted) cancel();
			const result = await this.wait(id);
			if (result.error) throw result.error;
			if (result.status !== "completed") throw new Error("Durable context turn cancelled");
		} finally {
			grant.signal.removeEventListener("abort", cancel);
		}
	}

	// 只等待准入事务，不等待 Run 终态。普通 prompt、失败 continue 和队列召回都不提供此来源。
	async startInternalInput() {
		this.assertOpen();
		const { internalInput, sessionId } = this.binding;
		if (!internalInput) throw new Error("Missing Durable internal input binding");
		this.internalAdmission ??= new AbortController();
		const { signal } = this.internalAdmission;
		if (this.participants) await this.participants.flush();
		await this.root.commit(async (tx) => {
			this.assertOpen();
			signal.throwIfAborted();
			const input = await interruptible(prepareInternal(internalInput, sessionId), signal);
			signal.throwIfAborted();
			this.assertOpen();
			const request = { messageId: input.messageId, text: input.text };
			await admit(tx, this, request, input, "prompt", (id) => this.bind(tx, request, signal, id), "direct");
		}, ctx);
	}

	private async send(request: RuntimeTurnPrompt, mode: "prompt" | "queue" | "wait" | "replay", signal?: AbortSignal) {
		this.assertOpen();
		const snapshot = structuredClone(request);
		if (this.participants) await this.participants.flush();
		const product = this.binding.product;
		const placement = mode !== "replay" && product?.acceptsPrompt ? product.acceptsPrompt(snapshot) : true;
		if (placement !== true && placement !== "direct") throw new Error("Unsupported Durable product input");
		const input = prepare(snapshot, this.binding.sessionId);
		const result = await this.root.commit((tx) => {
			this.assertOpen();
			signal?.throwIfAborted();
			return admit(
				tx,
				this,
				snapshot,
				input,
				mode,
				async (id) => {
					await this.bind(tx, { ...snapshot, messageId: input.messageId }, signal, id);
					signal?.throwIfAborted();
				},
				!product ? false : product.acceptsPrompt ? placement : "implicit",
				this.binding.maxQueueBytes,
				product?.queuedReasoning,
			);
		}, ctx);
		if (result?.queued) {
			this.queue.changed();
		}
		return result;
	}

	private async wait(id: SubmissionId): Promise<RuntimeTurnPromptOutcome> {
		const submission = await this.harness.submission(id, ctx);
		if (!submission) throw new Error("Missing Durable submission");
		const record = await submission.wait(ctx).catch((error) => {
			// 关闭 Harness 会拒绝等待者，不能让通用关闭错误遮住操作不明或存储失败。
			throw this.failure ?? error;
		});
		if (this.failure) throw this.failure;
		if (this.participants) await this.participants.flush();
		return this.projection.outcome(record);
	}

	async replayPrompt(request: RuntimeTurnPrompt) {
		const result = await this.send(request, "replay");
		if (!result) return undefined;
		return this.outcome(result);
	}
	async prompt(request: RuntimeTurnPrompt): Promise<RuntimeTurnPromptOutcome> {
		const result = await this.send(request, "prompt");
		if (!result) throw new Error("Missing Durable admission");
		return this.outcome(result);
	}
	private async outcome(result: { id: SubmissionId; queued: boolean }): Promise<RuntimeTurnPromptOutcome> {
		if (result.queued)
			return {
				status: "queued",
				queueItemId: String(result.id),
				pendingCount: this.queue.readPendingMessageCount(),
			};
		return this.wait(result.id);
	}
	async promptWhenAvailable(request: RuntimeTurnPrompt, signal?: AbortSignal): Promise<RuntimeTurnPromptOutcome> {
		const snapshot = structuredClone(request);
		const context = signal ? withAbortSignal(signal, ctx) : ctx;
		for (;;) {
			this.assertOpen();
			await this.root.waitForIdle(context);
			let result: Awaited<ReturnType<DurableSession["send"]>>;
			try {
				result = await this.send(snapshot, "wait", signal);
			} catch (error) {
				if (error instanceof ConversationBusy) continue;
				throw error;
			}
			if (!result) throw new Error("Missing Durable admission");
			const { id, queued, existing } = result;
			if (queued)
				return { status: "queued", queueItemId: String(id), pendingCount: this.queue.readPendingMessageCount() };
			const cancel = () => {
				if (!existing && !this.closing && this.projection.active === id)
					void this.abort().catch(() => this.fail("abort_failed"));
			};
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				if (signal?.aborted) cancel();
				return await this.wait(id);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		}
	}
	async queuePromptIfRunning(request: RuntimeTurnPrompt) {
		const result = await this.send(request, "queue");
		if (!result) return { status: "idle" as const };
		if (!result.queued) throw new Error("Submission already placed");
		return {
			status: "queued" as const,
			behavior: request.streamingBehavior ?? ("followUp" as const),
			pendingCount: this.queue.readPendingMessageCount(),
			id: String(result.id),
		};
	}
	async abort(turnId?: string) {
		this.assertOpen();
		if (turnId !== undefined) {
			if (!(await forceStop(this, turnId)) && this.readActiveTurnId() === turnId)
				throw new Error("Missing checkpoint stop request");
			return;
		}
		this.internalAdmission?.abort();
		this.internalAdmission = undefined;
		this.bridge.cancelPreparation();
		if (this.compaction.busy) return this.compaction.stop();
		await this.root.abort(ctx);
	}
	async continue() {
		if (this.participants) await this.participants.flush();
		this.assertOpen();
		const id = await this.root.commit(async (tx) => {
			const { state, live, inbox } = await inspectInbox(tx, this.root.id);
			if (
				state.barrier ||
				state.operations?.length ||
				this.compaction.busy ||
				state.clearing ||
				state.withdrawing ||
				state.compact ||
				live.run ||
				((!state.paused || !this.binding.product) && inbox.items.length) ||
				!live.runFailure ||
				state.editedFailure === live.runFailure.taskId
			)
				throw new Error("Durable continuation blocked");
			const product = this.binding.product;
			// 通知仅授权一次唤醒。显式继续、重试和重开都不能用普通模型租约重放已取消的触发轮。
			if (this.binding.contextDelivery && (await tx.doc(turnBinding, this.root.id)).contextTrigger)
				throw new Error("Durable context continuation blocked");
			const previous = turn(live.runFailure.inputs[0]);
			const effects = product && (await committedEffects(tx, this.root.id, previous));
			// 再次失败后 inputs[0] 已是 continue 提交。只有 first 指向最初的用户 Entry。
			const first = live.runFailure.first;
			const entry = product?.restorePromptContext && first !== undefined ? await tx.entry(first) : undefined;
			if (product?.restorePromptContext && !entry) throw new Error("Missing Durable continuation input");
			const original = entry && this.projection.originalInput(entry);
			const saved = original && { ...(await tx.doc(turnBinding, this.root.id)) };
			const id = await this.root.admit(tx, { type: "continue" });
			await this.bridge.begin(
				tx,
				this.root.id,
				undefined,
				undefined,
				"turn",
				turn(id),
				async (bound, revision, turnId) => {
					if (original && saved && product?.restorePromptContext) {
						const ref = bound.reference(revision, turnId);
						if (
							saved.turnId !== previous ||
							saved.policy !== ref.policy ||
							saved.snapshot !== ref.snapshot ||
							saved.model !== ref.model
						)
							throw new Error("Original product context binding unavailable");
						bound.restoreContext(original.message, product.restorePromptContext(original.request));
					}
					await effects?.(bound, revision, turnId);
				},
			);
			this.assertOpen();
			await tx.appendEntry(this.root.id, { kind: "pi-square.continue", data: id });
			return id;
		}, ctx);
		const result = await this.wait(id);
		if (result.error) throw result.error;
	}
	retry() {
		return this.continue();
	}
	async rename(name: string) {
		this.assertOpen();
		await this.root.commit(async (tx) => {
			const { state, live } = await inspectInbox(tx, this.root.id);
			if (state.barrier || live.run) throw new Error("Durable session busy");
			await tx.appendEntry(this.root.id, { kind: "pi-square.name", data: name });
		}, ctx);
	}
}
