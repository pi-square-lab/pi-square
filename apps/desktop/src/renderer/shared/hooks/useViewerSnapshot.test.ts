// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionViewerSnapshot } from "../../../shared/history-window";
import { useViewerSnapshot } from "./useViewerSnapshot";

vi.mock("@shared/i18n", () => ({ i18n: { t: (key: string) => key } }));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const content: SessionViewerSnapshot = {
	history: [{ type: "message", message: { role: "user", content: "private", timestamp: 1 } }],
};

it("受管查看先绘制再订阅，撤权后不接受迟到首读或旧推送，重试只显示新历史", async () => {
	const events: string[] = [];
	let push!: (value: SessionViewerSnapshot) => void;
	let finish!: (snapshot: SessionViewerSnapshot) => void;
	const first = new Promise<SessionViewerSnapshot>((resolve) => {
		finish = resolve;
	});
	const session = {
		async subscribeViewer(_path: string, listener: typeof push) {
			push = listener;
			events.push("subscribe");
			return () => events.push("dispose");
		},
		async openViewer() {
			events.push("open");
			return events.length === 2 ? first : { history: [] };
		},
	};
	vi.stubGlobal("piSquare", { session });
	const { result, unmount } = renderHook(() => useViewerSnapshot("session.sqlite"));
	expect(result.current.loading).toBe(true);
	expect(events).toEqual([]);
	await waitFor(() => expect(events).toEqual(["subscribe", "open"]));
	const old = push;
	act(() => old(content));
	expect(result.current.snapshot).toEqual(content);
	act(() => old({ history: [], unavailable: true }));
	await act(async () => {
		finish(content);
		old(content);
	});
	expect(result.current.snapshot).toBeUndefined();
	expect(result.current.error).toBe("chat:sessionViewer.error.unavailable");
	expect(events).toEqual(["subscribe", "open", "dispose"]);
	act(() => result.current.retry());
	await waitFor(() => expect(result.current.snapshot).toEqual({ history: [] }));
	act(() => old(content));
	expect(result.current.snapshot).toEqual({ history: [] });
	expect(result.current.error).toBeNull();
	unmount();
	expect(events).toEqual(["subscribe", "open", "dispose", "subscribe", "open", "dispose"]);
});

it.each(["更新", "撤权"])("查看器翻页期间%s，旧页不得覆盖或拼入新快照", async (change) => {
	let push!: (snapshot: SessionViewerSnapshot) => void;
	let finish!: (snapshot: SessionViewerSnapshot) => void;
	const pending = new Promise<SessionViewerSnapshot>((resolve) => {
		finish = resolve;
	});
	const reads: string[] = [];
	async function openViewer(path: string, mode?: { before: string }) {
		reads.push(`${path}:${mode?.before ?? "latest"}`);
		return mode ? pending : { ...content, before: "tail" };
	}
	vi.stubGlobal("piSquare", {
		session: {
			openViewer,
			async subscribeViewer(_path: string, notify: typeof push) {
				push = notify;
				return () => undefined;
			},
		},
	});
	const { result } = renderHook(() => useViewerSnapshot("session.sqlite", "paged"));
	await waitFor(() => expect(result.current.snapshot?.before).toBe("tail"));
	expect(reads).toEqual(["session.sqlite:latest"]);
	act(() => {
		result.current.loadOlder();
		result.current.loadOlder();
	});
	await waitFor(() => expect(reads).toEqual(["session.sqlite:latest", "session.sqlite:tail"]));
	expect(result.current.paging).toBe(true);
	act(() => push(change === "撤权" ? { history: [], unavailable: true } : { history: [] }));
	await act(async () => finish(content));
	expect(result.current.snapshot).toEqual(change === "撤权" ? undefined : { history: [] });
	expect(result.current.paging).toBe(false);
});

it("订阅回执前收到撤权通知，不再请求首读", async () => {
	const active = new Set<string>();
	const reads: string[] = [];
	vi.stubGlobal("piSquare", {
		session: {
			async openViewer(path: string) {
				reads.push(path);
				return content;
			},
			async subscribeViewer(path: string, push: (value: SessionViewerSnapshot) => void) {
				active.add(path);
				push({ history: [], unavailable: true });
				return () => active.delete(path);
			},
		},
	});
	const { result } = renderHook(() => useViewerSnapshot("session.sqlite"));
	await waitFor(() => expect(result.current.error).toBe("chat:sessionViewer.error.unavailable"));
	expect(reads).toEqual([]);
	expect(active.size).toBe(0);
	expect(result.current.snapshot).toBeUndefined();
});
