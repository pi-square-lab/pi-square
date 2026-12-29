import type { RuntimeSessionExtensionHost, RuntimeSessionObservationEvent } from "@pi-square/runtime-core";
import {
	type SessionExtensionEndpointToken,
	type SessionExtensionServiceResolver,
	sessionExtensionObservation,
} from "@pi-square/runtime-core/session-extensions";
import { type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { CODING_AGENT_SUBAGENTS_READ } from "../../execution/background/background-work-session-extension-contract.js";
import { CODING_AGENT_GOAL_RUNTIME } from "../../features/goal/goal-session-extension.js";
import {
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_GOAL_UPDATE,
} from "../../features/goal/goal-session-extension-contract.js";
import { bindManagedGoal, managedGoalEndpoints, managedGoalObservation } from "../../features/goal/managed-goal.js";
import {
	CODING_AGENT_PERMISSION_MODE_SET,
	CODING_AGENT_PLAN_MODE_OBSERVATION,
	CODING_AGENT_PLAN_MODE_RUNTIME,
	CODING_AGENT_PLAN_MODE_STATE_READ,
} from "../../features/plan-mode/index.js";
import { CodingAgentPlanModeStateSchema } from "../../features/plan-mode/plan-mode-snapshot.js";
import { CODING_AGENT_TODO_RUNTIME } from "../../features/todo/todo-session-extension.js";
import {
	CODING_AGENT_TODO_CLEAR,
	CODING_AGENT_TODO_OBSERVATION,
	CODING_AGENT_TODO_READ,
	CodingAgentTodoItemSchema,
} from "../../features/todo/todo-session-extension-contract.js";

import {
	bindManagedChildren,
	type ManagedProjectChildren,
	managedChildEndpoints,
	managedChildObservation,
	reviewSettlement,
} from "../subagent/managed-children.js";

import { CODING_AGENT_SUBAGENT_RESULT } from "../subagent/subagent-session-extension-contract.js";

const check = (schema: TSchema) => (value: unknown) => Value.Check(schema, value);
const items = check(Type.Array(CodingAgentTodoItemSchema));
const planState = check(CodingAgentPlanModeStateSchema);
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
export const CODING_AGENT_CHILD_PROJECT_CONTROLS = {
	...CODING_AGENT_PROJECT_CONTROLS,
	version: "project-controls-v7-children",
	endpoints: [...CODING_AGENT_PROJECT_CONTROLS.endpoints, ...managedChildEndpoints],
	observations: [...CODING_AGENT_PROJECT_CONTROLS.observations, managedChildObservation, reviewSettlement],
} as const;

export function projectControlContract(children: boolean, planMode: boolean) {
	const original = {
		...(children ? CODING_AGENT_CHILD_PROJECT_CONTROLS : CODING_AGENT_PROJECT_CONTROLS),
		canHandoff(events: readonly RuntimeSessionObservationEvent[]) {
			let settled = !children;
			for (const event of events) {
				if (event.type !== "session.extension") return false;
				const { extensionId, payload } = event;
				if (extensionId === managedGoalObservation.token.extensionId) {
					if (payload && (typeof payload !== "object" || !("status" in payload) || payload.status === "active"))
						return false;
				} else if (extensionId === CODING_AGENT_PLAN_MODE_OBSERVATION.extensionId) {
					if (!Value.Check(CodingAgentPlanModeStateSchema, payload) || payload.plan?.status === "pending-review")
						return false;
				} else if (children && extensionId === managedChildObservation.token.extensionId) {
					if (event.event === reviewSettlement.token.event) {
						if (payload !== true) return false;
						settled = true;
					} else if (
						event.event !== managedChildObservation.token.event ||
						!Array.isArray(payload) ||
						!payload.every((row) => ["completed", "failed", "interrupted"].includes(row.status))
					)
						return false;
				} else if (extensionId !== CODING_AGENT_TODO_OBSERVATION.extensionId) return false;
			}
			return settled;
		},
	};
	if (!planMode) return original;
	return {
		...original,
		version: children ? "project-controls-v7-plan-children" : "project-controls-v4",
		endpoints: [
			...original.endpoints,
			{ token: CODING_AGENT_PLAN_MODE_STATE_READ, input: empty, output: planState },
			{
				token: CODING_AGENT_PERMISSION_MODE_SET,
				input: check(
					Type.Object(
						{ permissionMode: CodingAgentPlanModeStateSchema.properties.permissionMode },
						{ additionalProperties: false },
					),
				),
				output: planState,
			},
		],
		observations: [...original.observations, { token: CODING_AGENT_PLAN_MODE_OBSERVATION, payload: planState }],
	} as const;
}

const owners = new WeakMap<
	RuntimeSessionExtensionHost,
	{ services: SessionExtensionServiceResolver; readSessionId: () => string }
>();
export function registerProjectControlOwner(
	host: RuntimeSessionExtensionHost,
	services: SessionExtensionServiceResolver,
	readSessionId: () => string,
) {
	owners.set(host, { services, readSessionId });
}

export function bindCodingAgentProjectControls(
	host: RuntimeSessionExtensionHost,
	children?: ManagedProjectChildren,
	planMode = false,
) {
	const owner = owners.get(host);
	if (!owner) throw new Error("Missing project control owner");
	const { services, readSessionId } = owner;
	const child = children && bindManagedChildren(children, readSessionId);
	const controls = projectControlContract(!!child, planMode);
	const runtime = services.require(CODING_AGENT_GOAL_RUNTIME);
	const plan = services.require(CODING_AGENT_PLAN_MODE_RUNTIME);
	const todo = services.require(CODING_AGENT_TODO_RUNTIME);
	if (!todo.toolEnabled) throw new Error("Missing project todo tool");
	// 审阅正文由受管绑定独占，旧宿主只提供原子任务状态，不注册正文查询。
	const endpoints: RuntimeSessionExtensionHost = {
		hasEndpoint: (token) =>
			token === CODING_AGENT_SUBAGENT_RESULT
				? !!children?.result && host.hasEndpoint(CODING_AGENT_SUBAGENTS_READ)
				: controls.endpoints.some((entry) => entry.token === token) && host.hasEndpoint(token),
		readInitialObservations() {
			const events = [...host.readInitialObservations()];
			if (!todo.runtime.readItems().length)
				events.push({ source: "tool", ...sessionExtensionObservation(CODING_AGENT_TODO_OBSERVATION, []) });
			if (
				planMode &&
				!events.some(
					(event) =>
						event.type === "session.extension" &&
						event.extensionId === CODING_AGENT_PLAN_MODE_OBSERVATION.extensionId &&
						event.event === CODING_AGENT_PLAN_MODE_OBSERVATION.event,
				)
			)
				events.push({
					source: "extension",
					...sessionExtensionObservation(CODING_AGENT_PLAN_MODE_OBSERVATION, {
						permissionMode: plan.readPermissionMode(),
					}),
				});
			if (child) events.push(child.observation(), child.settlement());
			return events;
		},
		invokeSync() {
			throw new Error("Synchronous project control is unavailable");
		},
		async invoke<Input, Output>(
			token: SessionExtensionEndpointToken<Input, Output>,
			input: Input,
			signal?: AbortSignal,
		) {
			const childRule = child && managedChildEndpoints.find((entry) => entry.token === token);
			if (child && childRule) {
				if (!endpoints.hasEndpoint(token) || !childRule.input(input))
					throw new Error("Invalid child control request");
				const result = await child.invoke(childRule.token, input, signal);
				if (!childRule.output(result)) throw new Error("Invalid child control result");
				return result as Output;
			}
			const rule = controls.endpoints.find((entry) => entry.token === token);
			if (!rule || !rule.input(input)) throw new Error("Invalid project control request");
			if (rule.token === CODING_AGENT_PERMISSION_MODE_SET) {
				if (host.invokeSync(CODING_AGENT_PLAN_MODE_STATE_READ, undefined).plan?.status === "pending-review")
					throw new Error("Plan review is still pending");
				if (
					runtime.readState()?.status === "active" &&
					typeof input === "object" &&
					input &&
					"permissionMode" in input &&
					input.permissionMode === "plan"
				)
					throw new Error("Pause the active goal before entering plan mode");
				const value = await host.invoke(token, input, signal);
				await plan.flushCurrent();
				return value;
			}
			if (rule.token === CODING_AGENT_PLAN_MODE_STATE_READ) return host.invoke(token, input, signal);
			if (
				plan.readPermissionMode() === "plan" &&
				(rule.token === CODING_AGENT_GOAL_CREATE ||
					(rule.token === CODING_AGENT_GOAL_UPDATE &&
						input &&
						typeof input === "object" &&
						"status" in input &&
						input.status === "active"))
			)
				throw new Error("Cannot start a goal in plan mode");
			const value = await host.invoke(token, input, signal);
			if (rule.token === CODING_AGENT_TODO_CLEAR) await todo.runtime.flush({ includeActive: true });
			else if (rule.token !== CODING_AGENT_GOAL_STATE_READ && rule.token !== CODING_AGENT_TODO_READ)
				await runtime.flushCurrent();
			return value;
		},
	};
	const goal = bindManagedGoal(runtime);
	return {
		...goal,
		bindPlan: () => (planMode ? plan.bindForTurn() : undefined),
		reviewTool: planMode ? plan.reviewTool : undefined,
		endpoints,
		tools: [...goal.tools, todo.toolRegistration.tool],
		childObservation() {
			if (!child) throw new Error("Project child observation is unavailable");
			return child.observation();
		},
	};
}
