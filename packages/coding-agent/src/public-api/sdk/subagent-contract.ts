import type { SubagentSnapshot } from "@pi-square/runtime-subagents";

export interface CodingAgentSubagentTodoProgress {
	readonly done: number;
	readonly total: number;
}

/** Coding Agent 对通用调度快照叠加的稳定产品视图。 */
export interface CodingAgentSubagentSnapshot extends SubagentSnapshot {
	readonly todoProgress?: CodingAgentSubagentTodoProgress;
	readonly alias?: string;
	readonly typeLabel?: string;
	readonly modelKey?: string;
	readonly thinkingLevel?: string;
	readonly resultCount?: number;
	/** 可在原会话手动查询，快照不携带正文。 */
	readonly manualResult?: true;
	readonly executionStartedAt?: number;
}
