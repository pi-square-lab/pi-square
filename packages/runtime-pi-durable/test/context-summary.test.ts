import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openQueue } from "./queue-fixture.js";

it("临时摘要不进入 Inbox 或历史，取消丢弃迟到结果且可以继续发送", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-square-summary-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	let cancel: AbortController | undefined;
	const { session, host, calls } = await openQueue(directory, { summarize: () => cancel?.abort() });
	onTestFinished(() => host.close());
	const records = [{ type: "context", content: "private notes", modelVisible: true }];
	await session.prompt({ text: "first", messageId: "first" });
	const before = session.readMessages();
	await expect(session.summarizeContext({ records: [{ ...records[0], modelVisible: false }] })).rejects.toThrow(
		"model-visible",
	);
	await expect(session.summarizeContext({ records })).resolves.toEqual({ summary: "summary", tokensBefore: 10 });
	cancel = new AbortController();
	await expect(session.summarizeContext({ records, signal: cancel.signal })).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(session.readMessages()).toEqual(before);
	await expect(session.prompt({ text: "next", messageId: "next" })).resolves.toMatchObject({ status: "completed" });
	expect(calls).toHaveLength(2);
	expect(JSON.stringify(session.readMessages())).not.toContain("private notes");
});
