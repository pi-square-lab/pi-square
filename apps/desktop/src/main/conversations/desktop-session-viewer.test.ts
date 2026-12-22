import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import type { Worker } from "node:worker_threads";
import type { HistoryEntry } from "@tengen/runtime-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { emitConversationListChanged } from "./conversation-list-events.js";
import { DesktopSessionViewer } from "./desktop-session-viewer.js";
import { HistoryPreview } from "./history-preview.js";
import { SessionHistoryViewer } from "./session-history-viewer.js";

const path = "session.sqlite";
const history: HistoryEntry[] = [
	{ type: "message", entryId: "e", message: { role: "user", content: "private", timestamp: 1 } },
];
const withdrawn = { history: [], unavailable: true };
afterEach(() => vi.useRealTimers());

function setup() {
	vi.useFakeTimers();
	const watcher = new EventEmitter();
	const errors: unknown[] = [];
	const updates: unknown[] = [];
	const onError = (error: unknown) => errors.push(error);
	const requests: number[] = [];
	const thread = Object.assign(new EventEmitter(), {
		postMessage({ requestId }: { requestId: number }) {
			requests.push(requestId);
		},
		unref() {},
		async terminate() {
			return 0;
		},
	});
	const files = new SessionHistoryViewer(
		onError,
		() => thread as unknown as Worker,
		(_path, changed) => {
			watcher.on("change", changed);
			return Object.assign(watcher, { close: () => watcher.removeAllListeners() }) as unknown as FSWatcher;
		},
	);
	const claims = new Set<() => void>();
	let team = false;
	let id = "family";
	const access = {
		async isUserSession() {
			return !team;
		},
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
		async resolveManagedSession() {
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
		readDesktopHistory: read,
		readManagedPreview: read,
		onRunningChanged: () => () => undefined,
		getSessionPath: () => undefined,
		subscribe: () => {
			throw new Error("Offline session");
		},
	};
	const viewer = new DesktopSessionViewer(runtime, access, files, onError);
	onTestFinished(() => viewer.reset());
	const subscribe = (file = path) => viewer.subscribe(file, (_, update) => updates.push(update));
	return {
		viewer,
		read,
		watcher,
		requests,
		errors,
		updates,
		subscribe,
		claims,
		change: () => emitConversationListChanged({ sessionPath: path, cwd: "project" }),
		rebind() {
			id = "replacement";
		},
		claim() {
			team = true;
			for (const notify of [...claims]) notify();
		},
		reply() {
			thread.emit("message", { requestId: requests.at(-1), history, revision: "1" });
		},
	};
}

it.each(["legacy.jsonl", "native.conversation.jsonl"])(
	"%s 读取中转交 Team 时取消旧订阅并拒绝重新打开",
	async (file) => {
		const f = setup();
		await f.subscribe(file);
		const pending = f.viewer.open(file);
		await vi.advanceTimersByTimeAsync(0);
		expect(f.requests).toHaveLength(1);
		f.claim();
		f.reply();
		await expect(pending).rejects.toThrow();
		expect(f.updates).toEqual([withdrawn]);
		expect(f.watcher.listenerCount("change")).toBe(0);
		await expect(f.viewer.open(file, new HistoryPreview())).rejects.toThrow();
		await expect(f.subscribe(file)).rejects.toThrow();
		expect(f.requests).toHaveLength(1);
	},
);

it("文件监听失败时终止旧快照并释放监听", async () => {
	const f = setup();
	await f.subscribe("child.jsonl");
	const error = new Error("watch failed");
	f.watcher.emit("error", error);
	expect(f.updates).toEqual([withdrawn]);
	expect(f.errors).toEqual([error]);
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
	expect(f.requests).toEqual([]);
});

it("文件会话可正常预览、读取与追踪，普通查看不占交互预览凭据", async () => {
	const f = setup();
	const file = "child.jsonl";
	const preview = new HistoryPreview();
	const opening = f.viewer.open(file, preview);
	await vi.advanceTimersByTimeAsync(0);
	f.reply();
	const snapshot = await opening;
	const key = await f.subscribe(file);
	const full = f.viewer.open(file);
	await vi.advanceTimersByTimeAsync(0);
	f.reply();
	expect(await full).toEqual({ history });
	f.watcher.emit("change");
	await vi.advanceTimersByTimeAsync(80);
	f.reply();
	await vi.advanceTimersByTimeAsync(0);
	expect(f.updates).toEqual([{ history }]);
	const previewId = "previewId" in snapshot ? snapshot.previewId : undefined;
	expect(await preview.reconcile(previewId, history)).toEqual({ history: [], reusePrefix: { previewId, count: 1 } });
	f.viewer.unsubscribe(key);
	expect(f.claims.size).toBe(0);
	expect(f.watcher.listenerCount("change")).toBe(0);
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
