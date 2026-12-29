import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { createSession, type Session } from "@earendil-works/pi-durable";
import type {
	ConversationDocument,
	RuntimeHostSessionAssembly,
	RuntimeHostSessionBackend,
} from "@pi-square/runtime-core";
import {
	projectConversationDocumentHistory,
	selectConversationDocumentMessages,
} from "@pi-square/runtime-core/conversation";
import { WriterStorage } from "../storage/close.js";
import {
	type Append,
	appendKind,
	apply,
	captureLedger,
	command,
	type DurableLedgerOptions,
	initialize,
	openLedger,
} from "./document.js";

function unavailable(): never {
	throw new Error("Unsupported Durable ledger operation");
}
const reject = async () => unavailable();

function assembleLedger(
	{ sessionId, agentId, cwd }: DurableLedgerOptions,
	sessionPath: string,
	readDocument: () => ConversationDocument,
	append: (input: Append) => Promise<string>,
	dispose: () => Promise<void>,
): RuntimeHostSessionAssembly {
	const readMessages = () => selectConversationDocumentMessages(readDocument());
	return {
		lifecycle: { sessionId, agentId, sessionPath, dispose },
		workspaceView: { readWorkingDirectory: () => cwd },
		historyReader: { readHistory: () => projectConversationDocumentHistory(readDocument()) },
		conversationView: { readDocument },
		conversationController: {
			async appendMessage(record) {
				return { entryId: await append({ type: "message.append", record }) };
			},
		},
		metadataController: {
			readName: () => readDocument().name,
			async appendEntry(customType, data) {
				await append({
					type: "custom.append",
					entryId: randomUUID(),
					customType,
					timestamp: new Date().toISOString(),
					data,
				});
			},
			setName: reject,
			setLabel: reject,
		},
		historyController: {
			setName: reject,
			navigateForEdit: reject,
			switchBranch: reject,
			appendBranchSummary: reject,
			deleteMessage: reject,
			replaceLastUserMessage: reject,
			forkSession: reject,
		},
		executionController: { isBusy: () => false, reconfigure: unavailable },
		configurationController: { setSteeringMode: unavailable, setFollowUpMode: unavailable },
		modelController: {
			selectModel: reject,
			refreshAuth: reject,
			setThinkingLevel: unavailable,
		},
		modelView: {
			readCurrentModel: () => undefined,
			readAvailableModels: () => [],
			refreshAvailableModels: unavailable,
			resolveApiKey: reject,
		},
		corePorts: {
			eventStream: { subscribe: () => () => undefined },
			turnControl: {
				prompt: reject,
				promptWhenAvailable: reject,
				retry: reject,
				continue: reject,
				abort: async () => undefined,
			},
			stateReader: {
				readMessages,
				readState: () => ({
					thinkingLevel: "off",
					isStreaming: false,
					messageCount: readMessages().length,
					contextWindow: 0,
					contextPercent: null,
					activeToolNames: [],
				}),
			},
		},
	};
}

export function createDurableLedgerBackend(options: DurableLedgerOptions): RuntimeHostSessionBackend {
	const binding = captureLedger(options);
	const { directory, cwd, sessionId, agentId, signal } = binding;
	return {
		async createAssembly(request): Promise<RuntimeHostSessionAssembly> {
			if (
				request.executionMode !== "sandbox" ||
				request.sessionId !== sessionId ||
				request.cwd !== cwd ||
				(request.agent !== undefined && request.agent.id !== agentId) ||
				(request.sessionDir !== undefined && request.sessionDir !== directory) ||
				request.model !== undefined
			)
				throw new Error("Invalid Durable ledger request");
			const { lease, restored } = await openLedger(binding, request.sessionPath);
			let storage: WriterStorage | undefined;
			let session: Session | undefined;
			let closed = false;
			let revoked = false;
			let draining = Promise.resolve();
			let closing: Promise<void> | undefined;
			function check() {
				if (revoked) throw new Error("Durable ledger unavailable");
				try {
					lease.assertLedgerHeld();
				} catch (error) {
					revoked = true;
					throw error;
				}
			}
			async function close() {
				closed = true;
				await draining;
				await storage?.close(session);
				storage = undefined;
				session = undefined;
				await lease.release();
			}
			function dispose() {
				closing ??= close().catch((error) => {
					closing = undefined;
					throw error;
				});
				return closing;
			}
			try {
				signal.throwIfAborted();
				if (restored) check();
				storage = new WriterStorage(lease.path);
				const writer = createSession(await storage.open());
				session = writer;
				writer.subscribeClose(() => {
					revoked = true;
				});
				const state = restored ?? (await initialize(writer, binding));
				if (!restored) await lease.publish();
				check();
				function readDocument() {
					if (closed) throw new Error("Durable ledger closed");
					check();
					return state.document;
				}
				// Pi 允许下一事务在上一次公布前开始。串行到业务投影也已公布为止，
				// 关闭只封住新写入，不丢弃已经接收的操作；失败仍由各自的调用者接收。
				function append(input: Append) {
					readDocument();
					const data = copyJson(input, { omitUndefinedProperties: true });
					const operation = command(data);
					const pending = draining.then(async () => {
						check();
						const result = apply(state.document, operation);
						const tail = await writer.commit(async (tx) => {
							if ((await tx.latestEntryId(state.conversationId)) !== state.tail) {
								revoked = true;
								throw new Error("Changed Durable ledger tail");
							}
							check();
							if (!result.changed) return state.tail;
							const entry = await tx.appendEntry(state.conversationId, {
								kind: appendKind,
								data: {
									version: 1,
									revision: result.document.revision,
									parentId: state.document.activeLeafId,
									command: data,
								},
							});
							check();
							return entry.id;
						}, ctx);
						check();
						state.document = result.document;
						state.tail = tail;
						return operation.type === "message.append" ? operation.record.id : operation.entryId;
					});
					draining = Promise.allSettled([pending]).then(() => undefined);
					return pending;
				}
				return assembleLedger(binding, lease.path, readDocument, append, dispose);
			} catch (error) {
				try {
					await dispose();
				} catch (cleanup) {
					lease.retainRollback(dispose);
					throw new AggregateError([error, cleanup], "Durable ledger rollback failed");
				}
				throw error;
			}
		},
	};
}
