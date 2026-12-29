// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { createConversationUserMessage } from "@shared/conversation";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./useSkillTokenMeta", () => ({ useSkillTokenMeta: () => vi.fn() }));

const atoms = await import("@shared/store/atoms");
const { bindConversationFeed, dispatchConversationFeed, nextConversationHistoryRevision, resetConversationFeed } =
	await import("../services/conversation-feed-store");
const { stagePendingSessionSend } = await import("../services/staged-new-session-send");
const { useUserMessageEditAction, useUserMessageHistoryActions } = await import("./useUserMessageActions");

describe("user-message actions Runtime readiness", () => {
	beforeEach(() => {
		const store = getDefaultStore();
		store.set(atoms.activeSessionAtom, null);
		store.set(atoms.pendingSessionCreationAtom, null);
		store.set(atoms.pendingSessionOpenAtom, null);
		store.set(atoms.pendingMessageEditAtom, null);
		store.set(atoms.chatMessagesAtom, []);
		store.set(atoms.inputValueAtom, "");
		store.set(atoms.attachedImagesAtom, []);
		store.set(atoms.mentionedFilesAtom, []);
		store.set(atoms.appshotAttachmentAtom, null);
		store.set(atoms.activeInputDraftKeyAtom, "C:/sessions/target.jsonl");
		atoms.openSessionFnRef.current = null;
	});

	it("edits an accepted deferred message immediately without waiting for Runtime", async () => {
		const store = getDefaultStore();
		store.set(atoms.pendingSessionOpenAtom, {
			cwd: "C:/repo",
			sessionPath: "C:/sessions/target.jsonl",
			interactionId: "open-1",
		});
		store.set(atoms.inputValueAtom, "edit me");
		const staged = stagePendingSessionSend(undefined, "send-1");
		expect(staged).not.toBeNull();
		if (!staged) return;

		const { result } = renderHook(() =>
			useUserMessageEditAction({
				message: staged.optimisticMessage,
				isLastUserMessage: true,
				enabled: true,
			}),
		);
		act(() => result.current.onEdit());

		await waitFor(() => expect(store.get(atoms.inputValueAtom)).toBe("edit me"));
		expect(store.get(atoms.chatMessagesAtom)).toEqual([]);
		expect(store.get(atoms.pendingSessionOpenAtom)?.interactionId).toBe("open-1");
	});

	it("accepts Fork immediately and runs it against the original target after readiness", async () => {
		const store = getDefaultStore();
		const forkSession = vi.fn(async () => ({ path: "C:/sessions/fork.jsonl" }));
		const openSession = vi.fn(async () => undefined);
		Object.defineProperty(window, "piSquare", {
			configurable: true,
			value: { session: { forkSession } },
		});
		atoms.openSessionFnRef.current = openSession;
		store.set(atoms.pendingSessionOpenAtom, {
			cwd: "C:/repo",
			sessionPath: "C:/sessions/target.jsonl",
			interactionId: "open-1",
		});
		const message = createConversationUserMessage({ id: "user-1", entryId: "entry-1", text: "fork me" });

		const { result } = renderHook(() =>
			useUserMessageHistoryActions({
				message,
				isStreaming: false,
				forkEnabled: true,
			}),
		);
		act(() => result.current.onFork());
		expect(forkSession).not.toHaveBeenCalled();

		act(() => {
			store.set(atoms.activeSessionAtom, {
				cwd: "C:/repo",
				sessionPath: "C:/sessions/target.jsonl",
				runtimeId: "runtime-target",
			});
			store.set(atoms.pendingSessionOpenAtom, null);
		});

		await waitFor(() => expect(forkSession).toHaveBeenCalledWith("runtime-target", "entry-1"));
		expect(openSession).toHaveBeenCalledWith("C:/repo", "C:/sessions/fork.jsonl");
	});

	it("切换分支后拒绝迟到的旧附着和较早的历史读取", async () => {
		const store = getDefaultStore();
		const runtimeId = "runtime-branch";
		resetConversationFeed(store);
		bindConversationFeed(runtimeId, store);
		store.set(atoms.activeSessionAtom, { cwd: "/work", sessionPath: "/work/a.jsonl", runtimeId, forkDisabled: true });
		const message = createConversationUserMessage({
			id: "current", entryId: "current", text: "current", branch: { siblings: ["a", "current", "b"], index: 1 },
		});
		const revision = nextConversationHistoryRevision();
		let selected = "current";
		let resume!: () => void;
		const gate = new Promise<void>((resolve) => { resume = resolve; });
		const reads: string[] = [];
		vi.stubGlobal("piSquare", { session: {
			async switchBranch(_runtimeId: string, id: string) { selected = id; },
			async getFullHistory() {
				const entryId = selected;
				reads.push(entryId);
				if (entryId === "a") await gate;
				return [{ type: "message", entryId, message: { role: "user", content: entryId, timestamp: 1 } }];
			},
		} });
		try {
			const { result } = renderHook(() => useUserMessageHistoryActions({ message, isStreaming: false, forkEnabled: false }));
			expect(result.current).toMatchObject({ canSwitch: true, forkAvailable: false });
			act(() => result.current.onPrevious());
			await waitFor(() => expect(reads).toEqual(["a"]));
			act(() => result.current.onNext());
			await waitFor(() => expect(store.get(atoms.chatMessagesAtom).map((item) => item.id)).toEqual(["b"]));
			await act(async () => {
				dispatchConversationFeed({ type: "feed.attached", runtimeId, items: [message], revision }, store);
				resume();
			});
			expect(store.get(atoms.chatMessagesAtom).map((item) => item.id)).toEqual(["b"]);
		} finally {
			resume();
			vi.unstubAllGlobals();
			resetConversationFeed(store);
		}
	});

	it("重编辑含行首文件标签与同行多行正文的历史消息时，保持标签与正文分离", async () => {
		const store = getDefaultStore();
		store.set(atoms.activeSessionAtom, {
			cwd: "C:/repo",
			sessionPath: "C:/sessions/target.jsonl",
			runtimeId: "runtime-target",
		});
		const filePath = "C:/Users/xiao/Desktop/SnowShot_Video_2026-12-08_09-51-39.mp4";
		const text = `@${filePath} 现在出现一个问题\n1. 检查会话执行过程`;
		const message = createConversationUserMessage({
			id: "user-edit-1",
			entryId: "entry-edit-1",
			text,
			attachments: [{ kind: "file", path: filePath }],
		});

		const { result } = renderHook(() =>
			useUserMessageEditAction({
				message,
				isLastUserMessage: true,
				enabled: true,
			}),
		);
		act(() => result.current.onEdit());

		await waitFor(() => expect(store.get(atoms.inputValueAtom)).toBe(text));
		expect(store.get(atoms.inputSegmentsAtom)).toEqual([
			{ kind: "file", path: filePath },
			{ kind: "text", text: " 现在出现一个问题\n1. 检查会话执行过程" },
		]);
	});
});
