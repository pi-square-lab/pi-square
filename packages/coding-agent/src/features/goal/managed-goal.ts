import type { RuntimeSnapshot } from "@pi-square/runtime-core/kernel";
import { type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { CODING_AGENT_GOAL_STATUSES } from "./contracts.js";
import { GOAL_START_CONTEXT } from "./goal-feature.js";
import type { CodingAgentGoalRuntime } from "./goal-runtime.js";
import {
	CODING_AGENT_GOAL_CLEAR,
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_GOAL_OBSERVATION,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_GOAL_UPDATE,
} from "./goal-session-extension-contract.js";
import { CodingAgentGoalStateSchema } from "./goal-snapshot.js";
import { createGoalTools } from "./tools.js";

const check = (schema: TSchema) => (value: unknown) => Value.Check(schema, value);
const state = check(CodingAgentGoalStateSchema);
const empty = (value: unknown) => value === undefined;
const snapshot = (value: unknown) => value === null || state(value);
const id = Type.String({ minLength: 1, maxLength: 256 });
const text = Type.String({ minLength: 1, maxLength: 8192 });
const strict = { additionalProperties: false };

// 两端只接收这里列出的异步产品操作；不接受任意扩展名、任意方法或任意状态写入。
export const managedGoalEndpoints = [
	{ token: CODING_AGENT_GOAL_STATE_READ, input: empty, output: snapshot },
	{ token: CODING_AGENT_GOAL_CREATE, input: check(Type.Object({ objective: text }, strict)), output: state },
	{
		token: CODING_AGENT_GOAL_UPDATE,
		input: check(
			Type.Object(
				{
					goalId: id,
					status: Type.Union(CODING_AGENT_GOAL_STATUSES.map((s) => Type.Literal(s))),
					statusDetail: Type.Optional(text),
				},
				strict,
			),
		),
		output: state,
	},
	{
		token: CODING_AGENT_GOAL_CLEAR,
		input: check(Type.Object({ goalId: id }, strict)),
		output: (v: unknown) => v === null,
	},
] as const;
export const managedGoalObservation = {
	token: CODING_AGENT_GOAL_OBSERVATION,
	payload: snapshot,
	emptyPayload: null,
} as const;

export function bindManagedGoal(runtime: CodingAgentGoalRuntime) {
	return {
		// 自主执行由用户动作启动。模型只可读取、暂停、阻断或完成。
		tools: createGoalTools(runtime).filter((tool) => tool.name !== "create_goal"),
		start: () => runtime.internalStart(),
		bindTurn(snapshot: RuntimeSnapshot): Pick<RuntimeSnapshot, "contextProviders" | "continuationPolicy"> {
			return {
				// 宿主的内部输入已经写入本次模型上下文，不再补旧 Continue 的无输入触发器。
				contextProviders: snapshot.contextProviders.filter((provider) => provider.id !== GOAL_START_CONTEXT),
				continuationPolicy: {
					async collect(input) {
						input.signal.throwIfAborted();
						if (!runtime.auditYield()) return [];
						const next = await snapshot.continuationPolicy?.collect(input);
						return runtime.readState()?.status === "active"
							? (next?.filter((m) => "source" in m && m.source === "goal") ?? [])
							: [];
					},
				},
			};
		},
	};
}
