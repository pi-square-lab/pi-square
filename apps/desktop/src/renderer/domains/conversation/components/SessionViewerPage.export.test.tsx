// @vitest-environment jsdom
import { i18n, initI18n } from "@shared/i18n";
import { activeSessionAtom, chatMessagesAtom, pageHeaderRightSlotAtom, pendingSessionOpenAtom } from "@shared/store/atoms";
import { createAssistantMessage } from "@pi-square/ai";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider, useAtomValue } from "jotai";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionViewerSnapshot } from "../../../../shared/history-window";
import { fullHistoryToChat } from "../services/chat-service";
import { bindConversationFeed, dispatchConversationFeed, nextConversationHistoryRevision } from "../services/conversation-feed-store";
import { ChatView } from "./ChatView";
import { SessionViewerPage } from "./SessionViewerPage";

const route = vi.hoisted(() => ({ path: "", navigate: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useParams: () => ({ path: encodeURIComponent(route.path) }),
	useNavigate: () => route.navigate,
	useSearch: () => ({}),
}));
vi.mock("@domains/activity-panel/components/ActivityPanel", () => ({
	ActivityPanel: () => null,
	CurrentScenarioActivityPanel: () => null,
}));
vi.mock("@domains/bottom-panel/components/BottomPanelHost", () => ({ BottomPanelHost: () => null }));
vi.mock("./input-bar/DefaultInputBarConnector", () => ({ DefaultInputBarConnector: () => null }));
vi.mock("../session-conversation/SessionConversation", () => ({ SessionConversation: () => null }));
vi.mock("../session-conversation/WorkflowFooterItems", () => ({ WorkflowFooterItems: () => null }));
vi.mock("./TranscriptConversation", () => ({ TranscriptConversation: () => null }));

const fonts = Object.getOwnPropertyDescriptor(document, "fonts");
afterEach(() => {
	cleanup();
	if (fonts) Object.defineProperty(document, "fonts", fonts);
	else Reflect.deleteProperty(document, "fonts");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function Header() {
	return useAtomValue(pageHeaderRightSlotAtom);
}

function snapshot(label: string, count = 1): SessionViewerSnapshot {
	const history: SessionViewerSnapshot["history"] = [];
	for (let n = 0; n < count; n++) {
		const reply = createAssistantMessage({ api: "openai-responses", provider: "test", model: "test" });
		reply.content.push({ type: "text", text: `${label} answer[${n}]` });
		history.push(
			{
				type: "message", entryId: `u${n}`, turnId: `t${n}`,
				message: { role: "user", content: [{ type: "text", text: `${label} question[${n}]` }], timestamp: n + 1 },
			},
			{ type: "message", entryId: `a${n}`, turnId: `t${n}`, message: reply },
		);
	}
	return { history };
}

const first = "/work/one.pi/session.sqlite";
function fixture(count = 1) {
	initI18n();
	route.path = first;
	const saved: string[] = [];
	const active = new Map<string, (value: SessionViewerSnapshot) => void>();
	let release!: () => void;
	const ready = new Promise<void>((resolve) => { release = resolve; });
	Object.defineProperty(document, "fonts", { configurable: true, value: { ready } });
	vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
	vi.stubGlobal("piSquare", {
		abilities: { listOpenMarketplaces: async () => ({ abilities: [] }) },
		skills: { list: async () => [] },
		window: { isAlwaysOnTop: async () => false },
		terminal: { capabilities: async () => ({ localPty: true }) },
		session: {
			async subscribeViewer(path: string, notify: (value: SessionViewerSnapshot) => void) {
				active.set(path, notify);
				return () => active.delete(path);
			},
			async openViewer(path: string) {
				return path === first ? snapshot("original", count) : snapshot("different");
			},
		},
		dialog: {
			async saveHtml(_name: string, html: string) {
				const doc = new DOMParser().parseFromString(html, "text/html");
				saved.push(doc.querySelector(".chat-export-document")?.textContent ?? "");
			},
		},
	});
	return { store: createStore(), saved, active, release };
}

async function viewer(count = 1) {
	const f = fixture(count);
	const page = () => <Provider store={f.store}><Header /><SessionViewerPage /></Provider>;
	const view = render(page());
	const button = () => screen.getByTitle<HTMLButtonElement>(i18n.t("chat:sessionViewer.exportButton.title"));
	const start = async () => {
		await waitFor(() => expect(button().disabled).toBe(false));
		await userEvent.click(button());
		expect(button().disabled).toBe(true);
	};
	await start();
	expect(f.saved).toEqual([]);
	return {
		...f, start, button, push: f.active.get(first)!,
		switchTo(path: string) {
			route.path = path;
			view.rerender(page());
		},
	};
}

function expectComplete(saved: string[]) {
	expect(saved).toHaveLength(1);
	expect(saved[0].match(/(?:original|later) (?:question|answer)\[\d+\]/g)).toEqual(
		Array.from({ length: 21 }, (_, i) => [`original question[${i}]`, `original answer[${i}]`]).flat(),
	);
}

it.each(["翻页", "导出"])("受管查看器按需%s，保存内容包含最早一页且顺序正确", async (mode) => {
	const { store, saved, release } = fixture();
	const full = snapshot("original", 21);
	vi.spyOn(window.piSquare.session, "openViewer").mockImplementation(async (path, request) => {
		expect(path).toBe(first);
		if (!request) return { history: full.history.slice(-2), before: "older" };
		expect(request).toEqual({ before: "older" });
		return { history: full.history.slice(0, -2) };
	});
	render(<Provider store={store}><Header /><SessionViewerPage /></Provider>);
	const older = await screen.findByRole("button", { name: i18n.t("chat:sessionViewer.loadOlder") });
	expect(older.hasAttribute("disabled")).toBe(false);
	if (mode === "翻页") {
		await userEvent.click(older);
		await waitFor(() => expect(older.isConnected).toBe(false));
	}
	await userEvent.click(screen.getByTitle(i18n.t("chat:sessionViewer.exportButton.title")));
	await waitFor(() => expect(older.isConnected).toBe(false));
	expect(saved).toEqual([]);
	await act(async () => release());
	await waitFor(() => expect(saved).toHaveLength(1));
	expectComplete(saved);
});

it("导出等待旧页时切换为更新快照，不导出另一修订的正文", async () => {
	const { store, saved, active, release } = fixture();
	let finish!: (value: SessionViewerSnapshot) => void;
	const pending = new Promise<SessionViewerSnapshot>((resolve) => { finish = resolve; });
	let started = false;
	vi.spyOn(window.piSquare.session, "openViewer").mockImplementation(async (_path, request) => {
		if (!request) return { ...snapshot("initial"), before: "old" };
		started = true;
		return pending;
	});
	render(<Provider store={store}><Header /><SessionViewerPage /></Provider>);
	await screen.findByRole("button", { name: i18n.t("chat:sessionViewer.loadOlder") });
	const button = screen.getByTitle<HTMLButtonElement>(i18n.t("chat:sessionViewer.exportButton.title"));
	await userEvent.click(button);
	await waitFor(() => expect(started).toBe(true));
	act(() => active.get(first)?.(snapshot("changed")));
	await act(async () => { finish(snapshot("older")); release(); });
	await waitFor(() => expect(button.disabled).toBe(false));
	expect(saved).toEqual([]);
});

it("导出点击时全部 42 条消息，等待绘制时刷新只读历史不改变文档", async () => {
	const f = await viewer(21);
	act(() => f.push(snapshot("later")));
	await act(async () => f.release());
	await waitFor(() => expect(f.saved).toHaveLength(1));
	expectComplete(f.saved);
});

it.each([false, true])("切换同名受管会话不继承待导出请求，撤权=%s", async (revoked) => {
	const f = await viewer();
	if (revoked) act(() => f.push({ history: [], unavailable: true }));
	const next = "/work/two.pi/session.sqlite";
	f.switchTo(next);
	await waitFor(() => expect([...f.active.keys()]).toEqual([next]));
	act(() => f.push(snapshot("late")));
	await act(async () => f.release());
	await waitFor(() => expect(f.button().disabled).toBe(false));
	expect(f.saved).toEqual([]);
	await f.start();
	await waitFor(() => expect(f.button().disabled).toBe(false));
	expect(f.saved).toEqual([expect.stringMatching(/different question\[0\][\s\S]*different answer\[0\]/)]);
});

it.each(["managed", "import", "replace"])("交互导出等待完整历史，不恢复过期的预览或分支：%s", async (mode) => {
	const { store, saved, release } = fixture();
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1024);
	const items = fullHistoryToChat(snapshot("original", 21).history);
	const sessionPath = mode === "import" ? "/work/legacy.jsonl" : first;
	const canonical = mode === "import" ? "/work/current.conversation.jsonl" : first;
	store.set(pendingSessionOpenAtom, { cwd: "/work", sessionPath, interactionId: "open" });
	dispatchConversationFeed({ type: "history.loaded", items: items.slice(2), revision: nextConversationHistoryRevision() }, store);
	const noop = async () => {};
	render(<Provider store={store}><Header /><ChatView onSend={noop} onAbort={noop} onSendQueued={noop} /></Provider>);
	const button = await screen.findByRole("button", { name: i18n.t("chat:chatView.exportButton.title") });
	if (mode !== "replace") await userEvent.click(button);
	const revision = nextConversationHistoryRevision();
	act(() => {
		bindConversationFeed("rt", store);
		store.set(activeSessionAtom, { cwd: "/work", sessionPath: canonical, runtimeId: "rt" });
		store.set(pendingSessionOpenAtom, null);
	});
	expect(screen.queryByText("original question[1]")).toBeNull();
	if (mode === "replace") {
		const replacement = fullHistoryToChat(snapshot("later").history);
		act(() => dispatchConversationFeed({
			type: "feed.replaced", items: replacement, revision: nextConversationHistoryRevision(),
		}, store));
		await userEvent.click(await screen.findByRole("button", { name: i18n.t("chat:chatView.exportButton.title") }));
	}
	act(() => dispatchConversationFeed({ type: "feed.attached", runtimeId: "rt", items, revision }, store));
	if (mode === "replace") {
		expect(store.get(chatMessagesAtom).map((item) => item.id)).toHaveLength(2);
		await act(async () => release());
		await waitFor(() => expect(saved).toHaveLength(1));
		expect(saved[0]).not.toContain("original");
		expect(saved[0]).toMatch(/later question\[0\][\s\S]*later answer\[0\]/);
		return;
	}
	await screen.findByText("original question[0]");
	act(() => dispatchConversationFeed({
		type: "history.loaded", items: fullHistoryToChat(snapshot("later").history), revision: nextConversationHistoryRevision(),
	}, store));
	await act(async () => release());
	await waitFor(() => expect(saved).toHaveLength(1));
	expectComplete(saved);
});
