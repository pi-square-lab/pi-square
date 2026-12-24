import { type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RuntimeSessionExtensionHost } from "@tengen/runtime-core";
import {
	type SessionExtensionServiceResolver,
	sessionExtensionObservation,
} from "@tengen/runtime-core/session-extensions";
import { CODING_AGENT_GOAL_RUNTIME } from "../../features/goal/goal-session-extension.js";
import { CODING_AGENT_GOAL_STATE_READ } from "../../features/goal/goal-session-extension-contract.js";
import { bindManagedGoal, managedGoalEndpoints, managedGoalObservation } from "../../features/goal/managed-goal.js";
import { CODING_AGENT_TODO_RUNTIME } from "../../features/todo/todo-session-extension.js";
import {
	CODING_AGENT_TODO_CLEAR,
	CODING_AGENT_TODO_OBSERVATION,
	CODING_AGENT_TODO_READ,
	CodingAgentTodoItemSchema,
} from "../../features/todo/todo-session-extension-contract.js";

const check = (schema: TSchema) => (value: unknown) => Value.Check(schema, value);
const items = check(Type.Array(CodingAgentTodoItemSchema));
const empty = (value: unknown) => value === undefined;

// 两端只接收这里列出的异步产品操作；不接受任意扩展名、任意方法或任意状态写入。
export const CODING_AGENT_PROJECT_CONTROLS = {
	version: "project-controls-v2",
	startInternalInput: true,
	endpoints: [
		{ token: CODING_AGENT_TODO_READ, input: empty, output: items },
		{ token: CODING_AGENT_TODO_CLEAR, input: empty, output: (value: unknown) => typeof value === "boolean" },
		...managedGoalEndpoints,
	],
	observations: [managedGoalObservation, { token: CODING_AGENT_TODO_OBSERVATION, payload: items }],
} as const;

const owners = new WeakMap<RuntimeSessionExtensionHost, SessionExtensionServiceResolver>();
export function registerProjectControlOwner(
	host: RuntimeSessionExtensionHost,
	services: SessionExtensionServiceResolver,
) {
	owners.set(host, services);
}

export function bindCodingAgentProjectControls(host: RuntimeSessionExtensionHost) {
	const services = owners.get(host);
	if (!services) throw new Error("Missing project control owner");
	const runtime = services.require(CODING_AGENT_GOAL_RUNTIME);
	const todo = services.require(CODING_AGENT_TODO_RUNTIME);
	if (!todo.toolEnabled) throw new Error("Missing project todo tool");
	const endpoints: RuntimeSessionExtensionHost = {
		hasEndpoint: (token) =>
			CODING_AGENT_PROJECT_CONTROLS.endpoints.some((entry) => entry.token === token) && host.hasEndpoint(token),
		readInitialObservations() {
			const events = host.readInitialObservations();
			if (todo.runtime.readItems().length) return events;
			return [
				...events,
				{ source: "tool" as const, ...sessionExtensionObservation(CODING_AGENT_TODO_OBSERVATION, []) },
			];
		},
		invokeSync() {
			throw new Error("Synchronous project control is unavailable");
		},
		async invoke(token, input, signal) {
			const rule = CODING_AGENT_PROJECT_CONTROLS.endpoints.find((entry) => entry.token === token);
			if (!rule || !rule.input(input)) throw new Error("Invalid project control request");
			const value = await host.invoke(token, input, signal);
			if (rule.token === CODING_AGENT_TODO_CLEAR) await todo.runtime.flush({ includeActive: true });
			else if (rule.token !== CODING_AGENT_GOAL_STATE_READ && rule.token !== CODING_AGENT_TODO_READ)
				await runtime.flushCurrent();
			return value;
		},
	};
	const goal = bindManagedGoal(runtime);
	return { ...goal, endpoints, tools: [...goal.tools, todo.toolRegistration.tool] };
}
