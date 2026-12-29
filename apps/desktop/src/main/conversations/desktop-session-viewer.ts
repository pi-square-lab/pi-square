import { randomUUID } from "node:crypto";
import type { RuntimeHost } from "@pi-square/runtime-core";
import type { SessionViewerSnapshot } from "../../shared/history-window.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { onConversationListChanged } from "./conversation-list-events.js";
import type { DesktopConversationService } from "./desktop-conversation-service.js";
import type { HistoryPreview } from "./history-preview.js";
import { viewerRefresh } from "./viewer-refresh.js";

type Runtime = Pick<RuntimeHost, "getSessionPath" | "onRunningChanged" | "subscribe"> &
	Partial<
		Pick<
			DesktopRuntimeHost,
			"resolveManagedSession" | "managedHistorySignal" | "readManagedPreview" | "readDesktopHistory"
		>
	>;
type Access = Pick<DesktopConversationService, "resolveSessionAccess" | "onTeamClaim"> &
	Partial<Pick<DesktopConversationService, "readOnlyRecordsFor">>;
type Send = (id: string, snapshot: SessionViewerSnapshot) => void;

/** 只读查看不恢复会话、不创建写者，也不读取路径指向的文件。 */
export class DesktopSessionViewer {
	private readonly subscriptions = new Map<string, () => void>();
	private generation = 0;

	constructor(
		private readonly runtime: Runtime,
		private readonly conversations: Access,
		private readonly onError: (error: unknown) => void,
	) {}

	private async bind(path: string) {
		const generation = this.generation;
		if (path.toLowerCase().endsWith(".jsonl")) throw new Error("Unverified viewer identity");
		const records = this.conversations.readOnlyRecordsFor?.(path);
		const row = records ? await records.lookup(path) : await this.runtime.resolveManagedSession?.(path);
		if (!row?.id || !row.agentId || row.path !== path) throw new Error("Unverified viewer identity");
		const id = row.id;
		const lease = records?.signal ?? this.runtime.managedHistorySignal?.(id);
		if (!lease) throw new Error("Missing viewer lease");
		let retired = false;
		let invalidate: (() => void) | undefined;
		const unclaim = this.conversations.onTeamClaim(path, () => {
			retired = true;
			invalidate?.();
		});
		function release() {
			retired = true;
			if (invalidate) lease?.removeEventListener("abort", invalidate);
			unclaim?.();
		}
		const check = () => {
			if (retired || lease?.aborted || generation !== this.generation) throw new Error("Session viewer retired");
		};
		const authorize = async () => {
			check();
			const allowed = (await this.conversations.resolveSessionAccess(row.cwd, path, id))?.readHistory;
			check();
			if (!allowed) throw new Error("Session history unavailable");
		};
		function observe(listener: () => void) {
			check();
			invalidate = listener;
			lease?.addEventListener("abort", listener, { once: true });
		}
		return { id, check, authorize, release, observe, records };
	}

	private async read(path: string, preview: boolean) {
		const owner = await this.bind(path);
		try {
			await owner.authorize();
			owner.check();
			const snapshot = {
				history: owner.records
					? await owner.records.read(path, owner.id, preview)
					: await this.managedHistory(path, preview),
			};
			await owner.authorize();
			owner.check();
			return snapshot;
		} finally {
			owner.release();
		}
	}

	private async managedHistory(path: string, preview: boolean) {
		const history = preview
			? await this.runtime.readManagedPreview?.(path)
			: await this.runtime.readDesktopHistory?.(path);
		if (!history) throw new Error("Missing managed history reader");
		return history;
	}

	open(path: string, preview?: HistoryPreview) {
		if (!preview) return this.read(path, false);
		// 先占预览代次再查权；慢请求不能抢占之后发起的预览。
		return preview.openSession(
			{ readManagedPreview: async (source) => (await this.read(source, true)).history },
			path,
		);
	}

	async subscribe(path: string, send: Send) {
		const owner = await this.bind(path);
		const id = randomUUID();
		const retire = () => {
			if (!this.subscriptions.has(id)) return;
			this.unsubscribe(id);
			try {
				send(id, { history: [], unavailable: true });
			} catch (error) {
				this.onError(error);
			}
		};
		let stop: (() => void) | undefined;
		function close() {
			owner.release();
			stop?.();
		}
		try {
			await owner.authorize();
			owner.check();
			// 独立任务记录只读，订阅仅负责撤权清屏，不跟随同名窗口会话。
			if (!owner.records) {
				stop = this.follow(
					path,
					owner.id,
					owner.authorize,
					(snapshot) => {
						owner.check();
						send(id, snapshot);
					},
					retire,
				);
			}
			owner.observe(retire);
			this.subscriptions.set(id, close);
			return id;
		} catch (error) {
			close();
			throw error;
		}
	}

	private follow(
		path: string,
		id: string,
		authorize: () => Promise<void>,
		send: (snapshot: SessionViewerSnapshot) => void,
		retire: () => void,
	) {
		const { runtime } = this;
		const fail = (error: unknown) => {
			retire();
			this.onError(error);
		};
		const refresh = viewerRefresh(
			async () => {
				await authorize();
				const history = await this.managedHistory(path, false);
				await authorize();
				return { history };
			},
			send,
			fail,
		);
		let detach: (() => void) | undefined;
		// 同 ID 可在释放后重开。每次启动重新挂接，不用路径创建 Runtime 会话。
		function attach() {
			detach?.();
			detach = undefined;
			if (runtime.getSessionPath(id) !== path) return;
			detach = runtime.subscribe(id, (event) => {
				if (event.type === "conversation.message.appended" || event.type === "conversation.turn.completed")
					refresh.schedule();
			});
		}
		const off = runtime.onRunningChanged((source, running, sessionId) => {
			if (source !== path) return;
			if (sessionId && sessionId !== id) return retire();
			try {
				if (running) attach();
				refresh.schedule();
			} catch (error) {
				fail(error);
			}
		});
		const unlist = onConversationListChanged((event) => {
			if (event.sessionPath === path) refresh.schedule();
		});
		function close() {
			refresh.close();
			off();
			unlist();
			detach?.();
		}
		try {
			attach();
			return close;
		} catch (error) {
			close();
			throw error;
		}
	}

	unsubscribe(id: string) {
		const close = this.subscriptions.get(id);
		this.subscriptions.delete(id);
		close?.();
	}

	reset() {
		this.generation++;
		for (const id of this.subscriptions.keys()) this.unsubscribe(id);
	}
}
