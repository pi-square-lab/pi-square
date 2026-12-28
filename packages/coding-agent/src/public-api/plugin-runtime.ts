/** Stable Coding Agent Plugin runtime contracts for platform composition roots. */
export type {
	AgentPluginContinuationContribution,
	AgentPluginContinuationInvocation,
	AgentPluginContinuationInvoker,
	AgentPluginContinuationResult,
	AgentPluginHandlerResult,
	AgentPluginMcpServerConfig,
	AgentPluginRuntimeConfig,
	AgentPluginRuntimeEffect,
	AgentPluginStateContribution,
	AgentPluginSystemPromptInvocation,
	AgentPluginSystemPromptInvoker,
	AgentPluginSystemPromptMessage,
	AgentPluginSystemPromptProviderContribution,
	AgentPluginToolContribution,
	AgentPluginToolInvocation,
	AgentPluginToolInvoker,
	AgentPluginTurnHandlerLease,
	AgentPluginTurnHandlerLeaseProvider,
	JsonSchema,
	McpServerContribution,
	SkillPathContribution,
	SkillPresentationRule,
	SkillPresentationSurface,
	SkillProviderPresentation,
	SkillVisibility,
	ToolPolicyContribution,
} from "../model-context/plugin-runtime-contract.js";
export type {
	SystemPromptBlock,
	SystemPromptBlockPatch,
	SystemPromptBlockType,
	SystemPromptContribution,
	SystemPromptDraft,
	SystemPromptOperation,
} from "../model-context/prompt-document.js";
export { applySystemPromptOperations } from "../model-context/prompt-document.js";
export { toPluginConversation } from "../plugins/runtime/run-orchestrator.js";
export {
	projectPluginToolParameters,
	projectPluginToolResult,
	stripMdIntroParameter,
} from "../plugins/runtime/tool-runtime.js";
