import type { RuntimeHostSession, SessionEvent } from "@pi-square/runtime-core";
import { expect, it } from "vitest";
import { CliPrintSessionAdapter } from "../src/print-session-adapter.js";

function fixture() {
	let listener: ((event: SessionEvent) => void) | undefined;
	const accepted: string[] = [];
	let closed = false;
	const session = {
		subscribe(handler: (event: SessionEvent) => void) {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		readDocument() {
			if (closed) throw new Error("Session closed");
			return { identity: { sessionId: "bound", cwd: "workspace", createdAt: 0 } };
		},
		async prompt(text: string) {
			accepted.push(text);
			return { status: "failed", error: { message: "unavailable" } };
		},
	} as unknown as RuntimeHostSession;
	const adapter = new CliPrintSessionAdapter({
		session,
		async dispose() {
			closed = true;
		},
	});
	return { adapter, accepted, emit: (event: SessionEvent) => listener?.(event) };
}

it("JSON Print 发布受管会话身份和已提交消息，不转发未授权的扩展内容", async () => {
	const { adapter, emit } = fixture();
	const events: unknown[] = [];
	const off = adapter.subscribe((frame) => events.push(frame));
	expect(adapter.readHeader()).toMatchObject({ id: "bound", type: "session", version: 3, cwd: "workspace" });
	const base = { schemaVersion: 1, sessionId: "bound", eventId: "1", timestamp: 1, source: "runtime-core" } as const;
	const message = { role: "user", content: "hello", timestamp: 1 } as const;
	emit({ ...base, type: "conversation.message.appended", message, messageId: "m", entryId: "e", turnId: "t" });
	emit({ ...base, type: "session.extension", extensionId: "untrusted", event: "private", payload: "untrusted" });
	off();
	emit({ ...base, type: "session.lifecycle", phase: "agent_end" });
	expect(events).toEqual([
		{ type: "message_start", message },
		{ type: "message_end", message },
	]);
	await adapter.dispose();
	expect(() => adapter.readHeader()).toThrow("Session closed");
});

it("图片在派发前拒绝，Worker 失败不能触发本地重试", async () => {
	const { adapter, accepted } = fixture();
	await expect(
		adapter.prompt("image", { images: [{ type: "image", mimeType: "image/png", data: "AA==" }] }),
	).rejects.toThrow(/text input/);
	expect(accepted).toEqual([]);
	await expect(adapter.prompt("text")).rejects.toThrow("unavailable");
	expect(accepted).toEqual(["text"]);
});
