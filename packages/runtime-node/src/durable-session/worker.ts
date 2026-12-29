import { getModelReasoningPreset } from "@pi-square/ai";
import type {
	ConversationDocument,
	RuntimeContextSummaryResult,
	RuntimeHostSessionAssembly,
	RuntimeHostSessionBackend,
	RuntimeSessionContextController,
} from "@pi-square/runtime-core";
import { KERNEL_ERROR_CODES, KernelError, sessionBusyError } from "@pi-square/runtime-core/kernel";
import { fitsHistoryPage } from "../durable-catalog/history-page.js";
import { projectHistoryTail, projectHistoryWindow } from "../durable-catalog/history-tail.js";
import type { DurableContext, DurableHandlers } from "../durable-protocol/index.js";
import { captureExtensions, checked, type DurableSessionExtensions, internalStarter } from "./extensions.js";
import { appendLedger, ledgerPorts } from "./ledger.js";
import { dto, type Peer, prompt, type Scope, type SessionCommand, supportsHistoryTree, viewPages } from "./wire.js";

function summaryResult({ summary, tokensBefore, details }: RuntimeContextSummaryResult) {
	return { summary, tokensBefore, ...(details !== undefined && { details: dto(details) }) };
}

export function workerPorts(
	scope: Scope,
	backend: RuntimeHostSessionBackend,
	publish: Peer["publish"],
	declared?: DurableSessionExtensions,
	ledger?: true,
) {
	const extensions = captureExtensions(declared);
	let assembly: RuntimeHostSessionAssembly | undefined;
	let opening: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	let unsubscribe: (() => void) | undefined;
	let retired = false;
	let position = 0;
	let deferredProgress: NodeJS.Timeout | undefined;
	// 重订前排队输入可能已接棒。保留上一轮已发的收尾和当前生命周期边界，不复制执行历史。
	let previous: { position: number; body: ReturnType<typeof dto> }[] = [];
	let discardedThrough = 0;
	const edges = new Map<string, { position: number; body: ReturnType<typeof dto> }>();
	let readView = viewPages(undefined, ledger);
	let writing: ReturnType<typeof appendLedger> | undefined;
	let preview: { id: string; document: Promise<ConversationDocument> } | undefined;
	const waits = new Map<string, AbortController>();
	function current() {
		if (!assembly || closing || retired) throw new Error("Worker unavailable");
		return assembly;
	}
	async function open(sessionPath?: string, sessionDir?: string) {
		const { family: sessionId, cwd, agentId } = scope;
		assembly = await backend.createAssembly({
			sessionId,
			cwd,
			sessionPath,
			sessionDir,
			executionMode: "sandbox",
			getSessionId: () => sessionId,
		});
		if (
			assembly.lifecycle.sessionId !== sessionId ||
			assembly.lifecycle.agentId !== agentId ||
			assembly.workspaceView.readWorkingDirectory() !== cwd ||
			(sessionPath && assembly.lifecycle.sessionPath !== sessionPath)
		)
			throw new Error("Worker binding mismatch");
		if (ledger) ledgerPorts(scope, assembly);
		if (extensions) {
			const host = assembly.extensionHost;
			if (!host || !extensions.endpoints.every(({ token }) => host.hasEndpoint(token)))
				throw new Error("Worker extension unavailable");
			if (extensions.startInternalInput) internalStarter(assembly);
			readView = viewPages(() => extensions.encode(host));
		}
		unsubscribe = assembly.corePorts.eventStream.subscribe((event) => {
			if (event.type === "session.extension" && !extensions?.allowed(event)) return;
			const kind = event.channel === "assistant" ? "progress" : "committed";
			const body = dto(event);
			position++;
			if (event.type === "session.lifecycle") {
				if (event.phase === "agent_start") {
					discardedThrough = Math.max(discardedThrough, previous.at(-1)?.position ?? 0);
					previous = [...edges.values()];
					edges.clear();
				}
				edges.set(event.phase, { position, body });
			} else if (event.type === "conversation.turn.started") {
				edges.set("started", { position, body });
			} else if (event.type === "conversation.message.appended") {
				// 缺口只保存提交引用，正文始终来自重新拉取的已提交文档。
				const { message: _message, ...reference } = event;
				edges.set(`entry:${event.entryId}`, { position, body: dto(reference) });
				if (edges.size > 64) {
					const first = edges.entries().next().value;
					if (first) {
						discardedThrough = Math.max(discardedThrough, first[1].position);
						edges.delete(first[0]);
					}
				}
			} else if (
				event.type === "conversation.turn.completed" ||
				event.type === "conversation.turn.cancelled" ||
				event.type === "conversation.turn.failed"
			)
				edges.set("terminal", { position, body });
			clearTimeout(deferredProgress);
			const frame = { kind, eventId: event.eventId, position, body } as const;
			if (!publish(frame) && kind === "progress") {
				// 合并限流期间的进度。若模型在首个增量后挂起，不能把唯一可见增量永久丢弃。
				const retry = () => {
					if (retired || position !== frame.position) return;
					if (!publish(frame)) schedule();
				};
				function schedule() {
					deferredProgress = setTimeout(retry, 1000);
					deferredProgress.unref();
				}
				schedule();
			}
		});
	}
	function release() {
		retired = true;
		clearTimeout(deferredProgress);
		closing ??= (async () => {
			for (const controller of waits.values()) controller.abort();
			// 装配失败由 open 回传，失败时 Backend 自身负责回滚。
			await opening?.catch(() => undefined);
			// 读取失败由原请求交付；不得在同一连接仍在读取时交锁。
			if (preview) await Promise.allSettled([preview.document]);
			if (writing) await Promise.allSettled([writing]);
			await assembly?.lifecycle.dispose();
			unsubscribe?.();
			assembly = undefined;
			readView = viewPages();
			await backend.dispose?.();
		})().catch((error) => {
			closing = undefined;
			throw error;
		});
		return closing;
	}
	let mutating = false;
	async function run(cmd: SessionCommand, ctx: DurableContext) {
		const session = current();
		if (cmd.kind === "appendMessage" || cmd.kind === "appendEntry") {
			if (ledger !== true || !unsubscribe) throw new Error("Worker ledger unavailable");
			if (writing) return { busy: true };
			ctx.signal.throwIfAborted();
			writing = appendLedger(scope, session, cmd);
			try {
				return await writing;
			} finally {
				writing = undefined;
			}
		}
		if (ledger) throw new Error("Unsupported ledger command");
		if (cmd.kind === "history") {
			if (!supportsHistoryTree(session) || !session.conversationView) throw new Error("Worker history unavailable");
			// 控制端视图可能滞后；最终提交仍由会话后端在同一事务内裁决。
			if (
				mutating ||
				session.executionController.isBusy() ||
				session.queueController?.readQueueState().entries.length ||
				session.contextController?.readState().isCompacting ||
				session.conversationView.readDocument().revision !== cmd.revision
			)
				return { busy: true };
			const { input } = cmd;
			const history = session.historyController;
			mutating = true;
			try {
				if (input.action === "appendBranchSummary")
					return await history.appendBranchSummary(input.parentId, input.summary, input.details, input.fromHook);
				return await history[input.action](input.id);
			} catch (error) {
				if (error instanceof KernelError && error.code === KERNEL_ERROR_CODES.SESSION_BUSY) return { busy: true };
				throw error;
			} finally {
				mutating = false;
			}
		}
		const turn = session.corePorts.turnControl;
		const queue = session.queueController;
		if (!queue?.commands) throw new Error("Missing Worker queue");
		switch (cmd.kind) {
			case "prompt": {
				const input = prompt(cmd.input);
				switch (cmd.mode) {
					case "prompt":
						return turn.prompt(input);
					case "replay":
						if (turn.replayPrompt) return turn.replayPrompt(input);
						break;
					case "queue":
						if (turn.queuePromptIfRunning) return turn.queuePromptIfRunning(input);
						break;
					case "wait": {
						const controller = new AbortController();
						waits.set(ctx.requestId, controller);
						try {
							return await turn.promptWhenAvailable(input, AbortSignal.any([ctx.signal, controller.signal]));
						} finally {
							waits.delete(ctx.requestId);
						}
					}
				}
				throw new Error("Unsupported Worker command");
			}
			case "rename":
				return session.historyController.setName(cmd.name);
			case "fork":
				return session.historyController.forkSession(cmd.id);
			case "retry":
				return turn.retry();
			case "model": {
				const { modelView, modelController } = session;
				const model = modelView.readAvailableModels().find((m) => `${m.provider}/${m.id}` === cmd.key);
				const preset = model && getModelReasoningPreset(model);
				const level = cmd.thinkingLevel;
				if (level !== undefined && (!model || !(preset?.levels ?? ["off"]).includes(level)))
					throw new Error("Unsupported Worker model level");
				await modelController.selectModel(cmd.key, cmd.strategy);
				if (level !== undefined) modelController.setThinkingLevel(level);
				else if (
					preset &&
					!preset.levels.includes(session.corePorts.stateReader.readState().thinkingLevel ?? "off")
				)
					modelController.setThinkingLevel(preset.default);
				return;
			}
			case "remove":
				return queue.commands.removeQueued(cmd.id, cmd.revision);
			case "recall":
				return queue.commands.recallQueued(cmd.id, cmd.revision);
			case "reorder":
				return queue.commands.reorderQueuedFollowUps(cmd.ids, cmd.revision);
			case "clear":
				return queue.commands.clear(cmd.revision);
			case "promote":
				return queue.sendQueuedNow(cmd.id);
			case "resume":
				return queue.resumeQueue();
			case "compact":
				return queue.commands.enqueueContextCompaction({ customInstructions: cmd.instructions }, cmd.revision);
		}
	}
	async function generate<T>(
		ctx: DurableContext,
		execute: (port: RuntimeSessionContextController, signal: AbortSignal) => Promise<T>,
	) {
		const port = current().contextController;
		if (!port || port.readState().isCompacting) throw new Error("Worker context unavailable");
		const controller = new AbortController();
		waits.set(ctx.requestId, controller);
		try {
			return await execute(port, AbortSignal.any([ctx.signal, controller.signal]));
		} finally {
			waits.delete(ctx.requestId);
		}
	}
	const handlers: DurableHandlers = {
		async open(input) {
			if (
				opening ||
				retired ||
				input.sessionId !== scope.family ||
				input.revision !== scope.revision ||
				input.ledger !== ledger ||
				(ledger && extensions) ||
				input.extensions !== extensions?.digest
			)
				throw new Error("Worker binding rejected");
			opening = open(input.sessionPath, input.sessionDir);
			await opening;
			return {
				sessionId: current().lifecycle.sessionId,
				position,
				...(ledger && { ledger }),
				...(extensions && { extensions: extensions.digest }),
			};
		},
		observe() {
			return {
				mode: "snapshot",
				position,
				snapshot: {
					sessionId: current().lifecycle.sessionId,
					discardedThrough,
					edges: [...previous, ...edges.values()],
				},
			};
		},
		async "session.preview"({ sessionId, tail, page }, ctx) {
			const session = current();
			if (
				sessionId === scope.family ||
				!supportsHistoryTree(session) ||
				!("readInactiveDocument" in session) ||
				typeof session.readInactiveDocument !== "function"
			)
				throw new Error("Branch preview unavailable");
			if (preview && preview.id !== sessionId) throw sessionBusyError();
			preview ??= { id: sessionId, document: session.readInactiveDocument(sessionId) };
			const pending = preview;
			try {
				const document = await pending.document;
				ctx.signal.throwIfAborted();
				if (
					current() !== session ||
					document.identity.sessionId !== sessionId ||
					document.identity.cwd !== scope.cwd ||
					document.identity.agentId !== scope.agentId
				)
					throw new Error("Unverified preview document");
				const window =
					page &&
					projectHistoryWindow(document, page === true ? { tail: true, limit: tail } : { ...page, limit: tail });
				const entries = window?.entries ?? projectHistoryTail(document, tail);
				if (!fitsHistoryPage(entries)) {
					if (window) throw new Error("Durable history page too large");
					return { sessionId, entries: [] };
				}
				return {
					sessionId,
					...(window && {
						page: {
							total: window.total,
							revision: window.revision,
							offset: page === true ? window.total - entries.length : page.offset,
						},
					}),
					entries: entries.map((entry) => {
						const value = dto(entry);
						if (!value || typeof value !== "object" || Array.isArray(value))
							throw new Error("Invalid branch entry");
						return value;
					}),
				};
			} finally {
				if (preview === pending) preview = undefined;
			}
		},
		"session.view"(request) {
			return readView(current(), request);
		},
		async "session.command"(cmd, context) {
			return { value: dto((await run(cmd, context)) ?? null) };
		},
		...(extensions && {
			async "session.extension"({ slot, input }, ctx) {
				const host = current().extensionHost;
				const endpoint = extensions.endpoints[slot];
				if (!endpoint || !host?.hasEndpoint(endpoint.token)) throw new Error("Unregistered Worker endpoint");
				const controller = new AbortController();
				waits.set(ctx.requestId, controller);
				try {
					const signal = AbortSignal.any([ctx.signal, controller.signal]);
					const result = await host.invoke(endpoint.token, checked(input, endpoint.input), signal);
					signal.throwIfAborted();
					const output = checked(result, endpoint.output);
					return { slot, ...(output !== undefined && { output }) };
				} finally {
					waits.delete(ctx.requestId);
				}
			},
		}),
		...(extensions?.startInternalInput && {
			async "session.startInternalInput"() {
				await internalStarter(current())();
				return { accepted: true };
			},
		}),
		"session.compact"(request, ctx) {
			return generate(ctx, async (port, signal) => {
				// compact 没有 signal 参数。仅在本请求拥有控制器时转发中止，迟到取消不得命中下一轮。
				const abort = () => {
					try {
						port.abortCompaction();
					} catch {
						// 中止通知失败不能推断原事务终态，仍按原回执结算。
						console.warn("Worker compaction cancellation failed");
					}
				};
				signal.addEventListener("abort", abort, { once: true });
				try {
					const result = await port.compact(request);
					return { ...summaryResult(result), firstKeptEntryId: result.firstKeptEntryId };
				} finally {
					signal.removeEventListener("abort", abort);
				}
			});
		},
		"session.summarize"(request, ctx) {
			return generate(ctx, async (port, signal) => {
				const result = await port.summarize({ ...request, signal });
				signal.throwIfAborted();
				return summaryResult(result);
			});
		},
		"session.cancelWait"({ id }) {
			const wait = waits.get(id);
			wait?.abort();
			return { accepted: !!wait };
		},
		async control({ action, turnId }) {
			if (ledger) throw new Error("Unsupported ledger control");
			const turn = current().corePorts.turnControl;
			if (action === "continue") await turn.continue();
			else if (action === "stop") {
				if (!turn.requestStopAtCheckpoint) throw new Error("Worker checkpoint stop unavailable");
				const checkpoint = turn.requestStopAtCheckpoint(turnId);
				return { accepted: checkpoint === "requested" || checkpoint === "already_requested", checkpoint };
			} else if (action === "force") {
				if (turn.readActiveTurnId?.() !== turnId) return { accepted: false };
				await turn.abort(turnId);
			} else await turn.abort();
			return { accepted: true };
		},
		async "session.release"() {
			await release();
			return { accepted: true };
		},
		async close() {
			await release();
			return { accepted: true };
		},
	};
	return { handlers, release };
}
