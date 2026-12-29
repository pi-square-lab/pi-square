import type { DurableHistoryWindow } from "@pi-square/runtime-pi-durable/offline";
import { expect, it } from "vitest";
import { directoryPage } from "../src/durable/durable-directory.js";

function windowOf(count: number, bytes: number): DurableHistoryWindow {
	const entry = { type: "message" as const, message: { role: "user" as const, content: "", timestamp: 0 } };
	const textBytes = bytes - Buffer.byteLength(JSON.stringify(entry));
	entry.message.content = "文".repeat(Math.floor(textBytes / 3)) + "x".repeat(textBytes % 3);
	return { entries: Array(count).fill(entry), deferred: [], revision: 1, total: count, attachments: {} };
}

it("目录线程按 UTF-8 预算只交付连续页，不重复传附件或接受延后行", () => {
	const exact = windowOf(12, 256 * 1024);
	expect(directoryPage(exact)).toEqual({ entries: exact.entries, deferred: [], revision: 1, total: 12 });
	expect(() => directoryPage(windowOf(1, 256 * 1024 + 1))).toThrow(/oversized/);
	expect(() => directoryPage(windowOf(13, 256 * 1024))).toThrow(/oversized/);
	expect(() => directoryPage({ ...exact, deferred: [{ offset: 1, entryId: "large", bytes: 300000 }] })).toThrow(
		/Incomplete/,
	);
});
