import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { HistoryEntry, RuntimeHost } from "@tengen/runtime-core";
import type { DesktopSessionAttachmentSnapshot } from "../../preload/api-types/session.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import type { SessionHistoryViewer } from "./session-history-viewer.js";

/** 只为当前窗口最近一次交互式打开保留预览；只读查看器不占用这个位置。 */
export class HistoryPreview {
	private generation = 0;
	private pending?: { id: string; history: HistoryEntry[] };
	private expiry?: NodeJS.Timeout;

	clear(): void {
		this.generation++;
		this.pending = undefined;
		clearTimeout(this.expiry);
	}

	async openSession(
		runtime: RuntimeHost | Partial<Pick<DesktopRuntimeHost, "readManagedPreview">>,
		viewer: Pick<SessionHistoryViewer, "open">,
		path: string,
	): Promise<{ history: HistoryEntry[]; previewId?: string }> {
		if (path.toLowerCase().endsWith(".jsonl")) return this.open(() => viewer.open(path, "preview"));
		this.clear();
		const generation = this.generation;
		if (!("readManagedPreview" in runtime) || !runtime.readManagedPreview)
			throw new Error("Unverified session preview");
		const history: HistoryEntry[] = await runtime.readManagedPreview(path);
		if (generation !== this.generation) throw new Error("Session preview expired");
		// 尾页不是从第零条开始的前缀。订阅附着时必须用完整快照替换它。
		return { history };
	}

	async open(
		read: () => Promise<{ history: HistoryEntry[] }>,
	): Promise<{ history: HistoryEntry[]; previewId?: string }> {
		this.clear();
		const generation = this.generation;
		const snapshot = await read();
		if (generation !== this.generation || !snapshot.history.length) return snapshot;
		const id = randomUUID();
		this.pending = { id, history: snapshot.history };
		this.expiry = setTimeout(() => this.clear(), 30_000);
		this.expiry.unref();
		return { ...snapshot, previewId: id };
	}

	/** 订阅与快照已原子取得。仅裁剪传输内容，不再读可变化的 Runtime 状态。 */
	async reconcile(previewId: unknown, history: HistoryEntry[]): Promise<DesktopSessionAttachmentSnapshot> {
		const preview = this.pending;
		if (!preview || previewId !== preview.id) return { history };
		this.clear();
		let deadline = performance.now() + 4;
		let count = 0;
		const limit = Math.min(preview.history.length, history.length);
		while (count < limit && isDeepStrictEqual(preview.history[count], history[count])) {
			count++;
			if (performance.now() >= deadline) {
				await setImmediate();
				deadline = performance.now() + 4;
			}
		}
		return count ? { history: history.slice(count), reusePrefix: { previewId: preview.id, count } } : { history };
	}
}
