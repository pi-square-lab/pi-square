import type { ConversationDocumentStore } from "@pi-square/runtime-core/conversation";

/** Composition 所需的受管历史视图，写入只通过持锁的后端。 */
export interface CodingAgentConversationPersistence {
	readonly documentStore: Pick<ConversationDocumentStore, "readDocument">;
	/** 由本次受管绑定核验的会话关联路径。 */
	resolveConversationPath(sessionId: string): string;
	/** 宿主允许产品观察的会话制品目录。 */
	resolveSessionDirectory(sessionId: string): string | undefined;
	/** 对外暴露的可恢复会话路径；没有授权时不提供。 */
	resolveSessionPath(sessionId: string): string | undefined;
	dispose(): Promise<void>;
}

export interface CodingAgentConversationPersistenceFactoryContext {
	readonly conversationDir: string;
}

export type CodingAgentConversationPersistenceFactory = (
	context: CodingAgentConversationPersistenceFactoryContext,
) => CodingAgentConversationPersistence | Promise<CodingAgentConversationPersistence>;
