import { dirname } from "node:path";
import type { StreamFunction } from "@pi-square/ai";
import {
	mapRuntimeSessionObservationEvent,
	type RuntimeResourceContext,
	type RuntimeResources,
	type RuntimeSessionCreateRequest,
} from "@pi-square/runtime-core";
import type { ConversationDocument } from "@pi-square/runtime-core/conversation";
import type { SessionContextRecord } from "@pi-square/runtime-core/kernel";
import { createDurableSessionBackend } from "./backend.js";
import { type ManualChildren, manualPolicy } from "./children/manual.js";
import type { DurableForkDirectory } from "./fork.js";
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
		"maxQueueBytes" | "attachControl" | "operations" | "historyTree" | "internalInput" | "contextDelivery"
	> & {
		directory: string;
		revision: string;
		stream: StreamFunction;
		manualChildren?: ManualChildren;
		forks?: DurableForkDirectory;
		bindProduct?(resources: Awaited<ReturnType<AcquireProduct>>): DurableProduct;
	},
) {
	const { directory, revision, stream } = options;
	// 产品初始化早于 attachSession；工具、参与者和关闭回调都必须读到同一条经后端核实的路径。
	const active = new Map<string, { path: string; session?: DurableSession }>();
	const path = (id: string) => active.get(id)?.path ?? familyPath(directory, familyKey(id));
	const rejectWrite = async (): Promise<never> => {
		throw new Error("Durable conversation writes require the owning session");
	};
	async function readDocument(id: string): Promise<ConversationDocument> {
		const session = active.get(id)?.session;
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
					return active.get(id)?.session ? ("valid" as const) : ("missing" as const);
				},
				async dispose() {
					if (active.size) throw new Error("Durable product sessions still active");
				},
			};
		},
		createBackend(acquire: AcquireProduct) {
			return createDurableSessionBackend({
				forks: options.forks,
				directory,
				async bind(request) {
					const { sessionId, agent } = request;
					if (!sessionId || !agent || !revision) throw new Error("Missing Durable product identity");
					if (active.has(sessionId)) throw new Error("Duplicate Durable product session");
					const slot: { path: string; session?: DurableSession } = {
						path: request.sessionPath ?? path(sessionId),
					};
					const children = options.manualChildren && manualPolicy(options.manualChildren);
					const contexts: SessionContextRecord[] = [];
					let resources: Awaited<ReturnType<AcquireProduct>> | undefined;
					let product: DurableProduct;
					const release = async () => {
						slot.session = undefined;
						contexts.length = 0;
						try {
							await resources?.dispose();
						} finally {
							active.delete(sessionId);
						}
					};
					active.set(sessionId, slot);
					try {
						resources = await acquire(request, {
							operation: request.sessionPath ? "resume" : "create",
							contextAppender: { append: (records) => contexts.push(...structuredClone(records)) },
							deliverAsyncContext: (records) =>
								options.contextDelivery && slot.session
									? slot.session.deliverContext(records, "triggerTurn")
									: rejectWrite(),
							abortCurrentRun() {
								if (slot.session) void slot.session.abort().catch(() => console.warn("Product abort failed"));
							},
							async reportObservation(event) {
								if (slot.session)
									slot.session.events.emit(
										mapRuntimeSessionObservationEvent(sessionId, event, event.timestamp, {
											turnId: slot.session.readActiveTurnId(),
										}),
									);
							},
						});
						product = options.bindProduct?.(resources) ?? { acquire: resources.acquireTurn };
					} catch (error) {
						try {
							await release();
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
						contextDelivery: options.contextDelivery,
						operations: options.operations,
						maxQueueBytes: options.maxQueueBytes,
						attachControl: options.attachControl,
						resources,
						contexts,
						attachSession(session) {
							slot.session = session;
						},
						dispose: release,
					};
				},
			});
		},
	};
}
