import { type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RuntimeSessionExtensionHost } from "@tengen/runtime-core";
import type { RuntimeSnapshot } from "@tengen/runtime-core/kernel";
import type { SessionExtensionServiceResolver } from "@tengen/runtime-core/session-extensions";
import { CODING_AGENT_GOAL_STATUSES } from "./contracts.js";
import { GOAL_START_CONTEXT } from "./goal-feature.js";
import { CODING_AGENT_GOAL_RUNTIME } from "./goal-session-extension.js";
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
const snapshot = (value: unknown) => value === null || state(value);
const id = Type.String({ minLength: 1, maxLength: 256 });
const text = Type.String({ minLength: 1, maxLength: 8192 });
const strict = { additionalProperties: false };

// 两端只接收这里列出的异步产品操作；不接受任意扩展名、任意方法或任意状态写入。
export const CODING_AGENT_GOAL_BRIDGE = {
	version: "goal-v1",
	startInternalInput: true,
	endpoints: [
		{ token: CODING_AGENT_GOAL_STATE_READ, input: (v: unknown) => v === undefined, output: snapshot },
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
	],
	observations: [{ token: CODING_AGENT_GOAL_OBSERVATION, payload: snapshot, emptyPayload: null }],
} as const;

const owners = new WeakMap<RuntimeSessionExtensionHost, SessionExtensionServiceResolver>();
export function registerGoalOwner(host: RuntimeSessionExtensionHost, services: SessionExtensionServiceResolver) {
	owners.set(host, services);
}

export function bindCodingAgentGoal(host: RuntimeSessionExtensionHost) {
	const runtime = owners.get(host)?.require(CODING_AGENT_GOAL_RUNTIME);
	if (!runtime) throw new Error("Missing product goal owner");
	const endpoints: RuntimeSessionExtensionHost = {
		hasEndpoint: (token) =>
			CODING_AGENT_GOAL_BRIDGE.endpoints.some((entry) => entry.token === token) && host.hasEndpoint(token),
		readInitialObservations: () => host.readInitialObservations(),
		invokeSync() {
			throw new Error("Synchronous project goal control is unavailable");
		},
		async invoke(token, input, signal) {
			const rule = CODING_AGENT_GOAL_BRIDGE.endpoints.find((entry) => entry.token === token);
			if (!rule || !rule.input(input)) throw new Error("Invalid project goal request");
			const value = await host.invoke(token, input, signal);
			if (rule.token !== CODING_AGENT_GOAL_STATE_READ) await runtime.flushCurrent();
			return value;
		},
	};
	return {
		endpoints,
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
