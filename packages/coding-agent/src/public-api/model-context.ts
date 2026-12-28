/** Stable Coding Agent context helpers; host-specific file access is injected by callers. */

export { CodingAgentPromptRequestAdapter } from "../adapters/runtime-core/prompt-request-adapter.js";
export { estimateContextTokens, generateSummary, getCompactThreshold } from "../compaction/index.js";
export {
	createManagedToolDisclosure,
	createTurnToolDisclosure,
	selectSkillTools,
} from "../features/tool-disclosure/turn-disclosure.js";
export type {
	ModelInputImage,
	ModelInputImageFailure,
	ModelInputImageProcessor,
	ModelInputImageResult,
} from "../model-context/image-normalization.js";
export { compileSystemPromptDraft } from "../model-context/prompt-document.js";
export { buildSystemPromptDraft } from "../model-context/system-prompt-policy.js";
export {
	detectWorkspaceFacts,
	probeWorkspaceSignals,
	renderWorkspaceFacts,
	type WorkspaceFactsFileSource,
	type WorkspaceSignals,
} from "../model-context/workspace-facts.js";
