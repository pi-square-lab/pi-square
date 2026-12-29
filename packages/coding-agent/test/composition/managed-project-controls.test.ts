import { createRuntimeSessionExtensionHost, mapRuntimeSessionObservationEvent } from "@pi-square/runtime-core";
import { SessionExtensionComposition } from "@pi-square/runtime-core/session-extensions";
import { expect, it, onTestFinished } from "vitest";
import { registerProjectControlOwner } from "../../src/composition/session-lifecycle/managed-project-controls.js";
import { createCodingAgentBackgroundWorkSessionExtension } from "../../src/execution/background/background-work-session-extension.js";
import { createCodingAgentGoalSessionExtension } from "../../src/features/goal/goal-session-extension.js";
import { createCodingAgentPlanModeSessionExtension } from "../../src/features/plan-mode/plan-mode-session-extension.js";
import { createCodingAgentTodoSessionExtension } from "../../src/features/todo/todo-session-extension.js";
import {
	bindCodingAgentProjectControls,
	CODING_AGENT_CHILD_PROJECT_CONTROLS,
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_PERMISSION_MODE_SET,
	CODING_AGENT_PLAN_MODE_STATE_READ,
	CODING_AGENT_PROJECT_CONTROLS,
	CODING_AGENT_SUBAGENT_INTERRUPT,
	CODING_AGENT_SUBAGENT_RESULT,
	CODING_AGENT_SUBAGENTS_OBSERVATION,
	CODING_AGENT_SUBAGENTS_READ,
	CODING_AGENT_TODO_READ,
	CODING_AGENT_WORK_STOP_ALL,
	projectControlContract,
	readCodingAgentSubagentsObservation,
} from "../../src/public-api/session-extensions.js";

async function project() {
	const extensions = await SessionExtensionComposition.create({
		definitions: [
			createCodingAgentGoalSessionExtension({ scenario: "project" }),
			createCodingAgentPlanModeSessionExtension({ scenario: "project", isTodoToolAvailable: () => true }),
			createCodingAgentTodoSessionExtension({ activation: { mode: "explicit", toolNames: ["todo"] } }),
			createCodingAgentBackgroundWorkSessionExtension(),
		],
	});
	onTestFinished(() => extensions.dispose());
	const host = createRuntimeSessionExtensionHost({
		endpoints: extensions,
		readInitialObservations: () => extensions.readInitialObservations(),
	});
	registerProjectControlOwner(host, extensions.services, () => "parent");
	return host;
}

const child = {
	role: "analyst" as const,
	resultCount: 0,
	id: "pi:child:2",
	status: "running" as const,
	summary: "Check the design",
	startedAt: 10,
	toolCallId: "delegate",
	model: "local/test",
	prompt: "private prompt",
	finalText: "private answer",
};

it("授权项目回放空列表，运行和停止只投影当前子任务状态，不携带正文", async () => {
	const host = await project();
	let visible = false;
	let interrupted = false;
	const controls = bindCodingAgentProjectControls(host, {
		read: () => (!visible ? [] : interrupted ? [{ ...child, status: "interrupted", endedAt: 30 }] : [child]),
		async stop(ids) {
			expect(ids).toEqual([child.id]);
			interrupted = true;
		},
	});
	const { endpoints } = controls;
	const replay = () =>
		endpoints.readInitialObservations().flatMap((event) => {
			const agents = readCodingAgentSubagentsObservation(mapRuntimeSessionObservationEvent("parent", event));
			return agents ? [agents] : [];
		});
	expect(replay()).toEqual([[]]);
	visible = true;
	const list = await endpoints.invoke(CODING_AGENT_SUBAGENTS_READ, undefined);
	expect(list).toMatchObject([
		{
			id: child.id,
			agentType: "analyst",
			parentSessionId: "parent",
			task: child.summary,
			originToolCallId: child.toolCallId,
			modelKey: child.model,
			startedAt: 10,
			status: "running",
		},
	]);
	expect(JSON.stringify(list)).not.toContain("private");
	const observation = mapRuntimeSessionObservationEvent("parent", controls.childObservation());
	expect(readCodingAgentSubagentsObservation(observation)).toEqual(list);
	const slot = CODING_AGENT_CHILD_PROJECT_CONTROLS.observations.find(
		({ token }) => token === CODING_AGENT_SUBAGENTS_OBSERVATION,
	);
	expect(slot?.payload(list)).toBe(true);
	expect(slot?.payload([{ ...list[0], agentType: "planner" }])).toBe(true);
	expect(slot?.payload([{ ...list[0], agentType: "writer" }])).toBe(false);
	expect(slot?.payload([{ ...list[0], finalText: "private answer" }])).toBe(false);
	await expect(endpoints.invoke(CODING_AGENT_SUBAGENT_INTERRUPT, { target: "missing" })).resolves.toBeUndefined();
	expect(interrupted).toBe(false);
	const stopped = await endpoints.invoke(CODING_AGENT_SUBAGENT_INTERRUPT, { target: child.id });
	expect(stopped).toMatchObject({ id: child.id, status: "interrupted", endedAt: 30 });
	expect(replay()).toEqual([[stopped]]);
	visible = false;
	expect(replay()).toEqual([[]]);
});

it("隐藏审阅仍阻止交锁，不能仅凭空列表或缺少终态证明切换会话", async () => {
	const host = await project();
	let settled = false;
	let visible = false;
	const controls = bindCodingAgentProjectControls(
		host,
		{
			read: () => (visible ? [child] : []),
			settled: () => settled,
			async stop() {
				throw new Error("Unexpected stop");
			},
		},
		true,
	);
	const { canHandoff } = projectControlContract(true, true);
	const ready = () => canHandoff(controls.endpoints.readInitialObservations());
	expect(canHandoff([controls.childObservation()])).toBe(false);
	expect(ready()).toBe(false);
	settled = true;
	expect(ready()).toBe(true);
	visible = true;
	expect(ready()).toBe(false);
});

it("只在原支手动读取成功结果，迟到正文和伪造令牌不能穿透状态合同", async () => {
	const host = await project();
	let visible = true;
	let hide = false;
	const { endpoints } = bindCodingAgentProjectControls(host, {
		read: () => (visible ? [{ ...child, status: "completed", resultCount: 1 }] : []),
		async stop() {
			throw new Error("Unexpected stop");
		},
		async result(id) {
			expect(id).toBe(child.id);
			if (hide) visible = false;
			return child.finalText;
		},
	});
	const input = { target: child.id };
	const read = () => endpoints.invoke(CODING_AGENT_SUBAGENT_RESULT, input);
	expect(bindCodingAgentProjectControls(host).endpoints.hasEndpoint(CODING_AGENT_SUBAGENT_RESULT)).toBe(false);
	expect(endpoints.hasEndpoint(CODING_AGENT_SUBAGENT_RESULT)).toBe(true);
	await expect(endpoints.invoke({ ...CODING_AGENT_SUBAGENT_RESULT }, input)).rejects.toThrow();
	await expect(endpoints.invoke(CODING_AGENT_SUBAGENT_RESULT, input, AbortSignal.abort())).rejects.toThrow();
	expect(await read()).toBe(child.finalText);
	expect(JSON.stringify(endpoints.readInitialObservations())).not.toContain(child.finalText);
	hide = true;
	expect(await read()).toBeUndefined();
	expect(await read()).toBeUndefined();
});

it("仅新版本注册原产品子任务令牌，不开放级联中止，旧版本和原端点保持不变", async () => {
	const host = await project();
	const legacy = bindCodingAgentProjectControls(host).endpoints;
	const current = bindCodingAgentProjectControls(host, {
		read: () => [],
		async stop() {
			throw new Error("Unexpected stop");
		},
	}).endpoints;
	expect(CODING_AGENT_PROJECT_CONTROLS.version).toBe("project-controls-v2");
	for (const endpoint of [legacy, current]) {
		expect(endpoint.hasEndpoint(CODING_AGENT_PERMISSION_MODE_SET)).toBe(false);
		await expect(endpoint.invoke(CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" })).rejects.toThrow();
	}
	expect(CODING_AGENT_CHILD_PROJECT_CONTROLS.version).not.toBe(CODING_AGENT_PROJECT_CONTROLS.version);
	expect(legacy.hasEndpoint(CODING_AGENT_SUBAGENTS_READ)).toBe(false);
	await expect(legacy.invoke(CODING_AGENT_SUBAGENTS_READ, undefined)).rejects.toThrow();
	expect(current.hasEndpoint(CODING_AGENT_SUBAGENTS_READ)).toBe(true);
	expect(current.hasEndpoint(CODING_AGENT_SUBAGENT_INTERRUPT)).toBe(true);
	expect(current.hasEndpoint(CODING_AGENT_WORK_STOP_ALL)).toBe(false);
	await expect(current.invoke(CODING_AGENT_WORK_STOP_ALL, undefined)).rejects.toThrow();
	await expect(current.invoke(CODING_AGENT_TODO_READ, undefined)).resolves.toEqual([]);
	await expect(current.invoke(CODING_AGENT_GOAL_STATE_READ, undefined)).resolves.toBeNull();
});

it("计划开关不启动目标，活跃目标也不可被静默切换为只读", async () => {
	const { endpoints } = bindCodingAgentProjectControls(await project(), undefined, true);
	const set = (permissionMode: "default" | "plan") =>
		endpoints.invoke(CODING_AGENT_PERMISSION_MODE_SET, { permissionMode });
	await set("plan");
	await expect(endpoints.invoke(CODING_AGENT_GOAL_CREATE, { objective: "build" })).rejects.toThrow("plan mode");
	expect(await endpoints.invoke(CODING_AGENT_PLAN_MODE_STATE_READ, undefined)).toEqual({ permissionMode: "plan" });
	await set("default");
	await endpoints.invoke(CODING_AGENT_GOAL_CREATE, { objective: "build" });
	await expect(set("plan")).rejects.toThrow("active goal");
});

it("拒绝伪造令牌、无效参数和已取消的停止请求；真实停止失败不报告成功", async () => {
	let attempts = 0;
	const { endpoints } = bindCodingAgentProjectControls(await project(), {
		read: () => [child],
		async stop() {
			attempts++;
			throw new Error("Stop failed");
		},
	});
	const input = { target: child.id };
	await expect(endpoints.invoke({ ...CODING_AGENT_SUBAGENT_INTERRUPT }, input)).rejects.toThrow();
	const extra = { ...input, other: true };
	await expect(endpoints.invoke(CODING_AGENT_SUBAGENT_INTERRUPT, extra)).rejects.toThrow();
	await expect(endpoints.invoke(CODING_AGENT_SUBAGENT_INTERRUPT, input, AbortSignal.abort())).rejects.toThrow();
	expect(attempts).toBe(0);
	await expect(endpoints.invoke(CODING_AGENT_SUBAGENT_INTERRUPT, input)).rejects.toThrow("Stop failed");
	expect(attempts).toBe(1);
});
