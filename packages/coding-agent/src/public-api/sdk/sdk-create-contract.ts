import type {
	RuntimeObservationHubIssue,
	RuntimeObservationPort,
	RuntimeObservationRouteOptions,
} from "@pi-square/runtime-core";
import type {
	CodingAgentQuestionAnswer,
	CodingAgentQuestionItem,
	CodingAgentQuestionOption,
	CodingAgentQuestionRequest,
	CodingAgentQuestionResult,
} from "./sdk-question-contract.js";
import type { CodingAgentSkillContribution, CodingAgentSkillPolicy } from "./sdk-resource-source-contract.js";

import type { CodingAgentSession } from "./sdk-session-contract.js";

export type CodingAgentSessionStorageTarget =
	| {
			readonly kind: "file-create";
			readonly conversationDir: string;
			readonly sessionId?: string;
	  }
	| {
			readonly kind: "file-resume";
			readonly conversationDir: string;
			readonly sessionPath: string;
	  };

export type {
	CodingAgentQuestionAnswer,
	CodingAgentQuestionItem,
	CodingAgentQuestionOption,
	CodingAgentQuestionRequest,
	CodingAgentQuestionResult,
};

export interface CodingAgentContextFileContribution {
	readonly path: string;
	readonly content: string;
}

export interface CodingAgentPromptTemplateContribution {
	readonly name: string;
	readonly description: string;
	readonly content: string;
	readonly filePath?: string;
}

/**
 * 公共 SDK 的资源值输入。路径资源会在 `session.reload()` 时重新发现；内联资源随 Session 保持。
 *
 * 这里只表达产品需要的资源，不暴露具体 Loader、覆盖回调或资源缓存实现。
 */
export interface CodingAgentResourceContributions {
	readonly systemPrompt?: string;
	readonly extensionPaths?: readonly string[];
	readonly skillPaths?: readonly string[];
	readonly skills?: readonly CodingAgentSkillContribution[];
	readonly skillPolicy?: CodingAgentSkillPolicy;
	readonly promptTemplatePaths?: readonly string[];
	readonly promptTemplates?: readonly CodingAgentPromptTemplateContribution[];
	readonly contextFiles?: readonly CodingAgentContextFileContribution[];
}

/** 宿主提供的实时提问能力，不暴露具体 UI 实现。 */
export interface CodingAgentQuestionCapability {
	isEnabled(): boolean;
	ask(request: CodingAgentQuestionRequest, signal?: AbortSignal): Promise<CodingAgentQuestionResult>;
}

export interface CodingAgentSessionObservationRoute {
	readonly port: RuntimeObservationPort;
	readonly route: RuntimeObservationRouteOptions;
}

/**
 * SDK Session 自有观测 Hub 的接线。父级和 Route Adapter 均由调用方持有，Session close 只 flush 自有 Hub。
 */
export interface CodingAgentSessionObservationOptions {
	readonly parent?: RuntimeObservationPort;
	readonly routes?: readonly CodingAgentSessionObservationRoute[];
	readonly maxPendingRecords?: number;
	readonly onIssue?: (issue: RuntimeObservationHubIssue) => void;
}

export interface CodingAgentSessionDiagnostic {
	readonly code: "extension_load_failed";
	readonly severity: "error";
	readonly source: string;
	readonly message: string;
}

export interface CreateCodingAgentSessionResult {
	readonly session: CodingAgentSession;
	readonly diagnostics: readonly CodingAgentSessionDiagnostic[];
	readonly modelFallbackMessage?: string;
}

export const CODING_AGENT_SESSION_CREATE_ERROR_CODES = {
	INVALID_ACTIVE_TOOL: "coding_agent_sdk_invalid_active_tool",
	NO_MODEL: "coding_agent_sdk_no_model",
} as const;

export type CodingAgentSessionCreateErrorCode =
	(typeof CODING_AGENT_SESSION_CREATE_ERROR_CODES)[keyof typeof CODING_AGENT_SESSION_CREATE_ERROR_CODES];

export class CodingAgentSessionCreateError extends Error {
	constructor(
		readonly code: CodingAgentSessionCreateErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "CodingAgentSessionCreateError";
	}
}
