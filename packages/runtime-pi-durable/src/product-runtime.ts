import { dirname } from "node:path";
import type { StreamFunction } from "@tengen/ai";
import {
	mapRuntimeSessionObservationEvent,
	type RuntimeResourceContext,
	type RuntimeResources,
	type RuntimeSessionCreateRequest,
} from "@tengen/runtime-core";
import type { ConversationDocument } from "@tengen/runtime-core/conversation";
import type { SessionContextRecord } from "@tengen/runtime-core/kernel";
import { createDurableSessionBackend } from "./backend.js";
import { type ManualChildren, manualPolicy } from "./children/manual.js";
import type { DurableHostBinding } from "./ports.js";
import type { DurableProduct } from "./product.js";
import type { DurableSession } from "./session.js";
import { familyKey, familyPath } from "./storage/lease.js";

type AcquireProduct = (
	request: RuntimeSessionCreateRequest,
	context: RuntimeResourceContext,
) => Promise<
	RuntimeResources & {
		acquireTurn: DurableProduct["acquire"];
		dispose(): Promise<void>;
	}
>;

/** 一个组合根持有一个产品视图；不以 JSONL、内存 Repository 或离线连接作为备用写者。 */
export function createDurableProductRuntime(
	options: Pick<
		DurableHostBinding,
		"maxQueueBytes" | "attachControl" | "operations" | "historyTree" | "internalInput"
	> & {
		directory: string;
		revision: string;
		stream: StreamFunction;
		manualChildren?: ManualChildren;
		bindProduct?(resources: Awaited<ReturnType<AcquireProduct>>): DurableProduct;
	},
) {
	const { directory, revision, stream } = options;
	const active = new Map<string, DurableSession>();
	const path = (id: string) => familyPath(directory, familyKey(id));
	const rejectWrite = async (): Promise<never> => {
		throw new Error("Durable conversation writes require the owning session");
	};
	async function readDocument(id: string): Promise<ConversationDocument> {
		const session = active.get(id);
		if (!session) throw new Error("Inactive Durable product session");
		session.assertOpen();
		return structuredClone(session.projection.document);
	}
	return {
		createConversationPersistence({ conversationDir }: { conversationDir: string }) {
			if (conversationDir !== directory) throw new Error("Durable product root mismatch");
			return {
				documentStore: { readDocument, execute: rejectWrite, fork: rejectWrite },
				// 旧执行器的写接口不是产品资源，禁止由历史回调重新建立执行链路。
				repository: {
					create: rejectWrite,
					load: rejectWrite,
					append: rejectWrite,
					saveSnapshot: rejectWrite,
					close: rejectWrite,
				},
				continuationStore: { continueConversation: rejectWrite },
				resolveConversationPath: path,
				resolveSessionDirectory: (id: string) => dirname(path(id)),
				resolveSessionPath: path,
				async assessSessionPath(id: string, expected: string) {
					if (path(id) !== expected) return "path-mismatch" as const;
					return active.has(id) ? ("valid" as const) : ("missing" as const);
				},
				async dispose() {
					if (active.size) throw new Error("Durable product sessions still active");
				},
			};
		},
		createBackend(acquire: AcquireProduct) {
			return createDurableSessionBackend({
				directory,
				async bind(request) {
					const { sessionId, agent } = request;
					if (!sessionId || !agent || !revision) throw new Error("Missing Durable product identity");
					let current: DurableSession | undefined;
					const children = options.manualChildren && manualPolicy(options.manualChildren);
					const contexts: SessionContextRecord[] = [];
					const resources = await acquire(request, {
						operation: request.sessionPath ? "resume" : "create",
						contextAppender: { append: (records) => contexts.push(...structuredClone(records)) },
						deliverAsyncContext: rejectWrite,
						abortCurrentRun() {
							if (current) void current.abort().catch(() => console.warn("Product abort failed"));
						},
						async reportObservation(event) {
							if (current)
								current.events.emit(
									mapRuntimeSessionObservationEvent(sessionId, event, event.timestamp, {
										turnId: current.readActiveTurnId(),
									}),
								);
						},
					});
					let product: DurableProduct;
					try {
						product = options.bindProduct?.(resources) ?? { acquire: resources.acquireTurn };
					} catch (error) {
						try {
							await resources.dispose();
						} catch (cleanup) {
							throw new AggregateError([error, cleanup], "Product binding and rollback failed");
						}
						throw error;
					}
					return {
						sessionId: resources.sessionId,
						agentId: resources.identity.agentId ?? agent.id,
						cwd: resources.identity.cwd ?? "",
						revision,
						stream,
						model: resources.modelRuntime,
						children,
						product,
						historyTree: options.historyTree,
						internalInput: options.internalInput,
						operations: options.operations,
						maxQueueBytes: options.maxQueueBytes,
						attachControl: options.attachControl,
						resources,
						contexts,
						attachSession(session) {
							if (active.has(sessionId)) throw new Error("Duplicate Durable product session");
							active.set(sessionId, session);
							current = session;
						},
						async dispose() {
							if (current && active.get(sessionId) === current) active.delete(sessionId);
							current = undefined;
							contexts.length = 0;
							await resources.dispose();
						},
					};
				},
			});
		},
	};
}
