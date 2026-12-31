// @vitest-environment jsdom
import { createConversationUserMessage } from "@shared/conversation";
import { act, renderHook } from "@testing-library/react";
import { bumpOpenSessionToken } from "../services/chat-service";
import { bindConversationFeed, dispatchConversationFeed, resetConversationFeed } from "../services/conversation-feed-store";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 发送链路级联提交的合同：ChatView 把 actions/header memo 成 header slot 元素写进
 * 全局 pageHeader atom。发送/流式期间消息数组高频换引用，若 actions/header 跟着换
 * 引用，每条消息都会多一轮 RootLayout header 提交；activeSession 的无关字段（token
 * 计数等）变动也不得触发重算。
 */

// t 固定为稳定引用，与真实 react-i18next 行为一致（同一 i18n 实例下 t 身份稳定）。
vi.mock("react-i18next", () => {
	const t = (key: string) => key;
	return { useTranslation: () => ({ t, i18n: { language: "zh" } }) };
});

const { useChatViewModel } = await import("./useChatViewModel.js");
const atoms = await import("@shared/store/atoms");

function stubPiSquareWindow(): void {
	Object.defineProperty(window, "piSquare", {
		configurable: true,
		value: {
			terminal: { capabilities: async () => ({ localPty: true }) },
			window: {
				isAlwaysOnTop: async () => false,
				toggleAlwaysOnTop: async () => true,
			},
		},
	});
}

function makeActiveSession(extra: Record<string, unknown> = {}) {
	return {
		runtimeId: "rt-1",
		sessionPath: "/sessions/a.jsonl",
		cwd: "/repo/a",
		...extra,
	} as unknown as ReturnType<typeof getDefaultStore>["get"] extends never ? never : never;
}

describe("useChatViewModel 引用稳定性", () => {
	beforeEach(() => {
		stubPiSquareWindow();
		const store = getDefaultStore();
		resetConversationFeed(store);
		bindConversationFeed("rt-1", store);
		dispatchConversationFeed({
			type: "feed.attached", runtimeId: "rt-1", revision: 1,
			items: [createConversationUserMessage({ id: "m1", text: "hi" })],
		}, store);
		store.set(atoms.activeSessionAtom, makeActiveSession() as never);
		store.set(atoms.pendingSessionOpenAtom, null);
		store.set(atoms.pendingSessionCreationAtom, null);
		store.set(atoms.pendingSessionSendAtom, null);
	});

	it("创建完成后移除创建标签，但保留首条请求的忙碌状态", async () => {
		const store = getDefaultStore();
		store.set(atoms.pendingSessionCreationAtom, { cwd: "/repo/a", interactionId: "send-1" });
		store.set(atoms.pendingSessionSendAtom, { messageId: "message-1", interactionId: "send-1" });
		const { result } = renderHook(() => useChatViewModel());
		expect(result.current.model.pendingLabel).toBe("messageList.assistantMessage.creatingSession");
		act(() => store.set(atoms.pendingSessionCreationAtom, { cwd: "/repo/a", interactionId: "send-1", awaitingAdmission: true }));
		expect(result.current.model.pendingLabel).toBe("executionModeSelector.waitingForAccess");
		expect(result.current.model.isStreaming).toBe(true);
		await act(async () => store.set(atoms.pendingSessionCreationAtom, null));
		expect(result.current.model.pendingLabel).toBeUndefined();
		expect(result.current.model.isStreaming).toBe(true);
	});

	it("追加消息（非空→非空）不改变 actions / header 引用", () => {
		const { result, rerender } = renderHook(() => useChatViewModel());
		const firstActions = result.current.actions;
		const firstHeader = result.current.model.header;

		act(() => {
			const store = getDefaultStore();
			const prev = store.get(atoms.chatMessagesAtom);
			store.set(atoms.chatMessagesAtom, [
				...prev,
				{ id: "m2", role: "user", blocks: [{ type: "text", text: "again" }] },
			] as never);
		});
		rerender();

		expect(result.current.actions).toBe(firstActions);
		expect(result.current.model.header).toBe(firstHeader);
		// 消息本身照常透传。
		expect(result.current.model.messages).toHaveLength(2);
	});

	it("activeSession 无关字段变动不改变 header 引用与 sessionId", () => {
		const { result, rerender } = renderHook(() => useChatViewModel());
		const firstHeader = result.current.model.header;

		act(() => {
			getDefaultStore().set(
				atoms.activeSessionAtom,
				makeActiveSession({ contextUsage: { used: 1234 } }) as never,
			);
		});
		rerender();

		expect(result.current.model.header).toBe(firstHeader);
		expect(result.current.model.sessionId).toBe("/sessions/a.jsonl");
	});

	it("空列表→有消息才更新 header（导出按钮可用性翻转）", () => {
		act(() => {
			getDefaultStore().set(atoms.chatMessagesAtom, [] as never);
		});
		const { result, rerender } = renderHook(() => useChatViewModel());
		expect(result.current.model.header.exportDisabled).toBe(true);

		act(() => {
			getDefaultStore().set(atoms.chatMessagesAtom, [
				{ id: "m1", role: "user", blocks: [{ type: "text", text: "hi" }] },
			] as never);
		});
		rerender();
		expect(result.current.model.header.exportDisabled).toBe(false);
	});

	it("受管会话进入历史预览时取消旧导出，新点击等到完整消息回填后才开始", () => {
		const store = getDefaultStore();
		const { result } = renderHook(() => useChatViewModel());
		act(() => result.current.actions.openExport());
		expect(result.current.model.header.exporting).toBe(true);
		const sessionPath = "/sessions/b.pi/session.sqlite";
		const tail = createConversationUserMessage({ id: "tail", text: "preview" });
		act(() => {
			store.set(atoms.pendingSessionOpenAtom, { cwd: "/repo/b", sessionPath, interactionId: "open" });
			store.set(atoms.activeSessionAtom, null);
			resetConversationFeed(store);
			dispatchConversationFeed({ type: "history.loaded", items: [tail], revision: 2 }, store);
		});
		expect(result.current.model.header).toMatchObject({ exporting: false, exportDisabled: false });
		act(() => result.current.actions.openExport());
		expect(result.current.model.header.exporting).toBe(true);
		expect(result.current.model.exportRequest).toBeUndefined();
		act(() => {
			bindConversationFeed("second", store);
			store.set(atoms.activeSessionAtom, { cwd: "/repo/b", sessionPath, runtimeId: "second" });
			store.set(atoms.pendingSessionOpenAtom, null);
		});
		expect(result.current.model.exportRequest).toBeUndefined();
		const items = [createConversationUserMessage({ id: "early", text: "first" }), tail];
		act(() => dispatchConversationFeed({ type: "feed.attached", runtimeId: "second", items, revision: 1 }, store));
		expect(result.current.model.exportRequest).toBeUndefined();
		act(() => dispatchConversationFeed({ type: "feed.attached", runtimeId: "second", items, revision: 3 }, store));
		expect(result.current.model.exportRequest?.messages.map((m) => m.id)).toEqual(["early", "tail"]);
		act(() => store.set(atoms.chatMessagesAtom, [tail]));
		expect(result.current.model.exportRequest?.messages.map((m) => m.id)).toEqual(["early", "tail"]);
		act(() => store.set(atoms.activeSessionAtom, { cwd: "/repo/b", sessionPath, runtimeId: "third" }));
		expect(result.current.model.header.exporting).toBe(false);
		expect(result.current.model.exportRequest).toBeUndefined();
	});

	it("同路径同 Runtime 再次打开，即使 React 合并过渡也不能继承前次导出或旧按钮", () => {
		const store = getDefaultStore();
		const { result } = renderHook(() => useChatViewModel());
		const previous = result.current.actions.openExport;
		act(() => previous());
		expect(result.current.model.exportRequest?.messages.map((m) => m.id)).toEqual(["m1"]);
		act(() => {
			bumpOpenSessionToken();
			resetConversationFeed(store);
			bindConversationFeed("rt-1", store);
			dispatchConversationFeed({
				type: "feed.attached", runtimeId: "rt-1", revision: 2,
				items: [createConversationUserMessage({ id: "next", text: "next" })],
			}, store);
		});
		expect(result.current.model.header.exporting).toBe(false);
		act(() => previous());
		expect(result.current.model.exportRequest).toBeUndefined();
		act(() => result.current.actions.openExport());
		expect(result.current.model.exportRequest?.messages.map((m) => m.id)).toEqual(["next"]);
	});

	it("打开已有会话时用目标路径稳定列表身份，并进入历史预览模式", () => {
		const { result, rerender } = renderHook(() => useChatViewModel());

		act(() => {
			getDefaultStore().set(atoms.pendingSessionOpenAtom, {
				cwd: "/repo/b",
				sessionPath: "/sessions/b.jsonl",
				interactionId: "open-b",
			});
			getDefaultStore().set(atoms.activeSessionAtom, null);
		});
		rerender();

		expect(result.current.model.sessionId).toBe("/sessions/b.jsonl");
	});
});
