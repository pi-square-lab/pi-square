import type { HistoryEntry } from "@pi-square/runtime-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { emitConversationListChanged } from "./conversation-list-events.js";
import { DesktopSessionViewer } from "./desktop-session-viewer.js";
import { HistoryPreview } from "./history-preview.js";

const path = "session.sqlite";
const history: HistoryEntry[] = [
	{ type: "message", entryId: "e", message: { role: "user", content: "private", timestamp: 1 } },
];
const withdrawn = { history: [], unavailable: true };
afterEach(() => vi.useRealTimers());

function setup() {
	vi.useFakeTimers();
	const errors: unknown[] = [];
	const updates: unknown[] = [];
	const onError = (error: unknown) => errors.push(error);
	const lease = new AbortController();
	const lookups: string[] = [];
	const claims = new Set<() => void>();
	let team = false;
	let id = "family";
	let cursor: string | undefined;
	const access = {
		onTeamClaim(_path: string, listener: () => void) {
			claims.add(listener);
			return () => {
				claims.delete(listener);
			};
		},
		async resolveSessionAccess(cwd: string, file: string, expected?: string) {
			if (team || cwd !== "project" || file !== path || id !== expected) return;
			return { readHistory: true, resume: false, rename: false, delete: false };
		},
	};
	const read = vi.fn(async () => history);
	const runtime = {
		managedHistorySignal: () => lease.signal,
		async resolveManagedSession(target: string) {
			lookups.push(target);
			return {
				id,
				path,
				cwd: "project",
				agentId: "a",
				firstMessage: "",
				modifiedAt: 1,
				familyId: id,
				familyPath: path,
			};
		},
		async readDesktopHistoryPage(_path: string, { before }: { before?: string }) {
			const entries = await read();
			return { entries, revision: 1, total: entries.length, before: before ? undefined : cursor };
		},
		readManagedPreview: read,
		onRunningChanged: () => () => undefined,
		getSessionPath: () => undefined,
		subscribe: () => {
			throw new Error("Offline session");
		},
	};
	const viewer = new DesktopSessionViewer(runtime, access, onError);
	onTestFinished(() => viewer.reset());
	const subscribe = (file = path) => viewer.subscribe(file, (_, update) => updates.push(update));
	return {
		viewer,
		read,
		lookups,
		lease,
		errors,
		updates,
		subscribe,
		claims,
		change: () => emitConversationListChanged({ sessionPath: path, cwd: "project" }),
		page() {
			cursor = "original-cursor";
		},
		rebind() {
			id = "replacement";
		},
		claim() {
			team = true;
			for (const notify of [...claims]) notify();
		},
	};
}

it.each(["legacy.jsonl", "native.conversation.jsonl"])(
	"%s 在订阅、打开和预览前拒绝，不发送读请求或监听文件",
	async (file) => {
		const f = setup();
		await expect(f.subscribe(file)).rejects.toThrow();
		await expect(f.viewer.open(file)).rejects.toThrow();
		await expect(f.viewer.open(file, new HistoryPreview())).rejects.toThrow();
		expect(f.lookups).toEqual([]);
		expect(f.claims.size).toBe(0);
	},
);
it("只接受同窗口同路径签发的前页游标，重置与撤权立即失效", async () => {
	const f = setup();
	f.page();
	await expect(f.viewer.open(path, undefined, "forged")).rejects.toThrow(/retired/);
	expect(f.lookups).toEqual([]);
	const first = await f.viewer.open(path);
	expect(first).toMatchObject({ before: "original-cursor", history });
	await expect(f.viewer.open("other", undefined, "original-cursor")).rejects.toThrow(/retired/);
	expect(await f.viewer.open(path, undefined, "original-cursor")).toEqual({ history });
	f.viewer.reset();
	await expect(f.viewer.open(path, undefined, "original-cursor")).rejects.toThrow(/retired/);
	await f.viewer.open(path);
	f.lease.abort();
	await expect(f.viewer.open(path, undefined, "original-cursor")).rejects.toThrow(/retired/);
});

it("Team 接管立即清空受管订阅并释放监听", async () => {
	const f = setup();
	await f.subscribe();
	f.claim();
	expect(f.updates).toEqual([withdrawn]);
	expect(f.claims.size).toBe(0);
});
it.each(["reset", "rebind", "claim"] as const)("受管首读期间 %s 不交付迟到内容", async (action) => {
	const f = setup();
	let finish!: () => void;
	f.read.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(history);
			}),
	);
	const pending = f.viewer.open(path);
	await vi.advanceTimersByTimeAsync(0);
	if (action === "reset") f.viewer.reset();
	else f[action]();
	finish();
	await expect(pending).rejects.toThrow();
	expect(f.claims.size).toBe(0);
	expect(f.lookups).toEqual([path]);
});

it("受管查看器支持预览、读取及追踪，预览不复用为全量前缀", async () => {
	const f = setup();
	const preview = new HistoryPreview();
	expect(await f.viewer.open(path, preview)).toEqual({ history });
	const key = await f.subscribe();
	expect(await f.viewer.open(path)).toEqual({ history });
	f.change();
	await vi.advanceTimersByTimeAsync(80);
	expect(f.updates).toEqual([{ history }]);
	f.viewer.unsubscribe(key);
	expect(f.claims.size).toBe(0);
});
it("受管订阅合并更新，退订后不交付在途或排队的结果", async () => {
	const f = setup();
	const key = await f.subscribe();
	const lateReads: string[] = [];
	f.read.mockImplementation(async () => {
		lateReads.push(path);
		return history;
	});
	let finish!: () => void;
	f.read.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(history);
			}),
	);
	f.change();
	f.change();
	await vi.advanceTimersByTimeAsync(80);
	f.change();
	f.viewer.unsubscribe(key);
	finish();
	await vi.advanceTimersByTimeAsync(160);
	expect(lateReads).toEqual([]);
	expect(f.claims.size).toBe(0);
	expect(f.updates).toEqual([]);
	expect(f.errors).toEqual([]);
});
