import type { RuntimeHost } from "@pi-square/runtime-core";
import { ipcMain } from "electron";

const CHANNELS = {
	QUEUE_STATE: "pi-square:session:queue-state",
	QUEUE_CONTEXT_COMPACTION: "pi-square:session:queue-context-compaction",
	QUEUE_REMOVE: "pi-square:session:queue-remove",
	QUEUE_RECALL: "pi-square:session:queue-recall",
	QUEUE_REORDER: "pi-square:session:queue-reorder",
	QUEUE_SEND_NOW: "pi-square:session:queue-send-now",
	QUEUE_RESUME: "pi-square:session:queue-resume",
	QUEUE_CLEAR: "pi-square:session:queue-clear",
} as const;

function assertNonEmptyString(value: unknown, fieldName: string): asserts value is string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid ${fieldName}`);
	}
}

type QueueRuntime = Pick<
	RuntimeHost,
	| "getQueueState"
	| "queueSessionContextCompactionAsync"
	| "removeQueuedMessageAsync"
	| "recallQueuedMessageAsync"
	| "reorderQueuedMessagesAsync"
	| "sendQueuedMessageNow"
	| "resumeQueue"
	| "clearQueueAsync"
>;

export function registerSessionQueueIpc(runtime: QueueRuntime): () => void {
	// 由 RuntimeHost 选择提交方式。即使 IPC 不返回内容，也必须等后端确认修改。
	ipcMain.handle(CHANNELS.QUEUE_STATE, async (_event, sessionId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		return runtime.getQueueState(sessionId);
	});
	ipcMain.handle(CHANNELS.QUEUE_CONTEXT_COMPACTION, async (_event, sessionId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		return runtime.queueSessionContextCompactionAsync(sessionId);
	});
	ipcMain.handle(CHANNELS.QUEUE_REMOVE, async (_event, sessionId: unknown, itemId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		assertNonEmptyString(itemId, "itemId");
		return runtime.removeQueuedMessageAsync(sessionId, itemId);
	});
	ipcMain.handle(CHANNELS.QUEUE_RECALL, async (_event, sessionId: unknown, itemId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		assertNonEmptyString(itemId, "itemId");
		return runtime.recallQueuedMessageAsync(sessionId, itemId);
	});
	ipcMain.handle(CHANNELS.QUEUE_REORDER, async (_event, sessionId: unknown, itemIds: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		if (!Array.isArray(itemIds) || itemIds.some((id) => typeof id !== "string" || id.length === 0)) {
			throw new Error("itemIds must be a non-empty-string array");
		}
		await runtime.reorderQueuedMessagesAsync(sessionId, itemIds as string[]);
	});
	ipcMain.handle(CHANNELS.QUEUE_SEND_NOW, async (_event, sessionId: unknown, itemId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		assertNonEmptyString(itemId, "itemId");
		return runtime.sendQueuedMessageNow(sessionId, itemId);
	});
	ipcMain.handle(CHANNELS.QUEUE_RESUME, async (_event, sessionId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		await runtime.resumeQueue(sessionId);
	});
	ipcMain.handle(CHANNELS.QUEUE_CLEAR, async (_event, sessionId: unknown) => {
		assertNonEmptyString(sessionId, "sessionId");
		await runtime.clearQueueAsync(sessionId);
	});

	return () => {
		for (const channel of Object.values(CHANNELS)) ipcMain.removeHandler(channel);
	};
}
