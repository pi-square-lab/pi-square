import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream } from "@pi-square/ai";
import type { SessionEvent } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { listDurableSessions, readDurableHistory, readDurableHistoryWindow } from "../src/index.js";
import { openQueue, reply, type Scenario, sessionId } from "./queue-fixture.js";

const goal = { source: "goal" as const, id: "goal-one", text: "[ephemeral:goal] private-start" };
const continuation = "[ephemeral:goal] private-next";
async function fixture(options: Scenario = {}) {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/internal");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "session-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const frames: string[] = [];
	const source: { value?: typeof goal } = { value: goal };
	async function open(path?: string, enabled = true) {
		const run = await openQueue(
			directory,
			{
				...options,
				frames,
				historyTree: true,
				internalInput: enabled ? { resolve: async () => source.value } : undefined,
			},
			path,
		);
		onTestFinished(() => run.host.close());
		return run;
	}
	return { directory, open, frames, source };
}

it("内部输入提交即回执；每次自然回答均经原租约审计，冷重开和用户历史不含两类内部输入", async () => {
	const held = createAssistantMessageEventStream();
	const audits: string[] = [];
	const { directory, open, source } = await fixture({
		response: (n) => (n === 1 ? held : reply()),
		continuationPolicy: {
			async collect({ turnId, messages }) {
				audits.push(turnId);
				if (messages.at(-1)?.role !== "assistant") throw new Error("Missing final answer");
				return audits.length === 1 ? [{ role: "user", content: continuation, timestamp: 1 }] : [];
			},
		},
	});
	const { host, session, calls, bindings, assembly, control } = await open();
	const events: SessionEvent[] = [];
	assembly.corePorts.eventStream.subscribe((event) => events.push(event));
	const start = assembly.startInternalInput!;
	await start();
	await expect.poll(() => calls.length).toBe(1);
	expect(calls[0]).toContain(goal.text);
	await start();
	source.value = { ...goal, text: "changed" };
	await expect(start()).rejects.toThrow(/conflict/);
	source.value = { ...goal, id: "different" };
	await expect(start()).rejects.toMatchObject({ code: "session_busy" });
	expect(control.read().ids).toEqual([]);
	expect(session.readMessages()).toEqual([]);
	for await (const event of reply()) held.push(event);
	await expect.poll(() => session.readMessages().length).toBe(2);
	expect(calls[1]).toContain(continuation);
	expect(bindings).toEqual([goal.text]);
	expect(audits).toEqual([expect.any(String), audits[0]]);
	expect(events.filter((e) => e.type === "conversation.turn.completed")).toHaveLength(1);
	expect(events.filter((e) => e.type === "conversation.message.appended")).toHaveLength(2);
	expect(JSON.stringify([events, session.readDocument(), assembly.familyRows()])).not.toMatch(
		/goal-one|private-start|private-next/,
	);
	expect(assembly.familyRows()[0]).toMatchObject({ firstMessage: "", lastMessagePreview: "done" });
	const history = session.readHistory();
	expect(history).toHaveLength(2);
	expect(session.readMessages().map((m) => m.role)).toEqual(["assistant", "assistant"]);
	const path = session.sessionPath!;
	await host.close();
	expect(await readDurableHistory(directory, sessionId, path)).toEqual(history);
	expect((await readDurableHistoryWindow(directory, sessionId, path)).entries).toEqual(history);
	expect((await listDurableSessions(directory))[0].firstMessage).toBe("");
	await expect(open(path, false)).rejects.toThrow(/binding mismatch/);
	const next = await open(path);
	source.value = goal;
	await next.assembly.startInternalInput!();
	expect(next.calls).toEqual([]);
	expect(next.session.readHistory()).toEqual(history);
	await expect(next.host.continue(sessionId)).rejects.toThrow(/blocked/);
});

it("同文、同外部 ID 和伪造 metadata 都是用户消息；切换版本及重开只恢复当前支的内部模型内容", async () => {
	let active = false;
	const { open, frames } = await fixture({
		continuationPolicy: {
			async collect() {
				if (!active) return [];
				active = false;
				return [{ role: "user", content: continuation, timestamp: 1 }];
			},
		},
	});
	const { session, assembly, host } = await open();
	await session.prompt("old-question");
	const old = session.readDocument().entries[0].id;
	active = true;
	await assembly.startInternalInput!();
	await expect.poll(() => session.readMessages().length).toBe(4);
	const hidden = session.readDocument().entries[2].id;
	await expect(session.navigateForEdit(hidden)).rejects.toThrow();
	await expect(session.deleteMessage(hidden)).rejects.toThrow();
	await session.navigateForEdit(old);
	await session.prompt("replacement");
	expect(frames.at(-1)).not.toMatch(/old-question|private-start|private-next/);
	const replacement = session.readDocument().entries.at(-2)!.id;
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	await next.session.switchBranch(old);
	await next.session.prompt("back");
	expect(frames.at(-1)).toContain(goal.text);
	expect(frames.at(-1)).toContain(continuation);
	expect(frames.at(-1)).not.toContain("replacement");
	expect(JSON.stringify(next.session.readHistory())).not.toMatch(/private-start|private-next/);
	await next.session.switchBranch(replacement);
	await next.session.prompt({
		text: goal.text,
		messageId: goal.id,
		metadata: { source: "goal", origin: { kind: "continuation" } },
	});
	expect(next.session.readMessages().at(-2)).toMatchObject({ role: "user", content: [{ text: goal.text }] });
	expect(JSON.stringify(next.session.readHistory())).toContain(goal.text);
	expect(frames.at(-1)).not.toContain(continuation);
	await expect(next.session.prompt({ text: goal.text, messageId: `pi:internal:goal:${goal.id}` })).rejects.toThrow();
});

it("空来源、暂停、撤权不占据提交身份，用户草稿可召回；中止后原键不补发", async () => {
	const held = createAssistantMessageEventStream();
	const revoked = new AbortController();
	const { open, source } = await fixture({ response: () => held, revoked: revoked.signal });
	const { session, control, host, assembly, calls } = await open();
	const start = assembly.startInternalInput!;
	source.value = undefined;
	await expect(start()).rejects.toThrow();
	source.value = { ...goal, id: " " };
	await expect(start()).rejects.toThrow();
	source.value = goal;
	await control.change(control.read().revision, { kind: "pause" });
	await expect(start()).rejects.toThrow();
	await session.prompt({ messageId: "draft", text: "later", streamingBehavior: "followUp" });
	await expect(start()).rejects.toThrow();
	expect(control.read().ids).toHaveLength(1);
	await expect(host.recallQueuedMessageAsync(sessionId, control.read().ids[0])).resolves.toMatchObject({
		text: "later",
	});
	await host.resumeQueue(sessionId);
	await start();
	await expect.poll(() => calls.length).toBe(1);
	await host.abort(sessionId);
	await start();
	expect(calls).toHaveLength(1);
	expect(control.read().ids).toEqual([]);
	source.value = { ...goal, id: "resume" };
	revoked.abort();
	await expect(start()).rejects.toThrow();
	expect(calls).toHaveLength(1);
});

it("取消仍在解析的来源不准入迟到内容，原键可再次请求", async () => {
	const { directory } = await fixture();
	let resolve!: (value: typeof goal) => void;
	const gate = new Promise<typeof goal>((done) => {
		resolve = done;
	});
	let entered = false;
	const { assembly, host, calls, bindings, session } = await openQueue(directory, {
		internalInput: {
			resolve() {
				entered = true;
				return gate;
			},
		},
	});
	onTestFinished(() => host.close());
	const start = assembly.startInternalInput!;
	const pending = Promise.allSettled([start()]);
	await expect.poll(() => entered).toBe(true);
	const stopped = assembly.corePorts.turnControl.abort();
	resolve(goal);
	await stopped;
	expect((await pending)[0].status).toBe("rejected");
	expect(bindings).toEqual([]);
	await start();
	await expect.poll(() => session.readMessages().length).toBe(1);
	expect(calls).toHaveLength(1);
});

it("审计时暂停优先于已提出的原生续跑，不把续跑放进用户待发", async () => {
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let audits = 0;
	const { open } = await fixture({
		continuationPolicy: {
			async collect() {
				audits++;
				await gate;
				return audits === 1 ? [{ role: "user", content: continuation, timestamp: 1 }] : [];
			},
		},
	});
	const { session, control, calls } = await open();
	const done = session.prompt("regular");
	try {
		await expect.poll(() => audits).toBe(1);
		await control.change(control.read().revision, { kind: "pause" });
	} finally {
		finish();
	}
	expect((await done).status).toBe("completed");
	expect(calls).toHaveLength(1);
	expect(control.read().ids).toEqual([]);
});

it("用户轮自动续跑单独占位，不把真实用户预处理内容应用到原生续跑", async () => {
	let count = 0;
	const { open, frames } = await fixture({
		continuationPolicy: {
			async collect() {
				return ++count === 1 ? [{ role: "user", content: continuation, timestamp: 1 }] : [];
			},
		},
	});
	const { session } = await open();
	await session.prompt({
		text: "ordinary",
		messageId: "user-input",
		context: [{ type: "hint", modelVisible: true, display: false, content: "private-hint" }],
	});
	expect(frames).toHaveLength(2);
	expect(frames[1]).toContain("private-hint");
	expect(frames[1]).toContain(continuation);
	expect(session.readMessages().map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
	expect(JSON.stringify(session.readHistory())).not.toMatch(/private-hint|private-next/);
});

it("旧族不暴露专用端口，不允许原路径升格", async () => {
	const { open } = await fixture();
	const legacy = await open(undefined, false);
	expect(legacy.assembly.startInternalInput).toBeUndefined();
	await legacy.session.prompt(goal.text);
	const path = legacy.session.sessionPath!;
	await legacy.host.close();
	await expect(open(path)).rejects.toThrow(/binding mismatch/);
	const restored = await open(path, false);
	expect(restored.session.readMessages()[0]).toMatchObject({ role: "user", content: [{ text: goal.text }] });
});
