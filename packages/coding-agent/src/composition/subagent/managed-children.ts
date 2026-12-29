import {
	defineSessionExtensionObservation,
	sessionExtensionObservation,
} from "@pi-square/runtime-core/session-extensions";
import { emptyUsage, taskPath } from "@pi-square/runtime-subagents";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
	CODING_AGENT_SUBAGENT_INTERRUPT,
	CODING_AGENT_SUBAGENTS_READ,
} from "../../execution/background/background-work-session-extension-contract.js";
import type { CodingAgentSubagentSnapshot } from "../../runtime-contracts/index.js";
import {
	CODING_AGENT_SUBAGENT_RESULT,
	CODING_AGENT_SUBAGENTS_OBSERVATION,
	CodingAgentSubagentSnapshotSchema,
} from "./subagent-session-extension-contract.js";

/** 子任务状态和中止权都由当前会话的执行者持有，不在产品层创建第二份任务表。 */
export interface ManagedProjectChildren {
	/** 也包含被编辑历史隐藏的审阅；没有报告时不允许交锁。 */
	settled?(): boolean;
	read(): readonly {
		id: string;
		role: "reviewer" | "analyst" | "planner";
		summary: string;
		model: string;
		status: "running" | "completed" | "failed" | "interrupted";
		startedAt: number;
		resultCount: number;
		endedAt?: number;
		toolCallId: string;
		usage?: CodingAgentSubagentSnapshot["usage"];
	}[];
	stop(ids: readonly string[]): Promise<void>;
	result?(id: string): Promise<string | undefined>;
}

// 只接收状态字段；原 SDK 允许的结果正文、会话文件和错误详情不进入这条连接。
const snapshot = Type.Pick(
	CodingAgentSubagentSnapshotSchema,
	[
		"id",
		"taskName",
		"path",
		"agentType",
		"status",
		"task",
		"title",
		"parentSessionId",
		"originToolCallId",
		"startedAt",
		"endedAt",
		"usage",
		"generation",
		"modelKey",
		"thinkingLevel",
		"resultCount",
		"manualResult",
	],
	{ additionalProperties: false },
);
const isSnapshot = (value: unknown) =>
	Value.Check(snapshot, value) && ["reviewer", "analyst", "planner"].includes(value.agentType);
const isList = (value: unknown) => Array.isArray(value) && value.every(isSnapshot);
const targetInput = Type.Object(
	{ target: Type.String({ minLength: 1, maxLength: 256, pattern: "\\S" }) },
	{ additionalProperties: false },
);
export const managedChildEndpoints = [
	{ token: CODING_AGENT_SUBAGENTS_READ, input: (value: unknown) => value === undefined, output: isList },
	{
		token: CODING_AGENT_SUBAGENT_INTERRUPT,
		input: (value: unknown) => Value.Check(targetInput, value),
		output: (value: unknown) => value === undefined || isSnapshot(value),
	},
	{
		token: CODING_AGENT_SUBAGENT_RESULT,
		input: (value: unknown) => Value.Check(targetInput, value),
		output: (value: unknown) => value === undefined || (typeof value === "string" && !!value.trim()),
	},
] as const;
export const managedChildObservation = { token: CODING_AGENT_SUBAGENTS_OBSERVATION, payload: isList } as const;
export const reviewSettlement = {
	token: defineSessionExtensionObservation<boolean>(CODING_AGENT_SUBAGENTS_OBSERVATION.extensionId, "settled"),
	payload: (value: unknown) => typeof value === "boolean",
} as const;

export function bindManagedChildren(children: ManagedProjectChildren, readSessionId: () => string) {
	function read(): CodingAgentSubagentSnapshot[] {
		const parentSessionId = readSessionId();
		return children
			.read()
			.map(({ id, role, summary, status, model, startedAt, endedAt, toolCallId, usage, resultCount }) => {
				const taskName = id.replaceAll(":", "_");
				return {
					id,
					taskName,
					path: taskPath(taskName),
					agentType: role,
					status,
					title: summary,
					task: summary,
					parentSessionId,
					originToolCallId: toolCallId,
					modelKey: model,
					thinkingLevel: "off",
					startedAt,
					...(endedAt !== undefined && { endedAt }),
					usage: usage ? { ...usage } : emptyUsage(),
					generation: resultCount + Number(status === "failed" || status === "interrupted"),
					resultCount,
					...(resultCount > 0 && children.result && { manualResult: true as const }),
				};
			});
	}
	return {
		settlement: () => ({
			source: "tool" as const,
			...sessionExtensionObservation(reviewSettlement.token, children.settled?.() === true),
		}),
		observation: () => ({
			source: "tool" as const,
			...sessionExtensionObservation(CODING_AGENT_SUBAGENTS_OBSERVATION, read()),
		}),
		async invoke(token: (typeof managedChildEndpoints)[number]["token"], input: unknown, signal?: AbortSignal) {
			signal?.throwIfAborted();
			if (token === CODING_AGENT_SUBAGENTS_READ) return read();
			if (!Value.Check(targetInput, input)) throw new Error("Invalid child control request");
			const { target } = input;
			const current = read().find((row) => row.id === target);
			if (token === CODING_AGENT_SUBAGENT_RESULT) {
				if (!current?.manualResult || !children.result) return;
				const result = await children.result(target);
				signal?.throwIfAborted();
				return read().some(
					(row) =>
						row.id === target &&
						row.manualResult &&
						row.resultCount === current.resultCount &&
						row.originToolCallId === current.originToolCallId,
				)
					? result
					: undefined;
			}
			if (current?.status !== "running") return current;
			await children.stop([target]);
			signal?.throwIfAborted();
			return read().find((row) => row.id === target);
		},
	};
}
