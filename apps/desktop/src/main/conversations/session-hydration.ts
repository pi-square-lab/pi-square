import { randomUUID } from "node:crypto";
import {
	CODING_AGENT_BACKGROUND_TASKS_OBSERVATION,
	CODING_AGENT_BACKGROUND_TASKS_READ,
	CODING_AGENT_PLAN_MODE_STATE_READ,
	CODING_AGENT_SESSION_PROFILE_STATE_READ,
	CODING_AGENT_SUBAGENTS_OBSERVATION,
	CODING_AGENT_SUBAGENTS_READ,
	type CodingAgentPlanModeState,
} from "@pi-square/coding-agent/session-extensions";
import type { RuntimeHost, SessionEvent } from "@pi-square/runtime-core";
import { sessionExtensionObservation } from "@pi-square/runtime-core/session-extensions";
import { isUnavailableModel } from "@pi-square/runtime-desktop";
import type { HistoryPreview } from "./history-preview.js";
import type { ResolvedDesktopSessionConfig } from "./resolve-session-config.js";
import type { SessionHistoryViewer } from "./session-history-viewer.js";
import { attachWindowIfCurrent } from "./window-attachment.js";

export function readDesktopSessionState(
	runtime: RuntimeHost,
	sessionId: string,
	profile?: Pick<ResolvedDesktopSessionConfig, "scenario" | "agentMode">,
) {
	const state = runtime.getState(sessionId);
	// 远端会话不一定提供本地产品扩展，沿用创建时已解析的场景与模式，不能重新读取当前偏好。
	const productState = runtime.hasSessionExtension(sessionId, CODING_AGENT_SESSION_PROFILE_STATE_READ)
		? runtime.invokeSessionExtensionSync(sessionId, CODING_AGENT_SESSION_PROFILE_STATE_READ, undefined)
		: profile;
	if (!productState) throw new Error("Session profile is unavailable");
	return {
		...state,
		// 恢复时的占位模型不能作为用户可选项。
		model: isUnavailableModel(state.model) ? undefined : state.model,
		scenario: productState.scenario,
		...(productState.agentMode !== undefined ? { agentMode: productState.agentMode } : {}),
	};
}

export async function readDesktopPlanState(runtime: RuntimeHost, sessionId: string): Promise<CodingAgentPlanModeState> {
	if (!runtime.hasSessionExtension(sessionId, CODING_AGENT_PLAN_MODE_STATE_READ)) return { permissionMode: "default" };
	return runtime.invokeSessionExtension(sessionId, CODING_AGENT_PLAN_MODE_STATE_READ, undefined);
}

type Forwarder = { listener: (event: SessionEvent) => void; dispose(): void };
export function createSessionSubscriptions({
	runtime,
	forwardSessionEvents,
	send,
	preview,
	viewer,
}: {
	runtime: RuntimeHost;
	forwardSessionEvents(sessionId: string, subscriptionId: string): Forwarder;
	send(subscriptionId: string, event: SessionEvent): void;
	preview: HistoryPreview;
	viewer?: Pick<SessionHistoryViewer, "windowVersion">;
}) {
	const subscriptionMap = new Map<string, () => void>();
	// 注册表只在变化时才推送。分别判断可用端点；端点已注册但读取失败仍须让订阅失败。
	async function replaySessionRegistries(sessionId: string, subscriptionId: string) {
		const base = () => ({
			schemaVersion: 1 as const,
			channel: "runtime" as const,
			sessionId,
			eventId: randomUUID(),
			timestamp: Date.now(),
		});
		if (runtime.hasSessionExtension(sessionId, CODING_AGENT_BACKGROUND_TASKS_READ)) {
			const tasks = await runtime.invokeSessionExtension(sessionId, CODING_AGENT_BACKGROUND_TASKS_READ, undefined);
			if (!subscriptionMap.has(subscriptionId)) return;
			if (tasks.length)
				send(subscriptionId, {
					...base(),
					source: "extension",
					...sessionExtensionObservation(CODING_AGENT_BACKGROUND_TASKS_OBSERVATION, tasks),
				});
		}
		// 核心工具快照不依赖产品扩展，补齐 getState 到 subscribe 之间的变化。
		send(subscriptionId, {
			...base(),
			source: "runtime-core",
			type: "active_tools_update",
			activeToolNames: runtime.getState(sessionId).activeToolNames,
		});
		if (runtime.hasSessionExtension(sessionId, CODING_AGENT_SUBAGENTS_READ)) {
			const subagents = await runtime.invokeSessionExtension(sessionId, CODING_AGENT_SUBAGENTS_READ, undefined);
			if (subagents.length && subscriptionMap.has(subscriptionId))
				send(subscriptionId, {
					...base(),
					source: "extension",
					...sessionExtensionObservation(CODING_AGENT_SUBAGENTS_OBSERVATION, subagents),
				});
		}
	}

	async function open<T>(
		sessionId: string,
		bind: (listener: Forwarder["listener"]) => { unsubscribe(): void; result(): T | Promise<T> },
	) {
		const subscriptionId = `${sessionId}:${randomUUID()}`;
		const forwarder = forwardSessionEvents(sessionId, subscriptionId);
		let unsubscribe: (() => void) | undefined;
		const close = () => {
			if (!subscriptionMap.delete(subscriptionId)) return;
			try {
				unsubscribe?.();
			} finally {
				forwarder.dispose();
			}
		};
		subscriptionMap.set(subscriptionId, close);
		try {
			const bound = bind(forwarder.listener);
			unsubscribe = bound.unsubscribe;
			const result = await bound.result();
			if (!subscriptionMap.has(subscriptionId)) throw new Error("Session subscription retired");
			await replaySessionRegistries(sessionId, subscriptionId);
			if (!subscriptionMap.has(subscriptionId)) throw new Error("Session subscription retired");
			return { subscriptionId, ...result };
		} catch (error) {
			try {
				close();
			} catch (cleanup) {
				throw new AggregateError([error, cleanup], "Session subscription rollback failed");
			}
			throw error;
		}
	}
	function subscribe(sessionId: string) {
		return open(sessionId, (listener) => ({
			unsubscribe: runtime.subscribe(sessionId, listener),
			result: () => ({}),
		}));
	}
	// 先订阅再取快照，preload 等待 Renderer 应用快照后才交付已回放的轮次（ADR-0146）。
	function attach(sessionId: string, previewId?: unknown) {
		return open(sessionId, (listener) => {
			const attachment =
				(viewer ? attachWindowIfCurrent(runtime, viewer, sessionId, previewId, listener) : undefined) ??
				runtime.attach(sessionId, listener);
			return {
				unsubscribe: attachment.unsubscribe,
				async result() {
					const snapshot =
						"confirmedWindow" in attachment
							? { history: [], confirmedWindow: attachment.confirmedWindow }
							: await preview.reconcile(previewId, attachment.history);
					return {
						snapshot: attachment.runningTurnId
							? { ...snapshot, runningTurnId: attachment.runningTurnId }
							: snapshot,
					};
				},
			};
		});
	}
	return {
		subscribe,
		attach,
		get size() {
			return subscriptionMap.size;
		},
		unsubscribe(id: string) {
			subscriptionMap.get(id)?.();
		},
		clear() {
			for (const close of subscriptionMap.values()) close();
		},
	};
}
