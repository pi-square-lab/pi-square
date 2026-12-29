import type { SessionConfig } from "@pi-square/runtime-core";
import type { CodingAgentRuntimeToolRegistration, CodingAgentToolActivation } from "../../runtime-contracts/index.js";

export interface CodingAgentSubagentProfile {
	/** Tool inheritance defaults to the parent's activation when omitted. */
	readonly toolPolicy?: CodingAgentSubagentToolPolicy;
	/** MCP inheritance defaults to the parent view when omitted. */
	readonly mcpPolicy?: CodingAgentSubagentMcpPolicy;
	/** Skills inherit from the parent by default and may be hidden or allow-listed. */
	readonly skillPolicy?: CodingAgentSubagentSkillPolicy;
	/** Parent context defaults to a full point-in-time snapshot. */
	readonly contextPolicy?: CodingAgentSubagentContextPolicy;
	/** Todo is disabled by default unless the definition explicitly enables it. */
	readonly todoPolicy?: CodingAgentSubagentTodoPolicy;
	/** Workspace defaults to the parent's cwd; hosts may provide isolated leases for selected definitions. */
	readonly workspacePolicy?: CodingAgentSubagentWorkspacePolicy;
	readonly systemPromptAddon: string;
	/** 仅属于本次分配的上下文，不写入共享职责或提示词缓存前缀。 */
	readonly systemPromptVolatileAddon?: string;
	readonly selectedModel?: NonNullable<SessionConfig["model"]>;
	readonly selectedThinkingLevel?: NonNullable<SessionConfig["thinkingLevel"]>;
	readonly createRuntimeTools?: (cwd: string) => readonly CodingAgentRuntimeToolRegistration[];
	/** @deprecated Use toolPolicy. Kept while custom registries migrate. */
	readonly activation?: CodingAgentToolActivation;
	/** @deprecated Use mcpPolicy. Kept while custom registries migrate. */
	readonly inheritParentMcp?: boolean;
	/** @deprecated Use contextPolicy. Kept while custom registries migrate. */
	readonly forkParentContext?: boolean;
	/** @deprecated Use todoPolicy. Kept while custom registries migrate. */
	readonly includeTodo?: boolean;
	/** @deprecated Use mcpPolicy.denyNamePrefixes. */
	readonly denyToolNamePrefixes?: readonly string[];
}

export type CodingAgentSubagentToolPolicy =
	| { readonly mode: "inherit" }
	| { readonly mode: "activation"; readonly activation: CodingAgentToolActivation };

export type CodingAgentSubagentMcpPolicy =
	| {
			readonly mode: "inherit";
			readonly allowServers?: readonly string[];
			readonly denyNamePrefixes?: readonly string[];
	  }
	| { readonly mode: "none" };

export type CodingAgentSubagentSkillPolicy =
	| { readonly mode: "inherit" }
	| { readonly mode: "none" }
	| { readonly mode: "allow"; readonly names: readonly string[] };

export type CodingAgentSubagentContextPolicy = { readonly mode: "full" } | { readonly mode: "fresh" };

export type CodingAgentSubagentTodoPolicy = { readonly mode: "enabled" } | { readonly mode: "disabled" };

export type CodingAgentSubagentWorkspacePolicy =
	| { readonly mode: "shared" }
	| { readonly mode: "isolated"; readonly fallback: "error" | "shared" };
