import type { ImageContent } from "@pi-square/ai";
import type { PromptAttachmentRef, PromptResourceRef } from "@pi-square/runtime-core";

export type CodingAgentPromptInputSource = "interactive" | "rpc" | "extension";

/** 单次 Prompt 的稳定公共输入；资源解析和队列实现仍由 Runtime 拥有。 */
export interface CodingAgentPromptOptions {
	/** 持久化后端按会话核对同一输入的重提；普通后端不承诺去重。 */
	messageId?: string;
	expandPromptTemplates?: boolean;
	images?: ImageContent[];
	streamingBehavior?: "steer" | "followUp";
	promptRef?: PromptResourceRef;
	attachments?: PromptAttachmentRef[];
	source?: CodingAgentPromptInputSource;
	metadata?: Record<string, unknown>;
}
