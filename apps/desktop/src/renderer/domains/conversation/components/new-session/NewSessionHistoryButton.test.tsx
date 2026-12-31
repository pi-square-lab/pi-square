// @vitest-environment jsdom
import { useProjectActions } from "@domains/project/hooks/useProjects";
import {
	expandedProjectsAtom,
	inputValueAtom,
	recalledModelAtom,
	selectedModelAtom,
	sessionsMapAtom,
	settingsModalAtom,
} from "@shared/store/atoms";
import { dismissToast, toastsAtom } from "@shared/store/toast-atoms";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAdmissionRequest, SessionAdmissionResult } from "../../../../../shared/session-admission";
import { NewSessionHistoryButton } from "./NewSessionHistoryButton";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const store = getDefaultStore();
const request = { cwd: "C:/app", scenario: "project" } as const;
const history = [{ cwd: request.cwd, id: "old", path: "C:/history/old.pi/session.sqlite", firstMessage: "previous", modifiedAt: 10 }];
const button = () => screen.getByRole("button", { name: "chat:sessionOpenFailed.loadHistory" });

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => { resolve = complete; });
	return { promise, resolve };
}

function installBridge(prepare: (input: SessionAdmissionRequest, show: (visible: boolean) => void) => Promise<SessionAdmissionResult>, listSessions: (cwd: string) => Promise<unknown>) {
	vi.stubGlobal("piSquare", {
		im: { onSessionChanged: () => () => {} },
		config: { onProjectsChanged: () => () => {} },
		session: { prepare, listSessions, onSessionsChanged: () => () => {} },
	});
}

describe("授权并加载历史", () => {
	beforeEach(() => {
		store.set(sessionsMapAtom, new Map());
		store.set(expandedProjectsAtom, new Set());
		store.set(inputValueAtom, "unsent draft");
		store.set(selectedModelAtom, null);
		store.set(recalledModelAtom, undefined);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		for (const toast of store.get(toastsAtom)) dismissToast(toast.id);
	});

	it("等待授权时明确说明用途，取消后保留输入且不加载历史", async () => {
		const pending = deferred<SessionAdmissionResult>();
		installBridge(async (_input, show) => {
			show(true);
			const result = await pending.promise;
			show(false);
			return result;
		}, async () => history);
		render(<NewSessionHistoryButton request={request} />);
		await userEvent.setup().click(button());
		const waiting = await screen.findByRole("button", { name: "chat:executionModeSelector.waitingForHistory" });
		expect(waiting.getAttribute("aria-busy")).toBe("true");
		await act(async () => pending.resolve({ status: "cancelled" }));
		expect(button().hasAttribute("disabled")).toBe(false);
		expect(store.get(sessionsMapAtom).size).toBe(0);
		expect(store.get(inputValueAtom)).toBe("unsent draft");
	});

	it("冷启动显式点击后才用原模型申请授权，不能复用未授权空结果", async () => {
		const user = userEvent.setup();
		const pending = deferred<SessionAdmissionResult>();
		const cold = deferred<never[]>();
		const requests: SessionAdmissionRequest[] = [];
		let authorized = false;
		installBridge(async (input) => {
			requests.push(input);
			const result = await pending.promise;
			authorized = true;
			return result;
		}, async (cwd) => authorized && cwd === request.cwd ? history : cold.promise);
		const actions = renderHook(() => useProjectActions());
		act(() => { void actions.result.current.loadSessions(request.cwd); });
		render(<NewSessionHistoryButton request={request} />);
		expect(requests).toEqual([]);
		store.set(selectedModelAtom, "service/original");
		await user.click(button());
		store.set(selectedModelAtom, "service/later");
		expect(button().hasAttribute("disabled")).toBe(true);
		await user.click(button());
		await waitFor(() => expect(requests).toEqual([{ ...request, modelKey: "service/original" }]));
		await act(async () => pending.resolve({ status: "ready", executionMode: "sandbox" }));
		await act(async () => cold.resolve([]));
		await waitFor(() => expect(store.get(sessionsMapAtom).get(request.cwd)).toEqual(history));
		expect(store.get(expandedProjectsAtom).has(request.cwd)).toBe(true);
		expect(store.get(inputValueAtom)).toBe("unsent draft");
		expect(store.get(toastsAtom)).toEqual([]);
		expect(button().hasAttribute("disabled")).toBe(false);
	});

	it("普通对话目录授权沿用输入框草稿模型，带路径的请求不携带模型", async () => {
		const user = userEvent.setup();
		const requests: SessionAdmissionRequest[] = [];
		const conversation = { cwd: "C:/conversation", scenario: "conversation" } as const;
		store.set(selectedModelAtom, "service/global");
		store.set(recalledModelAtom, { modelKey: "service/draft" });
		installBridge(async (input) => {
			requests.push(input);
			return { status: "cancelled" };
		}, async () => []);
		const page = render(<NewSessionHistoryButton request={conversation} />);
		await user.click(button());
		await waitFor(() => expect(requests).toEqual([{ ...conversation, modelKey: "service/draft" }]));
		const pathRequest = { ...conversation, sessionPath: history[0].path };
		page.rerender(<NewSessionHistoryButton request={pathRequest} />);
		await user.click(button());
		await waitFor(() => expect(requests[1]).toEqual(pathRequest));
		expect(store.get(inputValueAtom)).toBe("unsent draft");
	});

	it("切换选择后忽略旧授权，只对当前普通对话的空列表提示暂无会话", async () => {
		const user = userEvent.setup();
		const pending = deferred<SessionAdmissionResult>();
		const started = deferred<void>();
		const conversation = { cwd: "C:/conversation", scenario: "conversation" } as const;
		installBridge(async (input) => {
			if (input.cwd === request.cwd) {
				started.resolve();
				return pending.promise;
			}
			return { status: "ready", executionMode: "sandbox" };
		}, async (cwd) => cwd === conversation.cwd ? [] : history);
		const page = render(<NewSessionHistoryButton key={request.cwd} request={request} />);
		await user.click(button());
		await started.promise;
		page.rerender(<NewSessionHistoryButton key={conversation.cwd} request={conversation} />);
		await act(async () => pending.resolve({ status: "ready", executionMode: "sandbox" }));
		expect(store.get(sessionsMapAtom).size).toBe(0);
		expect(store.get(toastsAtom)).toEqual([]);
		await user.click(button());
		await waitFor(() => expect(store.get(toastsAtom)).toMatchObject([{ message: "project:sidebar.projects.noSessions" }]));
	});

	it("取消不报错；缺少模型时只提供模型设置入口，不读取目录或清空草稿", async () => {
		const user = userEvent.setup();
		const decisions: SessionAdmissionResult[] = [{ status: "cancelled" }, { status: "blocked", reason: "missing-model" }];
		installBridge(async () => decisions.shift()!, async () => history);
		render(<NewSessionHistoryButton request={{ cwd: "C:/conversation", scenario: "conversation" }} />);
		await user.click(button());
		await waitFor(() => expect(button().hasAttribute("disabled")).toBe(false));
		expect(store.get(toastsAtom)).toEqual([]);
		await user.click(button());
		await waitFor(() => expect(store.get(toastsAtom)).toMatchObject([{ message: "chat:sessionOpenFailed.missingModel" }]));
		store.get(toastsAtom)[0].action?.onClick();
		expect(store.get(settingsModalAtom)).toMatchObject({ open: true, tab: "models" });
		expect(store.get(inputValueAtom)).toBe("unsent draft");
		expect(store.get(sessionsMapAtom).size).toBe(0);
	});
});
