import {
	CODING_AGENT_BACKGROUND_TASKS_READ,
	CODING_AGENT_PLAN_MODE_STATE_READ,
	CODING_AGENT_SESSION_PROFILE_STATE_READ,
	CODING_AGENT_SUBAGENTS_READ,
} from "@pi-square/coding-agent/session-extensions";
import type { RuntimeHost, SessionEvent } from "@pi-square/runtime-core";
import { expect, it } from "vitest";
import { HistoryPreview } from "./history-preview.js";
import { createSessionSubscriptions, readDesktopPlanState, readDesktopSessionState } from "./session-hydration.js";

function fixture(endpoint?: string, failure?: Error) {
	const pending = new Set<string>();
	let listened = false;
	const events: SessionEvent[] = [];
	const subscribe = () => {
		listened = true;
		return () => {
			listened = false;
		};
	};
	const runtime = {
		subscribe,
		attach: () => ({ unsubscribe: subscribe(), history: [] }),
		getState: () => ({ activeToolNames: ["read"] }),
		hasSessionExtension: (_: string, token: { id: string }) => token.id === endpoint,
		invokeSessionExtensionSync() {
			throw failure ?? Error("Session extension host is unavailable");
		},
		async invokeSessionExtension(_: string, token: { id: string }) {
			if (token.id !== endpoint) throw Error("Session extension host is unavailable");
			if (failure) throw failure;
			if (token.id === CODING_AGENT_PLAN_MODE_STATE_READ.id) return { permissionMode: "plan" };
			return [{ id: "test" }];
		},
	} as unknown as RuntimeHost;
	const subscriptions = createSessionSubscriptions({
		runtime,
		preview: new HistoryPreview(),
		viewer: { windowVersion: () => undefined },
		forwardSessionEvents: (_, id) => {
			pending.add(id);
			return {
				listener: (event) => events.push(event),
				dispose() {
					pending.delete(id);
				},
			};
		},
		send: (_, event) => events.push(event),
	});
	return {
		events,
		subscriptions,
		runtime,
		active: () => ({ listened, pending: pending.size, subscriptions: subscriptions.size }),
	};
}

it.each(["subscribe", "attach"] as const)("%s 端点存在但回放失败时传播原错误并移除监听和转发器", async (mode) => {
	const failure = Error("registry failed");
	const { subscriptions, active } = fixture(CODING_AGENT_BACKGROUND_TASKS_READ.id, failure);
	await expect(subscriptions[mode]("session")).rejects.toBe(failure);
	expect(active()).toEqual({ listened: false, pending: 0, subscriptions: 0 });
});

it.each(["subscribe", "attach"] as const)("%s 订阅未交付时页面失效，不能交付旧监听或回放", async (mode) => {
	const { subscriptions, events, active } = fixture();
	const result = subscriptions[mode]("session");
	subscriptions.clear();
	await expect(result).rejects.toThrow("Session subscription retired");
	expect(active()).toEqual({ listened: false, pending: 0, subscriptions: 0 });
	expect(events).toEqual([]);
});

it.each([CODING_AGENT_BACKGROUND_TASKS_READ.id, CODING_AGENT_SUBAGENTS_READ.id])(
	"只回放可用的 %s 与核心工具集",
	async (endpoint) => {
		const { subscriptions, events } = fixture(endpoint);
		const { subscriptionId } = await subscriptions.attach("session");
		expect(events.map((e) => e.source)).toEqual(
			endpoint === CODING_AGENT_BACKGROUND_TASKS_READ.id
				? ["extension", "runtime-core"]
				: ["runtime-core", "extension"],
		);
		subscriptions.unsubscribe(subscriptionId);
	},
);

it("远端只提供异步端点时，读回已开启的计划模式", async () => {
	const { runtime } = fixture(CODING_AGENT_PLAN_MODE_STATE_READ.id);
	await expect(readDesktopPlanState(runtime, "session")).resolves.toEqual({ permissionMode: "plan" });
});

it("已注册的状态读取失败时不回落到创建时配置或空计划", async () => {
	const failure = Error("read failed");
	const profile = fixture(CODING_AGENT_SESSION_PROFILE_STATE_READ.id, failure);
	const plan = fixture(CODING_AGENT_PLAN_MODE_STATE_READ.id, failure);
	expect(() =>
		readDesktopSessionState(profile.runtime, "session", { scenario: "project", agentMode: "coding" }),
	).toThrow(failure);
	await expect(readDesktopPlanState(plan.runtime, "session")).rejects.toBe(failure);
});

it("无扩展使用创建时绑定的工作模式和场景，计划展示未启用", async () => {
	const { runtime } = fixture();
	expect(readDesktopSessionState(runtime, "session", { scenario: "batch", agentMode: "work" })).toMatchObject({
		scenario: "batch",
		agentMode: "work",
	});
	await expect(readDesktopPlanState(runtime, "session")).resolves.toEqual({ permissionMode: "default" });
});
