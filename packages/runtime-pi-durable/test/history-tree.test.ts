import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EntryId } from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { planHistory } from "../src/history-tree.js";
import { readBoundDurableHistoryWindow, readDurableHistory, readDurableHistoryWindow } from "../src/index.js";
import { openQueue, sessionId } from "./queue-fixture.js";

async function fixture(withAttachments = false) {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/history");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "tree-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const frames: string[] = [],
		summaries: string[] = [];
	async function open(path?: string) {
		const { session, host } = await openQueue(
			directory,
			{
				historyTree: true,
				frames,
				summaries,
				inputRequestPreparer: withAttachments
					? {
							async prepare(request) {
								return {
									action: "continue",
									input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
								};
							},
						}
					: undefined,
			},
			path,
		);
		onTestFinished(() => host.close());
		return session;
	}
	return { directory, open, frames, summaries };
}

it("编辑早期提问另开同级分支，原支可切回；重开、分页和后续模型不串线", async () => {
	const { directory, open, frames } = await fixture();
	const session = await open();
	const path = session.sessionPath!;
	await session.prompt("shared-start");
	await session.prompt("original-question");
	const old = session.readDocument().entries.at(-2)!.id;
	await session.prompt("old-child");
	expect(session.readState().messageCount).toBe(6);
	const tip = session.readDocument().activeLeafId;
	await expect(session.navigateForEdit(old)).resolves.toEqual({ text: "original-question", cancelled: false });
	expect(session.readState().messageCount).toBe(2);
	await session.prompt("replacement-question");
	expect(session.readState().messageCount).toBe(4);
	const next = session.readDocument().entries.at(-2)!.id;
	expect(frames.at(-1)).toContain("shared-start");
	expect(frames.at(-1)).not.toContain("original-question");
	await expect(session.switchBranch(old)).resolves.toEqual({ leafId: tip });
	expect(session.readState().messageCount).toBe(6);
	await session.prompt("original-again");
	expect(frames.at(-1)).toContain("old-child");
	expect(frames.at(-1)).not.toContain("replacement-question");
	await session.switchBranch(next);
	const history = session.readHistory();
	expect(JSON.stringify(history)).not.toContain("old-child");
	await session.dispose();
	expect(await readDurableHistory(directory, sessionId, path)).toEqual(history);
	expect((await readDurableHistoryWindow(directory, sessionId, path)).entries).toEqual(history);
	await expect(openQueue(directory, {}, path)).rejects.toThrow();
	const restored = await open(path);
	expect(restored.readHistory()).toEqual(history);
	expect(restored.readState().messageCount).toBe(4);
	expect(frames).toHaveLength(5);
	await restored.prompt("after-reopen");
	expect(frames.at(-1)).toContain("replacement-question");
	expect(frames.at(-1)).not.toContain("old-child");
});

it("旧分叉沿用原切点，新分叉只接受所选链的末项，拒绝其他版本和旁支切点", async () => {
	const { open } = await fixture();
	const session = await open();
	await session.prompt("first");
	const entryId = session.readDocument().entries[0].id;
	const leafId = session.readDocument().activeLeafId!;
	await session.prompt("next");
	const next = session.readDocument().entries.at(-2)!.id;
	await session.navigateForEdit(next);
	await session.appendMetadataEntry("other", "private");
	const other = session.readDocument().activeLeafId!;
	await session.prompt("alternate");
	await session.switchBranch(next);
	const doc = session.readDocument();
	const marker = { type: "fork", entryId, revision: doc.revision };
	const resolve = (version: number, id?: string) =>
		planHistory(doc, { ...marker, version, ...(id && { leafId: id }) }, (key) => ({
			id: Number(key.split(":").at(-1)) as EntryId,
		}));
	expect(resolve(1).result.leafId).toBe(other);
	expect(resolve(2, leafId).result.leafId).toBe(leafId);
	expect(() => resolve(2, other)).toThrow(/fork point/);
	expect(() => resolve(2)).toThrow(/fork point/);
	expect(() => resolve(3, leafId)).toThrow(/revision/);
});

it("改树跨页后按当前叶读取尾窗，保留多行错误、附件和兄弟版本，旧修订不得混读", async () => {
	const { directory, open, frames } = await fixture(true);
	const session = await open();
	const path = session.sessionPath!;
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	await session.prompt("shared");
	await session.prompt("discarded-side");
	const old = session.readDocument().entries.at(-2)!.id;
	await session.navigateForEdit(old);
	for (let i = 0; i < 70; i++) await session.appendMetadataEntry("marker", i);
	const attachments = [{ kind: "file" as const, path: join(directory, "source.txt") }];
	await expect(session.prompt({ text: "new-side", attachments, messageId: "edited" })).resolves.toMatchObject({
		status: "completed",
	});
	const active = session.readDocument().entries.at(-2)!.id;
	await session.appendMetadataEntry("prompt_rejected", { text: "rejected", error: "blocked" });
	await session.setLabel(active, "bookmark");
	const history = session.readHistory();
	await session.dispose();
	const tail = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true, limit: 4 });
	expect(tail.entries).toEqual(history.slice(-4));
	expect(tail.entries[0]).toMatchObject({
		messageId: "edited",
		attachments,
		branch: { siblings: [old, active], index: 1 },
	});
	expect(tail.attachments).toEqual({ [active]: attachments });
	expect(tail.total).toBe(history.length);
	expect((await readDurableHistoryWindow(directory, sessionId, path, { query: "discarded-side" })).total).toBe(0);
	const reopened = await open(path);
	await reopened.switchBranch(old);
	await reopened.dispose();
	await expect(
		readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true, revision: tail.revision }),
	).rejects.toThrow(/Stale/);
	const switched = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true, limit: 2 });
	expect(switched.entries[0]).toMatchObject({ branch: { siblings: [old, active], index: 0 } });
	expect(switched.attachments).toEqual({});
	expect(switched.entries[0]).not.toHaveProperty("attachments");
	expect(frames).toHaveLength(3);
});

it("删除重接父边、去掉标签；末轮替换不留下旧子树或重放原提交", async () => {
	const { open, frames } = await fixture();
	const session = await open();
	const original = { messageId: "first", text: "removed-input" };
	const receipt = await session.prompt(original);
	const id = session.readDocument().entries[0].id;
	await session.setLabel(id, "bookmark");
	await session.prompt("wrong-tail");
	const last = session.readDocument().entries.at(-2)!.id;
	await expect(session.replaceLastUserMessage(id)).rejects.toThrow();
	await session.deleteMessage(id);
	expect(session.readDocument().entries[0].parentId).toBeNull();
	expect(session.readDocument().entries.some((row) => row.type === "label")).toBe(false);
	await session.replaceLastUserMessage(last);
	await expect(session.switchBranch(last)).rejects.toThrow();
	await expect(session.prompt(original)).resolves.toEqual(receipt);
	await session.prompt("correct-tail");
	expect(frames).toHaveLength(3);
	expect(frames.at(-1)).not.toMatch(/removed-input|wrong-tail/);
	const path = session.sessionPath!;
	await session.dispose();
	const restored = await open(path);
	await expect(restored.switchBranch(id)).rejects.toThrow();
	await expect(restored.prompt(original)).resolves.toEqual(receipt);
	await restored.prompt("reopen");
	expect(frames).toHaveLength(4);
	expect(frames.at(-1)).not.toMatch(/removed-input|wrong-tail/);
});

it("已有待发时不能编辑；召回后能从空叶创建分支摘要和新提问", async () => {
	const { directory, open, frames } = await fixture();
	const { session, host, control } = await openQueue(directory, { historyTree: true, frames });
	onTestFinished(() => host.close());
	await session.prompt("previous-question");
	const id = session.readDocument().entries[0].id;
	const revision = session.readDocument().revision;
	await control.change(control.read().revision, { kind: "pause" });
	await session.prompt({ text: "later", messageId: "draft", streamingBehavior: "followUp" });
	await expect(session.navigateForEdit(id)).rejects.toMatchObject({ code: "session_busy" });
	expect(session.readDocument().revision).toBe(revision);
	await host.recallQueuedMessageAsync(sessionId, control.read().ids[0]);
	await host.resumeQueue(sessionId);
	await session.navigateForEdit(id);
	expect(session.readDocument().activeLeafId).toBeNull();
	const summary = await session.appendBranchSummary(null, "branch-note", { kind: "note" }, true);
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	expect(next.readDocument().activeLeafId).toBe(summary.entryId);
	await next.prompt("fresh");
	expect(frames.at(-1)).not.toMatch(/previous-question|branch-note|later/);
});

it("压缩只摘要活动分支；切回早于压缩的另一支不携带摘要", async () => {
	const { open, frames, summaries } = await fixture();
	const session = await open();
	await session.prompt("pre-compact");
	const original = session.readDocument().entries[0].id;
	await session.navigateForEdit(original);
	await session.prompt("other-first");
	const other = session.readDocument().entries.at(-2)!.id;
	await session.prompt("other-tail");
	await session.compact();
	expect(summaries[0]).toContain("other-first");
	expect(summaries[0]).not.toContain("pre-compact");
	await session.switchBranch(original);
	await session.prompt("back");
	expect(frames.at(-1)).toContain("pre-compact");
	expect(frames.at(-1)).not.toMatch(/other-first|other-tail|summary/);
	await session.switchBranch(other);
	await session.prompt("again");
	expect(frames.at(-1)).toContain("summary");
	expect(frames.at(-1)).not.toContain("pre-compact");
});
