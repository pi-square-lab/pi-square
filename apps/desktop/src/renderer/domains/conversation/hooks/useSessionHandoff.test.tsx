// @vitest-environment jsdom
import { ConversationHeaderActions } from "@domains/header-actions/ConversationHeaderActions";
import { headerActionLayoutAtom } from "@domains/header-actions/layout-store";
import { ConfirmDialog } from "@shared/components/ui/confirm-dialog";
import {
	activeInputDraftKeyAtom,
	activeSessionAtom,
	activeSessionStreamingAtom,
	adoptExistingSessionInputDraft,
	applySessionInputDraft,
	attachedImagesAtom,
	backgroundTasksBySessionAtom,
	confirmDialogAtom,
	inputSegmentsAtom,
	inputValueAtom,
	isCompactingAtom,
	loadSessionInputDraft,
	mentionedFilesAtom,
	openSessionFnRef,
	pendingSessionOpenAtom,
	persistSessionInputDraft,
	recalledModelAtom,
	sessionInputDraftMapAtom,
} from "@shared/store/atoms";
import { messageQueueBySessionAtom } from "@shared/store/message-queue-atoms";
import { dismissToast, toastsAtom } from "@shared/store/toast-atoms";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InputEditor } from "../components/input-bar/editor/InputEditor";
import { bumpOpenSessionToken } from "../services/chat-service";
import { useSessionHandoff } from "./useSessionHandoff";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const store = getDefaultStore();
const source = {
	cwd: "/work",
	runtimeId: "old",
	sessionPath: "/sessions/old.conversation.jsonl",
	handoffAvailable: true,
} as const;
const text = "对话摘录\n用户： @/work/a.txt @skill:review /plan\n";
const target = { cwd: source.cwd, sessionPath: "/sessions/new.pi/session.sqlite", text };
const title = "chatView.handoff.title";
const action = () => screen.getByRole("button", { name: title }) as HTMLButtonElement;

function Header() {
	const handoff = useSessionHandoff();
	return (
		<>
			<ConversationHeaderActions builtins={handoff ? [handoff] : []} pinned={null} />
			<ConfirmDialog />
		</>
	);
}

beforeEach(() => {
	store.set(headerActionLayoutAtom, { top: ["builtin:handoff"], tray: [] });
	store.set(activeSessionAtom, source);
	adoptExistingSessionInputDraft(source.sessionPath);
});

afterEach(() => {
	cleanup();
	store.set(activeSessionAtom, null);
	store.set(activeSessionStreamingAtom, false);
	store.set(pendingSessionOpenAtom, null);
	store.set(isCompactingAtom, false);
	store.set(backgroundTasksBySessionAtom, new Map());
	store.set(messageQueueBySessionAtom, new Map());
	store.set(confirmDialogAtom, null);
	store.set(activeInputDraftKeyAtom, null);
	store.set(sessionInputDraftMapAtom, {});
	store.set(headerActionLayoutAtom, null);
	for (const toast of store.get(toastsAtom)) dismissToast(toast.id);
	openSessionFnRef.current = null;
	vi.unstubAllGlobals();
});

function setup() {
	const starts: string[] = [];
	const opened: unknown[] = [];
	let resolve!: (value: typeof target) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<typeof target>((accept, fail) => {
		resolve = accept;
		reject = fail;
	});
	const outcome = { resolve, reject, promise };
	vi.stubGlobal("tengen", {
		session: {
			createHandoff: (id: string) => {
				starts.push(id);
				return outcome.promise;
			},
		},
	});
	openSessionFnRef.current = async (cwd, path, mode) => {
		opened.push({ cwd, path, mode });
		adoptExistingSessionInputDraft(path!);
	};
	const user = userEvent.setup();
	const view = render(<Header />);
	return { starts, opened, outcome, user, view };
}

it("仅获准且空闲的当前会话可操作，取消不新建", async () => {
	const { user, starts } = setup();
	act(() => store.set(activeSessionAtom, { ...source, handoffAvailable: undefined }));
	expect(screen.queryByRole("button", { name: title })).toBeNull();
	act(() => {
		store.set(activeSessionAtom, source);
		store.set(activeSessionStreamingAtom, true);
	});
	expect(action().disabled).toBe(true);
	act(() => {
		store.set(activeSessionStreamingAtom, false);
		store.set(
			messageQueueBySessionAtom,
			new Map([[source.runtimeId, [{ id: "q", displayText: "pending", kind: "message", behavior: "followUp" }]]]),
		);
	});
	expect(action().disabled).toBe(true);
	act(() => {
		store.set(messageQueueBySessionAtom, new Map());
		store.set(pendingSessionOpenAtom, { ...source, interactionId: "other" });
	});
	expect(action().disabled).toBe(true);
	act(() => {
		store.set(pendingSessionOpenAtom, null);
		const job = {
			id: "job", command: "test", cwd: source.cwd, status: "running" as const,
			outputFile: "", exitCode: undefined, startedAt: 1, tail: "",
		};
		store.set(backgroundTasksBySessionAtom, new Map([[source.runtimeId, [job]]]));
	});
	expect(action().disabled).toBe(true);
	act(() => store.set(backgroundTasksBySessionAtom, new Map()));
	await user.click(action());
	const cancelled = store.get(confirmDialogAtom)!;
	await user.click(screen.getByText("chatView.handoff.cancel"));
	await act(async () => cancelled.onConfirm(false));
	expect(starts).toEqual([]);
	expect(store.get(confirmDialogAtom)).toBeNull();
});

it("确认后只新建一次，按新路径打开可编辑纯文本，保留旧草稿和独立新会话草稿", async () => {
	const { user, starts, opened, outcome } = setup();
	persistSessionInputDraft("new:/work", { text: "独立草稿", appshot: null });
	applySessionInputDraft({
		text,
		appshot: null,
		attachedImages: [{ id: "image", name: "a.png", data: "data", mimeType: "image/png" }],
		recalledModel: { modelKey: "old/model" },
	});
	render(
		<InputEditor editable ariaLabel="输入" onContextMenu={() => {}} onEnter={() => false} onFocusChange={() => {}} />,
	);
	await screen.findByTitle("/work/a.txt");
	await user.click(action());
	expect(screen.getByText("chatView.handoff.confirmBody")).toBeTruthy();
	expect(starts).toEqual([]);
	const confirm = store.get(confirmDialogAtom)!;
	await user.click(screen.getByText("chatView.handoff.confirm"));
	await act(async () => { confirm.onConfirm(false); });
	expect(action().disabled).toBe(true);
	await waitFor(() => expect(starts).toEqual([source.runtimeId]));
	expect(opened).toEqual([]);
	await act(async () => outcome.resolve(target));
	expect(opened).toEqual([{ cwd: source.cwd, path: target.sessionPath, mode: "sandbox" }]);
	expect(store.get(activeInputDraftKeyAtom)).toBe(target.sessionPath);
	expect(store.get(inputValueAtom)).toBe(text);
	expect(store.get(inputSegmentsAtom)).toEqual([{ kind: "text", text }]);
	expect(store.get(mentionedFilesAtom)).toEqual([]);
	expect(store.get(attachedImagesAtom)).toEqual([]);
	expect(store.get(recalledModelAtom)).toBeUndefined();
	expect(loadSessionInputDraft(source.sessionPath)).toMatchObject({
		text,
		attachedImages: [{ id: "image" }],
		recalledModel: { modelKey: "old/model" },
	});
	expect(loadSessionInputDraft("new:/work").text).toBe("独立草稿");
	expect(screen.queryByTitle("/work/a.txt")).toBeNull();
	expect(screen.getByRole("textbox").textContent).toContain("@/work/a.txt @skill:review /plan");
});

it.each(["切走再重开", "输入变化", "卸载", "开始压缩"])("%s 后忽略迟到回执", async (change) => {
	const { user, view, starts, outcome, opened } = setup();
	await user.click(action());
	await user.click(screen.getByText("chatView.handoff.confirm"));
	await waitFor(() => expect(starts).toEqual([source.runtimeId]));
	act(() => {
		if (change === "切走再重开") bumpOpenSessionToken();
		if (change === "输入变化") store.set(inputValueAtom, "新输入");
		if (change === "卸载") view.unmount();
		if (change === "开始压缩") store.set(isCompactingAtom, true);
	});
	await act(async () => outcome.resolve(target));
	expect(opened).toEqual([]);
	expect(store.get(sessionInputDraftMapAtom)[target.sessionPath]).toBeUndefined();
	expect(store.get(inputValueAtom)).toBe(change === "输入变化" ? "新输入" : "");
});

it("过期确认不调用；主进程拒绝时保留原输入并可重试", async () => {
	const { user, starts, outcome } = setup();
	store.set(inputValueAtom, "草稿");
	await user.click(action());
	act(() => store.set(activeSessionStreamingAtom, true));
	await user.click(screen.getByText("chatView.handoff.confirm"));
	expect(starts).toEqual([]);
	act(() => store.set(activeSessionStreamingAtom, false));
	await user.click(action());
	await user.click(screen.getByText("chatView.handoff.confirm"));
	await waitFor(() => expect(starts).toEqual([source.runtimeId]));
	await act(async () => outcome.reject(new Error("rejected")));
	expect(store.get(toastsAtom)).toMatchObject([{ variant: "error", message: "chatView.handoff.failed" }]);
	expect(action().disabled).toBe(false);
	expect(store.get(inputValueAtom)).toBe("草稿");
});
