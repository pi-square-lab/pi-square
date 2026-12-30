import type { StreamFunction } from "@pi-square/ai";
import type {
	ConversationDocument,
	RuntimeHostSessionAssembly,
	RuntimeModelRuntime,
	RuntimeResources,
	RuntimeSessionCreateRequest,
	RuntimeSessionInputQueueMode,
} from "@pi-square/runtime-core";
import {
	projectConversationDocumentHistory,
	selectConversationDocumentMessages,
} from "@pi-square/runtime-core/conversation";
import type { RuntimeToolDefinition, SessionContextRecord } from "@pi-square/runtime-core/kernel";
import type { DurableChildPolicy } from "./children/index.js";
import { type DurableForkDirectory, forkSession } from "./fork.js";
import { historyCommands } from "./history-tree.js";
import { appendEntry, setLabel } from "./metadata.js";
import type { DurableOperations } from "./operation.js";
import type { DurableProduct } from "./product.js";
import type { DurableControl } from "./queue-control.js";
import type { DurableSession } from "./session.js";
import { type DurableSessionInfo, sessionPreview } from "./storage/offline.js";

/** 由可信组合根提供。revision 覆盖授权上限、工具实现、模型端点及身份代次，不含凭证。 */
export interface DurableHostBinding {
	readonly sessionId: string;
	readonly agentId: string;
	readonly cwd: string;
	readonly revision: string;
	/** S2 只读装配必须提供；完整产品由当轮快照声明工具，不创建占位执行器。 */
	readonly read?: RuntimeToolDefinition;
	readonly product?: DurableProduct;
	/** 仅新隔离族；在准入事务中只读查询当前来源，不得回写或重入会话。 */
	readonly internalInput?: {
		resolve(): Promise<{ source: "goal"; id: string; text: string } | undefined>;
	};
	/** 仅新族：允许受信宿主提交产品上下文，并在空闲时显式唤醒。撤权信号不落盘。 */
	readonly contextDelivery?: { readonly signal: AbortSignal };
	readonly historyTree?: true;
	readonly resources?: Pick<
		RuntimeResources,
		"stateSource" | "extensionHost" | "toolController" | "documentParticipants"
	>;
	readonly contexts?: SessionContextRecord[];
	attachSession?(session: DurableSession): void;
	readonly children?: DurableChildPolicy;
	readonly operations?: DurableOperations;
	/** 宿主能交付的待发内容与草稿回执预算，按序列化后的 UTF-8 字节计。 */
	readonly maxQueueBytes?: number;
	attachControl?(control: DurableControl): void;
	readonly model: RuntimeModelRuntime;
	readonly stream: StreamFunction;
	dispose(): Promise<void>;
}

export interface DurableBackendOptions {
	readonly directory: string;
	readonly forks?: DurableForkDirectory;
	bind(request: RuntimeSessionCreateRequest): Promise<DurableHostBinding>;
}

export function unsupported(operation: string): never {
	throw new Error(`Unsupported isolated Durable operation: ${operation}`);
}

export class InputModes {
	steering: RuntimeSessionInputQueueMode = "one-at-a-time";
	followUp: RuntimeSessionInputQueueMode = "one-at-a-time";
}

export interface DurableAssembly extends RuntimeHostSessionAssembly {
	readonly historyTree?: true;
	startInternalInput?(): Promise<void>;
	familyRows(): readonly DurableSessionInfo[];
	readInactiveDocument?(id: string): Promise<ConversationDocument>;
}

export function assemble(
	session: DurableSession,
	dispose: () => Promise<void>,
	rows: DurableSessionInfo[],
): DurableAssembly {
	const { binding, projection, modes, events } = session;
	const { sessionId, agentId, model, cwd, read } = binding;
	const messages = () => selectConversationDocumentMessages(projection.document);
	let countedRevision: number | undefined;
	let count = 0;
	function messageCount() {
		// 同一提交会因流、队列和忙碌状态多次刷新。只缓存数值，不保留旧分支正文。
		const { revision } = projection.document;
		if (revision !== countedRevision) {
			count = messages().length;
			countedRevision = revision;
		}
		return count;
	}
	const active = rows.find((row) => row.conversationId === session.root.id);
	if (!active || active.id !== sessionId || active.path !== (session.branchPath ?? session.path))
		throw new Error("Missing trusted Durable family directory");
	let pendingForks = 0;
	let current: DurableSessionInfo | undefined;
	return {
		...(binding.historyTree && { historyTree: true as const }),
		...(binding.internalInput && { startInternalInput: () => session.startInternalInput() }),
		...(session.forks &&
			binding.historyTree && {
				async readInactiveDocument(id: string) {
					const row = rows.find((item) => item.id === id);
					if (!row || pendingForks) throw new Error("Unverified preview member");
					return session.readInactiveDocument(row);
				},
			}),
		familyRows() {
			session.assertOpen();
			// 提交和回执之间不能拿旧目录作跨族冲突裁决。非活动项只提供已核实的归属。
			if (pendingForks) throw new Error("Durable family directory pending fork");
			const { document } = projection;
			if (!current || current.revision !== document.revision) {
				const preview = sessionPreview();
				preview.add(document);
				current = Object.freeze({ ...active, ...preview.finish(document) });
			}
			const selected = current;
			return Object.freeze(rows.map((row) => (row === active ? selected : Object.freeze(row))));
		},
		lifecycle: { sessionId, agentId, sessionPath: session.branchPath ?? session.path, dispose },
		workspaceView: { readWorkingDirectory: () => cwd },
		extensionHost: binding.resources?.extensionHost,
		toolController: binding.resources?.toolController,
		configurationController: {
			setSteeringMode(mode) {
				modes.steering = mode;
			},
			setFollowUpMode(mode) {
				modes.followUp = mode;
			},
		},
		modelView: model,
		modelController: {
			selectModel: (key, strategy) => session.selectModel(key, strategy),
			setThinkingLevel: (level) => model.setThinkingLevel(level),
			refreshAuth: (token) => model.refreshAuth(token),
		},
		executionController: {
			isBusy: () => session.busy,
			reconfigure(update) {
				if (update.sessionId !== sessionId || update.mode !== "sandbox") unsupported("execution mode");
			},
		},
		historyReader: { readHistory: () => projectConversationDocumentHistory(projection.document) },
		conversationView: { readDocument: () => projection.document },
		historyController: {
			setName: (name) => session.rename(name),
			...historyCommands(session),
			forkSession: async (entryId) => {
				pendingForks++;
				try {
					const { path, text, branch } = await forkSession(session, entryId);
					rows.push({
						...active,
						...branch,
						path,
						parentSessionPath: active.familyPath,
						modifiedAt: branch.createdAt,
					});
					return { path, text };
				} finally {
					pendingForks--;
				}
			},
		},
		executionObservationStream: events.execution,
		corePorts: {
			turnControl: session,
			eventStream: events,
			stateReader: {
				readMessages: messages,
				readState: () => ({
					model: model.readCurrentModel(),
					thinkingLevel: model.readThinkingLevel(),
					isStreaming: projection.active !== undefined,
					messageCount: messageCount(),
					contextWindow: model.readCurrentModel()?.contextWindow ?? 0,
					contextPercent: null,
					activeToolNames: session.bridge.product?.activeNames() ?? (read ? [read.name] : []),
					...binding.resources?.stateSource.read(),
					...(session.branchPath && {
						parentSessionPath: active.familyPath,
						parentEntryId: projection.document.identity.parentEntryId,
					}),
				}),
			},
		},
		metadataController: {
			readName: () => projection.document.name,
			setName: (name) => session.rename(name),
			appendEntry: (customType, data) => appendEntry(session, customType, data),
			setLabel: (entryId, label) => setLabel(session, entryId, label),
		},
		queueController: session.queue,
		contextController: session.compaction,
		...(binding.contextDelivery && { contextDeliveryController: { deliver: session.deliverContext.bind(session) } }),
	};
}
