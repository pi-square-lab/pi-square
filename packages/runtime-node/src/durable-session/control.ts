import { randomUUID } from "node:crypto";
import type {
	HistoryEntry,
	RuntimeHostSessionAssembly,
	RuntimeHostSessionBackend,
	RuntimeSessionInputQueueMode,
	SessionEvent,
} from "@pi-square/runtime-core";
import { mapRuntimeSessionObservationEvent, type RuntimeSessionExtensionHost } from "@pi-square/runtime-core";
import {
	projectConversationDocumentHistory,
	selectConversationDocumentMessages,
} from "@pi-square/runtime-core/conversation";
import { sessionBusyError } from "@pi-square/runtime-core/kernel";
import type { SessionExtensionEndpointToken } from "@pi-square/runtime-core/session-extensions";
import type { DurableHistoryWindowRequest } from "../durable-catalog/history-page.js";
import { checkHistoryTail, projectHistoryTail, projectHistoryWindow } from "../durable-catalog/history-tail.js";
import { ownershipRow } from "../durable-catalog/ownership.js";
import {
	type DurableEvent,
	type DurableParams,
	DurableProtocolError,
	type DurableReply,
} from "../durable-protocol/index.js";
import { captureExtensions, checked, type DurableSessionExtensions } from "./extensions.js";
import { checkLedgerIdentity, type LedgerCommand, verifyAppend } from "./ledger.js";
import { dto, fetchView, type Peer, record, type Scope, type SessionCommand, type View } from "./wire.js";

function unavailable(): never {
	throw new Error("Unsupported remote session port");
}

/** 一代只交付一次 Session 句柄。断开后必须由 RuntimeHost 重新路由，旧句柄永不改绑。 */
export function remotePorts(
	scope: Scope,
	peer: Peer,
	isCurrent: () => boolean = () => true,
	retainOwnership = false,
	declared?: DurableSessionExtensions,
	canPreview?: (id: string, root: string) => boolean,
	ledger?: true,
) {
	const extensions = captureExtensions(declared);
	const historyLease = randomUUID();
	let delivered = 0;
	let observing: Promise<void> | undefined;
	const turnDeadline = () => Date.now() + 30 * 60_000;
	const listeners = new Set<(event: SessionEvent) => void>();
	let latest: { revision: number; view: View } | undefined;
	let retired: Pick<View, "rows"> | undefined;
	let active = false;
	let released = false;
	let used = false;
	let pending: Promise<void> | undefined;
	let dirty = false;
	let gap = false;
	let path: string | undefined;
	function retireView() {
		listeners.clear();
		// 旧会话句柄可能长期存活。断连或释放开始即丢弃正文，交锁确认前只保留脱敏归属。
		if (!released && latest) retired = { rows: retainOwnership ? latest.view.rows?.map(ownershipRow) : undefined };
		latest = undefined;
	}
	peer.signal.addEventListener("abort", retireView, { once: true });
	function current() {
		peer.signal.throwIfAborted();
		if (!isCurrent() || !active || gap || !latest) throw new Error("Worker snapshot unavailable");
		return latest.view;
	}
	// 同一时刻只读取一个分段快照；并发提交要求再取最新视图，不能让迟到旧页覆盖新代。
	function refresh(): Promise<void> {
		dirty = true;
		pending ??= (async () => {
			while (dirty && active) {
				dirty = false;
				const next = await fetchView(peer, scope.family, latest, ledger);
				if (ledger) checkLedgerIdentity(scope, next.view.document);
				if (path && next.view.path !== path) throw new Error("Worker session path changed");
				path = next.view.path;
				if (extensions) extensions.decode(next.view.extensionState);
				else if (next.view.extensionState !== undefined) throw new Error("Unexpected Worker observations");
				latest = next;
				if (!active || peer.signal.aborted) return retireView();
			}
		})().finally(() => {
			pending = undefined;
		});
		return pending;
	}
	function deliver(position: number, body: unknown) {
		if (!active || !isCurrent() || position <= delivered) return;
		if (
			!record(body) ||
			body.schemaVersion !== 1 ||
			body.sessionId !== scope.family ||
			typeof body.eventId !== "string" ||
			typeof body.type !== "string"
		)
			throw new Error("Invalid Worker event");
		if (body.type === "session.extension" && (!extensions || !extensions.allowed(body)))
			throw new Error("Invalid Worker extension observation");
		delivered = position;
		notify(body as unknown as SessionEvent);
	}
	function notify(event: SessionEvent) {
		for (const listener of listeners) {
			try {
				listener(event);
			} catch {
				console.warn("Remote session observer failed");
			}
		}
	}
	async function observe() {
		const result = await peer.request("observe", { streamId: scope.family, window: 32 });
		if (
			result.mode !== "snapshot" ||
			!record(result.snapshot) ||
			result.snapshot.sessionId !== scope.family ||
			!Array.isArray(result.snapshot.edges)
		)
			throw new Error("Invalid session observation");
		await refresh();
		if (!active || peer.signal.aborted) return;
		if (typeof result.snapshot.discardedThrough === "number" && delivered < result.snapshot.discardedThrough)
			throw new Error("Session observation exceeded replay window");
		const recover = gap;
		gap = false;
		for (const edge of result.snapshot.edges) {
			if (
				!record(edge) ||
				typeof edge.position !== "number" ||
				!Number.isSafeInteger(edge.position) ||
				edge.position > result.position
			)
				throw new Error("Invalid session boundary");
			if (edge.position <= delivered) continue;
			const body = edge.body;
			if (record(body) && body.type === "conversation.message.appended") {
				const entry = latest?.view.document.entries.find((item) => item.id === body.entryId);
				if (entry?.type !== "message" || entry.turnId !== body.turnId) throw new Error("Missing committed message");
				deliver(edge.position, { ...body, message: entry.message });
			} else deliver(edge.position, body);
		}
		// 初订由 RuntimeHost 的同步初始观察交付；缺口只能从重新核验的状态恢复，不能重放旧动作。
		if (recover && extensions && active && isCurrent()) {
			for (const event of extensions.decode(current().extensionState, true))
				notify(mapRuntimeSessionObservationEvent(scope.family, event));
		}
	}
	async function onEvent({ body, eventId, kind, position }: DurableEvent) {
		if (!active) return;
		const previous = observing;
		await previous;
		if (!record(body) || body.eventId !== eventId) throw new Error("Invalid Worker event");
		if (kind !== "progress") await refresh();
		if (previous === observing && !gap) deliver(position, body);
	}
	function onGap() {
		if (!active) return;
		gap = true;
		observing = (observing ?? Promise.resolve()).then(observe).catch(() => peer.close());
	}
	function cancelWait(requestId: string) {
		void peer.request("session.cancelWait", { id: requestId }).catch(() => peer.close());
	}
	let generation: AbortController | undefined;
	let mutating = false;
	let commands = 0;
	async function generate<M extends "session.compact" | "session.summarize">(
		method: M,
		input: unknown,
		external?: AbortSignal,
	) {
		current();
		external?.throwIfAborted();
		if (generation || mutating) throw sessionBusyError();
		const requestId = randomUUID();
		const controller = new AbortController();
		const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
		generation = controller;
		const cancel = () => cancelWait(requestId);
		try {
			const params = dto(input) as DurableParams<M>;
			signal.throwIfAborted();
			signal.addEventListener("abort", cancel, { once: true });
			let result: DurableReply<M>;
			try {
				result = await peer.request(method, params, { requestId, deadline: turnDeadline() });
			} finally {
				signal.removeEventListener("abort", cancel);
				// 中止或策略拒绝也可能更新忙碌态；不能把传输取消当成后端已结束。
				await peer.settled();
				await observing;
				await refresh();
				current();
			}
			// 手动压缩可能已提交，迟到取消不能抹去真实回执；临时摘要则不再交付。
			if (method === "session.summarize") signal.throwIfAborted();
			return result;
		} finally {
			generation = undefined;
		}
	}
	async function command<T = void>(cmd: SessionCommand, signal?: AbortSignal): Promise<T> {
		if (ledger) return unavailable();
		current();
		signal?.throwIfAborted();
		const requestId = randomUUID();
		const cancel = () => cancelWait(requestId);
		signal?.addEventListener("abort", cancel, { once: true });
		commands++;
		try {
			const result = await peer.request("session.command", dto(cmd) as SessionCommand, {
				requestId,
				deadline: turnDeadline(),
			});
			// RuntimeHostSession.stream 在 prompt 返回时退订；此前必须先投递已有的提交与终态。
			await peer.settled();
			await observing;
			await refresh();
			peer.signal.throwIfAborted();
			return result.value as T;
		} finally {
			commands--;
			signal?.removeEventListener("abort", cancel);
		}
	}
	async function mutate<T>(input: Extract<SessionCommand, { kind: "history" }>["input"]): Promise<T> {
		const view = current();
		if (!view.historyTree) return unavailable();
		if (mutating || generation || view.busy || view.queue?.entries.length || view.compaction?.isCompacting)
			throw sessionBusyError();
		mutating = true;
		try {
			const result = await command<T>({ kind: "history", revision: view.document.revision, input });
			if (record(result) && result.busy === true) throw sessionBusyError();
			return result;
		} catch (error) {
			// 提交后的参与者通知也可能失败。只核实当前视图，不重发原命令或把失败当成成功。
			if (error instanceof DurableProtocolError && error.source === "worker" && !peer.signal.aborted) {
				try {
					await refresh();
				} catch (cause) {
					throw new AggregateError([error, cause], "History command and refresh failed");
				}
			}
			throw error;
		} finally {
			mutating = false;
		}
	}
	async function control(action: "abort" | "continue" | "force", target?: string) {
		if (ledger) return unavailable();
		// 中止是会话级控制，观察缺口不应让用户失去取消入口；仍须核对进程代次。
		if (!active || !isCurrent() || !latest) throw new Error("Retired Worker");
		const turnId = target ?? (action === "abort" ? latest.view : current()).turnId ?? scope.family;
		commands++;
		try {
			const result = await peer.request(
				"control",
				{ turnId, action },
				action === "continue" ? { deadline: turnDeadline() } : {},
			);
			if (!result.accepted && action !== "force") throw new Error("Worker control rejected");
			await refresh();
		} finally {
			commands--;
		}
	}
	async function dispose() {
		active = false;
		retireView();
		if (peer.signal.aborted) return;
		if (!(await peer.request("session.release", {})).accepted) throw new Error("Worker release rejected");
		released = true;
		retired = undefined;
	}
	async function refreshedCall<T>(execute: (requestId: string) => Promise<T>, signal?: AbortSignal) {
		current();
		signal?.throwIfAborted();
		const requestId = randomUUID();
		const cancel = () => cancelWait(requestId);
		signal?.addEventListener("abort", cancel, { once: true });
		commands++;
		try {
			try {
				return await execute(requestId);
			} finally {
				signal?.removeEventListener("abort", cancel);
				// 命令可能已提交但通知或回执失败。同步最新视图，不允许在这里补发。
				await peer.settled();
				await observing;
				await refresh();
				current();
			}
		} finally {
			commands--;
		}
	}
	async function append(cmd: LedgerCommand) {
		const before = current();
		if (!ledger) return unavailable();
		if (mutating || before.busy) throw sessionBusyError();
		mutating = true;
		try {
			const { value } = await refreshedCall((requestId) => peer.request("session.command", cmd, { requestId }));
			if (record(value) && value.busy === true) throw sessionBusyError();
			if (!record(value) || typeof value.entryId !== "string") throw new Error("Invalid ledger receipt");
			verifyAppend(before.document, current().document, cmd, value.entryId);
			return { entryId: value.entryId };
		} finally {
			mutating = false;
		}
	}
	async function startInternalInput() {
		if (!extensions?.startInternalInput) return unavailable();
		const reply = await refreshedCall((requestId) => peer.request("session.startInternalInput", {}, { requestId }));
		if (!reply.accepted) throw new Error("Worker rejected internal input");
	}
	const extensionHost: RuntimeSessionExtensionHost | undefined = extensions && {
		hasEndpoint: (token) =>
			active && isCurrent() && !peer.signal.aborted && extensions.endpoints.some((e) => e.token === token),
		async invoke<Input, Output>(
			token: SessionExtensionEndpointToken<Input, Output>,
			input: Input,
			signal?: AbortSignal,
		): Promise<Output> {
			const slot = extensions.endpoints.findIndex((e) => e.token === token);
			const entry = extensions.endpoints[slot];
			if (!entry) return unavailable();
			const value = checked(input, entry.input);
			const reply = await refreshedCall(
				(requestId) =>
					peer.request("session.extension", { slot, ...(value !== undefined && { input: value }) }, { requestId }),
				signal,
			);
			signal?.throwIfAborted();
			return checked(reply.output, entry.output) as Output;
		},
		invokeSync: unavailable,
		readInitialObservations: () => extensions.decode(current().extensionState),
	};
	function assembly(): RuntimeHostSessionAssembly {
		const mode = (value: RuntimeSessionInputQueueMode) => {
			if (value !== "one-at-a-time") unavailable();
		};
		const queue = () => current().queue ?? unavailable();
		const names = (behavior: "steer" | "followUp") =>
			queue()
				.entries.filter((e) => e.behavior === behavior && e.kind !== "context_compaction")
				.map((e) => e.displayText);
		const setName = async (name: string) => command<void>({ kind: "rename", name });
		return {
			lifecycle: { sessionId: scope.family, agentId: scope.agentId, sessionPath: current().path, dispose },
			workspaceView: { readWorkingDirectory: () => scope.cwd },
			extensionHost,
			configurationController: { setSteeringMode: mode, setFollowUpMode: mode },
			contextController: current().compaction
				? {
						readState() {
							const state = current().compaction ?? unavailable();
							return generation ? { ...state, isCompacting: true } : state;
						},
						compact: (request) => generate("session.compact", request ?? {}),
						summarize: ({ signal, ...request }) => generate("session.summarize", request, signal),
						abortCompaction() {
							if (!active || !isCurrent() || !latest) throw new Error("Retired Worker");
							generation?.abort();
						},
						setAutoCompactionEnabled: unavailable,
					}
				: undefined,
			executionController: {
				isBusy: () => current().busy || !!generation || mutating,
				reconfigure(update) {
					if (update.mode !== "sandbox" || update.sessionId !== scope.family) unavailable();
				},
			},
			modelView: {
				readCurrentModel: () => current().state.model,
				readAvailableModels: () => {
					const {
						state: { model },
						models,
					} = current();
					if (models) return [...models];
					return model ? [model] : [];
				},
				refreshAvailableModels: unavailable,
				resolveApiKey: unavailable,
			},
			modelController: {
				selectModel: (key, strategy) => command({ kind: "model", key, strategy }),
				configureModel(thinkingLevel, modelKey) {
					const model = current().state.model;
					const key = modelKey ?? (model && `${model.provider}/${model.id}`);
					if (!key) return unavailable();
					return command({ kind: "model", key, strategy: modelKey ? "always" : "if-changed", thinkingLevel });
				},
				setThinkingLevel(level) {
					if (level !== current().state.thinkingLevel) unavailable();
				},
				refreshAuth: unavailable,
			},
			historyReader: { readHistory: () => projectConversationDocumentHistory(current().document) },
			conversationView: { readDocument: () => current().document },
			...(ledger && {
				conversationController: {
					appendMessage: async (record) =>
						append({ kind: "appendMessage", revision: current().document.revision, record: dto(record) }),
				},
			}),
			historyController: {
				setName,
				async forkSession(id) {
					const before = current();
					const result = await command<{ path: string; text: string }>({ kind: "fork", id });
					const branch = current().rows?.find((row) => row.path === result.path);
					if (
						!branch ||
						branch.familyId !== scope.family ||
						branch.familyPath !== before.path ||
						branch.id === scope.family ||
						before.rows?.some((row) => row.path === result.path || row.id === branch.id)
					)
						throw new Error("Unverified Worker fork");
					return result;
				},
				navigateForEdit: (id) => mutate({ action: "navigateForEdit", id }),
				switchBranch: (id) => mutate({ action: "switchBranch", id }),
				appendBranchSummary: async (parentId, summary, details, fromHook) =>
					mutate({
						action: "appendBranchSummary",
						parentId,
						summary,
						fromHook,
						details: details === undefined ? undefined : dto(details),
					}),
				deleteMessage: (id) => mutate({ action: "deleteMessage", id }),
				replaceLastUserMessage: (id) => mutate({ action: "replaceLastUserMessage", id }),
			},
			metadataController: {
				setName,
				readName: () => current().document.name,
				appendEntry: ledger
					? async (customType, data) => {
							await append({
								kind: "appendEntry",
								revision: current().document.revision,
								customType,
								...(data !== undefined && { data: dto(data) }),
							});
						}
					: unavailable,
				setLabel: unavailable,
			},
			corePorts: {
				stateReader: {
					readState: () => current().state,
					readMessages: () => selectConversationDocumentMessages(current().document),
				},
				eventStream: {
					subscribe(handler) {
						if (!active || !isCurrent() || peer.signal.aborted) throw new Error("Retired Worker");
						listeners.add(handler);
						return () => listeners.delete(handler);
					},
				},
				turnControl: {
					readActiveTurnId: () => current().turnId,
					prompt: (input) => command({ kind: "prompt", mode: "prompt", input: dto(input) }),
					async replayPrompt(input) {
						return (
							(await command<Awaited<
								ReturnType<RuntimeHostSessionAssembly["corePorts"]["turnControl"]["prompt"]>
							> | null>({ kind: "prompt", mode: "replay", input: dto(input) })) ?? undefined
						);
					},
					promptWhenAvailable: (input, signal) =>
						command({ kind: "prompt", mode: "wait", input: dto(input) }, signal),
					queuePromptIfRunning: (input) => command({ kind: "prompt", mode: "queue", input: dto(input) }),
					async requestStopAtCheckpointAsync(turnId) {
						if (!active || !isCurrent() || !latest) throw new Error("Retired Worker");
						const { checkpoint } = await peer.request("control", { turnId, action: "stop" });
						if (!checkpoint) throw new Error("Missing Worker checkpoint result");
						await refresh();
						return checkpoint;
					},
					abort: (turnId) => (turnId === undefined ? control("abort") : control("force", turnId)),
					continue: () => control("continue"),
					retry: () => command({ kind: "retry" }),
				},
			},
			queueController: ledger
				? undefined
				: {
						readQueueState: queue,
						readPendingMessageCount: () => queue().entries.length,
						readSteeringMode: () => "one-at-a-time",
						readFollowUpMode: () => "one-at-a-time",
						readSteeringMessages: () => names("steer"),
						readFollowUpMessages: () => names("followUp"),
						sendQueuedNow: (id) => command({ kind: "promote", id }),
						resumeQueue: () => command({ kind: "resume" }),
						commands: {
							removeQueued: (id, revision) => command({ kind: "remove", id, revision }),
							recallQueued: (id, revision) => command({ kind: "recall", id, revision }),
							reorderQueuedFollowUps: (ids, revision) => command({ kind: "reorder", ids: [...ids], revision }),
							clear: (revision) => command({ kind: "clear", revision }),
							enqueueContextCompaction: (request, revision) =>
								command({ kind: "compact", instructions: request?.customInstructions, revision }),
						},
					},
		};
	}
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			if (
				used ||
				request.sessionId !== scope.family ||
				request.executionMode !== "sandbox" ||
				request.cwd !== scope.cwd ||
				(request.agent && request.agent.id !== scope.agentId) ||
				request.model ||
				request.env ||
				request.thinkingLevel
			)
				throw new Error("Unsupported session binding");
			used = true;
			path = request.sessionPath;
			try {
				await peer.request("open", {
					backend: "durable",
					...(ledger && { ledger }),
					...(extensions && { extensions: extensions.digest }),
					revision: scope.revision,
					sessionId: scope.family,
					...(path !== undefined ? { sessionPath: path } : {}),
					...(request.sessionDir !== undefined ? { sessionDir: request.sessionDir } : {}),
				});
				active = true;
				observing = observe();
				await observing;
				return assembly();
			} catch (error) {
				try {
					await dispose();
				} catch (cleanup) {
					throw new AggregateError([error, cleanup], "Worker rollback failed");
				}
				throw error;
			}
		},
	};
	function previewPath(id: string) {
		const view = current();
		const activeRow = view.rows?.find((r) => r.id === scope.family);
		const target = view.rows?.find((r) => r.id === id);
		if (
			!view.historyTree ||
			!activeRow ||
			!target ||
			target.familyId !== activeRow.familyId ||
			target.familyPath !== activeRow.familyPath ||
			!canPreview?.(id, target.familyId)
		)
			throw new Error("Inactive branch unavailable");
		return target.path;
	}
	function activeFamily() {
		// 业务口撤权不能证明物理写者已退出。在监督口确认交锁前，用最后核实的族根排除离线抢锁。
		if (released || (!latest && !retired) || (!retainOwnership && !active)) return undefined;
		const available = () => active && !gap && !peer.signal.aborted && isCurrent();
		const projection = retainOwnership && !available() ? (latest?.view ?? retired) : current();
		if (!projection?.rows) throw new Error("Missing Worker directory");
		return {
			rows: available() ? structuredClone(projection.rows) : projection.rows.map(ownershipRow),
			activeId: scope.family,
			// 扩展需明确允许交锁；在途命令或未刷新的快照不能证明空闲。
			canHandoff() {
				if (!available() || commands || generation || mutating || pending) return false;
				const view = current();
				if (extensions && !extensions.canHandoff(view.extensionState)) return false;
				return !view.busy && !view.turnId && !view.queue?.entries.length && !view.compaction?.isCompacting;
			},
			available,
			historyLease,
			async readWindow(id: string, request: DurableHistoryWindowRequest) {
				if (id === scope.family) return projectHistoryWindow(current().document, request);
				const path = previewPath(id);
				const reply = await peer.request("session.preview", {
					sessionId: id,
					tail: request.limit,
					page: "tail" in request ? true : { offset: request.offset, revision: request.revision },
				});
				if (previewPath(id) !== path || !reply.page) throw new Error("Retired preview");
				return { ...reply.page, entries: reply.entries as HistoryEntry[], deferred: [] };
			},
			async preview(id: string, tail: number) {
				checkHistoryTail(tail);
				if (id === scope.family) return projectHistoryTail(current().document, tail);
				const path = previewPath(id);
				const reply = await peer.request("session.preview", { sessionId: id, tail });
				if (previewPath(id) !== path) throw new Error("Retired preview");
				return reply.entries as HistoryEntry[];
			},
			read(id: string, tail?: number) {
				if (id !== scope.family) throw new Error("Inactive branch history unavailable");
				const document = current().document;
				return tail === undefined
					? projectConversationDocumentHistory(document)
					: projectHistoryTail(document, tail);
			},
		};
	}
	async function turnDocument(turnId: string) {
		// Host 审批和 Worker 观察走不同通道。快照回执可能先于之前的事件投影完成，
		// 结清已收到的窗口再取值，让宿主能按同一轮订阅提交和终态。
		await observing;
		await refresh();
		await peer.settled();
		await observing;
		const view = current();
		return view.turnId === turnId ? view.document : undefined;
	}
	async function committedTools(turnId: string) {
		const document = await turnDocument(turnId);
		if (!document) throw new Error("Retired Worker turn");
		return document.entries.flatMap((entry) => {
			if (entry.type !== "message" || entry.turnId !== turnId) return [];
			const message = entry.message;
			if (
				!record(message) ||
				message.role !== "toolResult" ||
				message.isError ||
				!record(message.details) ||
				message.details.status !== "succeeded" ||
				typeof message.details.operationId !== "string" ||
				typeof message.toolCallId !== "string" ||
				typeof message.toolName !== "string"
			)
				return [];
			return [{ operationId: message.details.operationId, callId: message.toolCallId, name: message.toolName }];
		});
	}
	async function matchesTurn(turnId: string, modelKey: string) {
		const document = await turnDocument(turnId);
		if (!document) return false;
		const messages = selectConversationDocumentMessages(document);
		const last = [...messages].reverse().find((message) => message.role === "assistant");
		return !!last && `${last.provider}/${last.model}` === modelKey;
	}
	return { backend, onEvent, onGap, activeFamily, startInternalInput, matchesTurn, committedTools };
}
