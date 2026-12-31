// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSessionAttach } from "../../hooks/session-attach.fixture";

const mocks = vi.hoisted(() => ({
	applyLocalRename: vi.fn(),
	createProject: vi.fn(),
	ensureLocalSession: vi.fn(),
	loadSessions: vi.fn(async () => undefined),
	navigate: vi.fn(async () => undefined),
	perfSessionSwitchBegin: vi.fn(() => "00000000-0000-4000-8000-000000000001"),
	perfSessionSwitchComplete: vi.fn(),
	perfSessionSwitchMark: vi.fn(),
	prompt: vi.fn(async () => undefined),
	search: {} as { cwd?: string; target?: string },
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.navigate,
	useSearch: () => mocks.search,
}));

vi.mock("@domains/project/hooks/useProjects", () => ({
	useProjectActions: () => ({
		applyLocalRename: mocks.applyLocalRename,
		createProject: mocks.createProject,
		ensureLocalSession: mocks.ensureLocalSession,
		loadSessions: mocks.loadSessions,
	}),
}));

vi.mock("@domains/plugins/runtime/plugin-events", () => ({
	waitForPluginHostReady: async () => undefined,
	waitForPluginHostFirstReady: async () => undefined,
}));

vi.mock("@domains/plugins/runtime/plugin-host-bridge", () => ({
	pluginSendMessageRef: { current: null },
}));

vi.mock("@shared/i18n", () => ({
	i18n: { t: (key: string) => key },
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@shared/lib/app-monitor-events", () => ({
	BUILTIN_KNOWLEDGE_RETRIEVAL_ACTION_ID: "builtin:knowledge-retrieval",
	recordInputActionsUsed: vi.fn(),
	recordInputContextUsed: vi.fn(),
}));

vi.mock("@shared/lib/perf-session-switch", () => ({
	perfSessionSwitchBegin: mocks.perfSessionSwitchBegin,
	perfSessionSwitchComplete: mocks.perfSessionSwitchComplete,
	perfSessionSwitchMark: mocks.perfSessionSwitchMark,
}));

vi.mock("../../services/context-composition-cache", () => ({
	clearCachedContextComposition: vi.fn(),
	resolveSessionContextComposition: () => undefined,
	writeCachedContextComposition: vi.fn(),
}));

vi.mock("../../hooks/useSkillList", () => ({
	useSkillList: () => ({ items: [] }),
}));

vi.mock("./useNewSessionActivityPanel", () => ({
	useNewSessionActivityPanel: () => ({ open: false, toggle: vi.fn() }),
}));

vi.mock("./useNewSessionHeroEntry", () => ({
	useNewSessionHeroEntry: () => ({ mounted: true, avatarAutoplay: false }),
}));

vi.mock("./useNewSessionTargetIdentity", () => ({
	useNewSessionTargetIdentity: () => null,
}));

vi.mock("./useNewSessionContextBlock", () => ({
	useNewSessionContextBlock: () => ({ contexts: [], renderContext: () => null }),
}));

vi.mock("./useNewSessionTeamDraft", () => ({
	useNewSessionTeamDraft: () => ({ model: null, actions: null, loading: false, error: null, send: vi.fn() }),
}));

vi.mock("./useShortViewport", () => ({
	useShortViewport: () => false,
}));

function installStorage(): void {
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		clear: () => values.clear(),
		getItem: (key: string) => values.get(key) ?? null,
		removeItem: (key: string) => void values.delete(key),
		setItem: (key: string, value: string) => void values.set(key, value),
	});
}

const cwd = "C:\\workspace";
const sessionAPath = "C:\\sessions\\a.jsonl";

describe("useNewSessionPageModel", () => {
	beforeEach(() => {
		installStorage();
		vi.resetModules();
		vi.clearAllMocks();
		mocks.search = { cwd: encodeURIComponent(cwd) };
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("历史授权入口跟随当前选择，不向待创建项目和 SSH 请求本机权限", async () => {
		const atoms = await import("@shared/store/atoms");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		getDefaultStore().set(atoms.defaultConversationCwdAtom, cwd);
		getDefaultStore().set(atoms.selectedModelAtom, "test/current");
		vi.stubGlobal("piSquare", { window: { isAlwaysOnTop: async () => false } });
		const page = renderHook(() => useNewSessionPageModel());
		expect(page.result.current.historyRequest).toEqual({ cwd, scenario: "conversation" });
		act(() => page.result.current.onSelectProject("C:/selected"));
		expect(page.result.current.historyRequest).toEqual({ cwd: "C:/selected", scenario: "project" });
		act(() => page.result.current.onSelectProject("ssh://remote/project"));
		expect(page.result.current.historyRequest).toBeUndefined();
		act(() => page.result.current.onSelectPendingProject("waiting"));
		expect(page.result.current.historyRequest).toBeUndefined();
		page.unmount();
	});

	it.each(["conversation", "project"] as const)("%s 首发取消或被阻止保留草稿，重试仅派发一次且不覆盖全局权限", async (scenario) => {
		const atoms = await import("@shared/store/atoms");
		const { dismissToast, toastsAtom } = await import("@shared/store/toast-atoms");
		const { useSessionManager } = await import("../../hooks/useSessionManager");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		const store = getDefaultStore();
		const target = scenario === "project" ? "C:\\project" : cwd;
		const modelKey = "test/chosen";
		store.set(atoms.selectedModelAtom, scenario === "project" ? "test/global" : modelKey);
		store.set(atoms.defaultConversationCwdAtom, cwd);
		store.set(atoms.sessionExecutionModeAtom, "full-access");
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
		const decisions: Awaited<ReturnType<typeof window.piSquare.session.prepare>>[] = [
			{ status: "cancelled" },
			{ status: "blocked", reason: "missing-credential" },
			{ status: "ready", executionMode: "sandbox" },
		];
		const sessions: Array<Parameters<typeof window.piSquare.session.create>[0]> = [];
		const prepared: Parameters<typeof window.piSquare.session.prepare>[0][] = [];
		const settings: Parameters<typeof window.piSquare.session.updateSettings>[1][] = [];
		const messages: Array<{ id: string; text: string; modelKey?: string; interactionId: string }> = [];
		vi.stubGlobal("piSquare", {
			window: { isAlwaysOnTop: async () => false },
			config: { get: async () => ({}) },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach({
				async prepare(input: Parameters<typeof window.piSquare.session.prepare>[0]) {
					prepared.push(input);
					const decision = decisions.shift();
					if (!decision) throw new Error("Unexpected admission");
					return decision;
				},
				async create(config: Parameters<typeof window.piSquare.session.create>[0], kind: string) {
					if (kind !== "conversation") throw new Error("Expected conversation");
					sessions.push(config);
					return { cwd: target, sessionId: "managed", sessionPath: "C:/test/one.pi/session.sqlite" };
				},
				async updateSettings(_id: string, patch: Parameters<typeof window.piSquare.session.updateSettings>[1]) {
					settings.push(patch);
				},
				async prompt(
					id: string,
					input: { text: string; modelKey?: string },
					{ interactionId }: { interactionId: string },
				) {
					messages.push({ id, text: input.text, modelKey: input.modelKey, interactionId });
				},
				autoTitle: vi.fn(),
				subscribe: async () => vi.fn(),
				getQueueState: async () => ({ paused: false, entries: [] }),
				getState: async () => ({ model: null, activeToolNames: [], executionMode: "sandbox", scenario }),
			}),
		});
		const manager = renderHook(() => useSessionManager());
		const page = renderHook(() => useNewSessionPageModel());
		act(() => {
			store.set(atoms.inputValueAtom, "first message");
			if (scenario === "project") {
				page.result.current.onSelectProject(target);
				store.set(atoms.recalledModelAtom, { modelKey });
			}
		});
		const submit = async () => {
			let sending: Promise<void> | undefined;
			const remaining = decisions.length;
			await act(async () => {
				sending = page.result.current.onSend();
				if (remaining === 1) store.set(atoms.selectedModelAtom, "test/later");
				await page.result.current.onSend();
			});
			expect(store.get(atoms.pendingSessionCreationAtom)?.cwd).toBe(target);
			expect(decisions).toHaveLength(remaining);
			expect(sessions).toEqual([]);
			await act(async () => {
				frames.shift()?.(0);
				frames.shift()?.(16);
				await sending;
			});
		};
		await submit();
		expect(prepared).toEqual([{ cwd: target, scenario, modelKey }]);
		expect(decisions).toHaveLength(2);
		expect(store.get(toastsAtom)).toEqual([]);
		expect(store.get(atoms.inputValueAtom)).toBe("first message");
		expect(mocks.navigate).toHaveBeenLastCalledWith({
			to: "/new-session/$cwd",
			params: { cwd: encodeURIComponent(cwd) },
		});
		await submit();
		expect(store.get(atoms.inputValueAtom)).toBe("first message");
		expect(store.get(atoms.isConversationBusyAtom)).toBe(false);
		expect(messages).toEqual([]);
		expect(store.get(toastsAtom)).toMatchObject([{ message: "chat:sessionOpenFailed.missingCredential" }]);
		const [toast] = store.get(toastsAtom);
		toast.action?.onClick();
		expect(store.get(atoms.settingsModalAtom)).toMatchObject({ open: true, tab: "models" });
		dismissToast(toast.id);
		await submit();
		expect(decisions).toEqual([]);
		expect(sessions).toMatchObject([{ cwd: target, scenario, executionMode: "sandbox" }]);
		expect(prepared).toEqual(Array(3).fill({ cwd: target, scenario, modelKey }));
		expect(settings).toEqual([{ modelKey }]);
		expect(messages).toEqual([{ id: "managed", text: "first message", modelKey, interactionId: expect.any(String) }]);
		expect(store.get(atoms.activeSessionAtom)).toMatchObject({ cwd: target, runtimeId: "managed" });
		expect(store.get(atoms.sessionExecutionModeAtom)).toBe("full-access");
		page.unmount();
		manager.unmount();
	});

	it("进入新会话页后拆除旧会话订阅，旧会话在后台发出的 60% 上下文事件不得污染新会话页", async () => {
		const { activeSessionAtom, chatMessagesAtom, contextUsageAtom, defaultConversationCwdAtom } = await import(
			"@shared/store/atoms"
		);
		const { useSessionManager } = await import("../../hooks/useSessionManager");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		const store = getDefaultStore();
		store.set(defaultConversationCwdAtom, cwd);
		store.set(activeSessionAtom, null);
		store.set(contextUsageAtom, null);
		store.set(chatMessagesAtom, []);

		const handlers = new Map<string, (event: unknown) => void>();
		const retainedHandlers = new Map<string, (event: unknown) => void>();
		const sessionApi = {
			autoTitle: vi.fn(),
			create: vi.fn(async () => ({ cwd, sessionId: "runtime-a", sessionPath: sessionAPath })),
			getFullHistory: vi.fn(async () => []),
			openViewer: vi.fn(async () => ({ history: [] })),
			getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
			getSessionPath: vi.fn(async () => sessionAPath),
			getState: vi.fn(async () => ({
				activeToolNames: ["read"],
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
				executionMode: "full-access" as const,
				isStreaming: true,
				messageCount: 4,
				model: null,
				scenario: "project" as const,
			})),
			prompt: mocks.prompt,
			subscribe: vi.fn(async (sessionId: string, handler: (event: unknown) => void) => {
				handlers.set(sessionId, handler);
				retainedHandlers.set(sessionId, handler);
				return () => {
					if (handlers.get(sessionId) === handler) handlers.delete(sessionId);
				};
			}),
			updateSettings: vi.fn(async () => undefined),
		};

		Object.defineProperty(window, "piSquare", {
			configurable: true,
			value: {
				batchTasks: { resumeTaskWithText: vi.fn() },
				config: { get: vi.fn(async () => ({})) },
				dialog: { persistImages: vi.fn() },
				session: withSessionAttach(sessionApi),
				window: {
					isAlwaysOnTop: vi.fn(async () => false),
					toggleAlwaysOnTop: vi.fn(async () => false),
				},
			},
		});

		const managerHook = renderHook(() => useSessionManager());

		await act(async () => {
			await managerHook.result.current.openSession(cwd, sessionAPath);
		});
		expect(store.get(contextUsageAtom)).toMatchObject({ percent: 60, contextTokens: 60_000, contextWindow: 100_000 });
		expect(handlers.has("runtime-a")).toBe(true);

		// 用户从仍在运行的旧会话 A 切到新会话页。
		const newSessionHook = renderHook(() => useNewSessionPageModel());

		expect(store.get(activeSessionAtom)).toBeNull();
		expect(store.get(contextUsageAtom)).toBeNull();
		expect(handlers.has("runtime-a")).toBe(false);

		// 即使在取消订阅前已有旧会话 A 的尾事件投递到回调，也不得回写 60% 到新会话页。
		const staleHandler = retainedHandlers.get("runtime-a");
		act(() => {
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "session.context.state",
				sessionId: "runtime-a",
				eventId: "event-ctx-1",
				timestamp: 1,
				source: "runtime-core",
				state: {
					sessionId: "runtime-a",
					revision: 2,
					usage: { percent: 60, tokens: 60_000, contextWindow: 100_000 },
					compaction: { status: "idle", eligibility: { status: "eligible" } },
				},
			});
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "usage.update",
				sessionId: "runtime-a",
				eventId: "event-usage-1",
				timestamp: 2,
				source: "runtime-core",
				input: 60_000,
				output: 500,
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
			});
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "tool.start",
				sessionId: "runtime-a",
				eventId: "event-tool-1",
				timestamp: 3,
				source: "runtime-core",
				toolCallId: "call-a",
				toolName: "read",
				args: {},
				startedAt: 3,
			});
		});

		expect(store.get(contextUsageAtom)).toBeNull();
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(store.get(chatMessagesAtom)).toEqual([]);

		newSessionHook.unmount();
		managerHook.unmount();
	});

	it("旧会话 A 的 getState 尚在飞行时切到新会话页，A 晚到的水合结果不得回写 60% 上下文", async () => {
		const { activeSessionAtom, contextUsageAtom, defaultConversationCwdAtom } = await import("@shared/store/atoms");
		const { useSessionManager } = await import("../../hooks/useSessionManager");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		const store = getDefaultStore();
		store.set(defaultConversationCwdAtom, cwd);
		store.set(activeSessionAtom, null);
		store.set(contextUsageAtom, null);

		let resolveState: ((value: unknown) => void) | undefined;
		let notifyGetStateEntered: (() => void) | undefined;
		const getStateEntered = new Promise<void>((resolve) => {
			notifyGetStateEntered = resolve;
		});
		const handlers = new Map<string, (event: unknown) => void>();
		const sessionApi = {
			autoTitle: vi.fn(),
			create: vi.fn(async () => ({ cwd, sessionId: "runtime-a", sessionPath: sessionAPath })),
			getFullHistory: vi.fn(async () => []),
			openViewer: vi.fn(async () => ({ history: [] })),
			getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
			getSessionPath: vi.fn(async () => sessionAPath),
			getState: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveState = resolve;
						notifyGetStateEntered?.();
					}),
			),
			prompt: mocks.prompt,
			subscribe: vi.fn(async (sessionId: string, handler: (event: unknown) => void) => {
				handlers.set(sessionId, handler);
				return () => {
					if (handlers.get(sessionId) === handler) handlers.delete(sessionId);
				};
			}),
			updateSettings: vi.fn(async () => undefined),
		};

		Object.defineProperty(window, "piSquare", {
			configurable: true,
			value: {
				batchTasks: { resumeTaskWithText: vi.fn() },
				config: { get: vi.fn(async () => ({})) },
				dialog: { persistImages: vi.fn() },
				session: withSessionAttach(sessionApi),
				window: {
					isAlwaysOnTop: vi.fn(async () => false),
					toggleAlwaysOnTop: vi.fn(async () => false),
				},
			},
		});

		const managerHook = renderHook(() => useSessionManager());

		let openPromise: Promise<void> | undefined;
		await act(async () => {
			openPromise = managerHook.result.current.openSession(cwd, sessionAPath);
			await getStateEntered;
		});
		expect(resolveState).toBeDefined();

		// A 的 getState 尚未返回时，用户点击新建会话进入 NewSessionPage。
		const newSessionHook = renderHook(() => useNewSessionPageModel());

		await act(async () => {
			resolveState?.({
				activeToolNames: ["read"],
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
				executionMode: "full-access" as const,
				isStreaming: false,
				messageCount: 4,
				model: null,
				scenario: "project" as const,
			});
			await openPromise;
		});

		expect(store.get(contextUsageAtom)).toBeNull();
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(handlers.has("runtime-a")).toBe(false);

		newSessionHook.unmount();
		managerHook.unmount();
	});
});
