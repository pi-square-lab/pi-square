import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createAssistantMessageEventStream } from "@pi-square/ai";
import { expect, it, onTestFinished } from "vitest";
import {
	listDurableSessions,
	readBoundDurablePendingOperations,
	readDurableHistory,
	verifyDurableFamilyBackup,
} from "../src/index.js";
import { acquireFamily, familyKey, isPendingFamily } from "../src/storage/lease.js";
import { openQueue, reply, type Scenario, sessionId } from "./queue-fixture.js";

const notice = { type: "task-notification", content: "private-model-text", modelVisible: true, timestamp: 123 };
const hidden = { type: "note", content: "local-text", modelVisible: false, metadata: { status: "ok" } };
const revision = "context-v1";
async function fixture() {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/context");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "session-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const grant = new AbortController();
	const frames: string[] = [];
	async function open(path?: string, options: Scenario = {}) {
		const run = await openQueue(
			directory,
			{ historyTree: true, revision, contextDelivery: grant, frames, ...options },
			path,
		);
		onTestFinished(() => run.host.close());
		return run;
	}
	return { directory, grant, frames, open };
}

it("记录、显式触发、离线回看及重开只保留原支模型上下文，不生成用户行或重发", async () => {
	const { directory, frames, open } = await fixture();
	const { session, host, assembly } = await open();
	const path = session.sessionPath!;
	const roles: string[] = [];
	assembly.corePorts.eventStream.subscribe((e) => {
		if (e.type === "conversation.message.appended") roles.push(e.message.role);
	});
	await expect(open(path)).rejects.toThrow(/writer/);
	await session.deliverContext([hidden, notice], "record");
	expect(frames).toEqual([]);
	expect(session.readMessages()).toEqual([]);
	expect(session.readDocument().entries).toMatchObject([
		{ type: "custom_message", customType: "note", display: false, modelVisible: false, details: hidden.metadata },
		{ type: "custom_message", customType: notice.type, display: false, modelVisible: true, content: notice.content },
	]);
	const block = { type: "text" as const, text: "wake", privateOption: "local-text" };
	await session.deliverContext([{ ...notice, content: [block], display: true }], "triggerTurn");
	expect(frames).toHaveLength(1);
	expect(frames[0]).toContain("private-model-text");
	expect(frames[0]).toContain("wake");
	expect(frames[0]).not.toContain("local-text");
	expect(roles).toEqual(["assistant"]);
	const history = session.readHistory();
	expect(history[0]).toMatchObject({ type: "custom_marker", customType: "note", details: hidden.metadata });
	expect(JSON.stringify([history, assembly.familyRows()])).not.toMatch(/private-model-text|local-text|wake/);
	await host.close();
	expect(await readDurableHistory(directory, sessionId, path)).toEqual(history);
	expect(await verifyDurableFamilyBackup(directory, sessionId, path)).toMatchObject([
		{ id: sessionId, firstMessage: "" },
	]);
	const next = await open(path);
	expect(next.session.readHistory()).toEqual(history);
	expect(next.calls).toEqual([]);
	await next.session.prompt("actual input");
	expect(frames[1]).toContain("private-model-text");
	expect(frames[1]).not.toContain("local-text");
});

it("活动支线变更立即失效；切走不带旧上下文，切回和冷开才恢复原记录", async () => {
	const { open, frames } = await fixture();
	const { session, host } = await open();
	await session.prompt("base");
	const start = session.readDocument().entries[0].id;
	await session.deliverContext([notice], "record");
	const old = session.readDocument().activeLeafId!;
	const edit = session.navigateForEdit(start);
	const stale = session.deliverContext([{ ...notice, content: "stale" }], "record");
	await Promise.all([edit, expect(stale).rejects.toMatchObject({ code: "session_busy" })]);
	await session.prompt("other");
	expect(frames[1]).not.toContain(notice.content);
	await session.switchBranch(old);
	const path = session.sessionPath!;
	await host.close();
	const next = await open(path);
	await next.session.prompt("back");
	expect(frames[2]).toContain(notice.content);
	expect(frames[2]).not.toMatch(/other|stale/);
});

it("忙时不虚假接收；撤权中止本轮，关闭后不重发", async () => {
	const { grant, open } = await fixture();
	const stream = createAssistantMessageEventStream();
	const run = await open(undefined, { response: () => stream });
	const trigger = run.session.deliverContext([notice], "triggerTurn");
	await expect.poll(() => run.calls.length).toBe(1);
	for (const mode of ["record", "triggerTurn"] as const)
		await expect(run.session.deliverContext([hidden], mode)).rejects.toMatchObject({ code: "session_busy" });
	expect(run.control.read().ids).toEqual([]);
	grant.abort();
	await expect(trigger).rejects.toBeDefined();
	await expect(run.session.deliverContext([hidden], "record")).rejects.toMatchObject({ name: "AbortError" });
	const path = run.session.sessionPath!;
	await run.host.close();
	await expect(open(path)).rejects.toMatchObject({ name: "AbortError" });
	const next = await open(path, { contextDelivery: new AbortController() });
	expect(next.calls).toEqual([]);
	expect(JSON.stringify(next.session.readDocument())).not.toContain(hidden.content);
	await expect(next.host.continue(sessionId)).rejects.toThrow(/blocked/);
	expect(next.calls).toEqual([]);
	await next.session.prompt("new user input");
	expect(next.calls).toHaveLength(1);
	expect(next.calls[0]).toContain("new user input");
});

it("触发轮在准入回调撤权后不留记录，普通用户输入不依赖该授权", async () => {
	const { grant, open } = await fixture();
	const run = await open(undefined, {
		acquire: (text) => {
			if (!text) grant.abort();
		},
	});
	await expect(run.session.deliverContext([notice], "triggerTurn")).rejects.toMatchObject({ name: "AbortError" });
	expect(run.session.readHistory()).toEqual([]);
	expect(run.calls).toEqual([]);
	await run.session.prompt("ordinary");
	expect(run.calls).toHaveLength(1);
	expect(run.calls[0]).toContain("ordinary");
});

it("触发等待真实回答，拒绝无有效内容、无权限和不支持的时序", async () => {
	const { open } = await fixture();
	const held = createAssistantMessageEventStream();
	const run = await open(undefined, { response: () => held });
	for (const mode of ["steer", "followUp", "nextTurn"] as const)
		await expect(run.session.deliverContext([notice], mode)).rejects.toThrow(/Unsupported/);
	await expect(run.session.deliverContext([hidden], "triggerTurn")).rejects.toThrow(/model-visible/);
	await expect(run.session.deliverContext([notice, { ...hidden, timestamp: NaN }], "record")).rejects.toThrow();
	expect(run.session.readDocument().entries).toEqual([]);
	let complete = false;
	const sent = run.session.deliverContext([notice], "triggerTurn").then(() => {
		complete = true;
	});
	await expect.poll(() => run.calls.length).toBe(1);
	expect(complete).toBe(false);
	for await (const event of reply()) held.push(event);
	await sent;
	expect(run.session.readMessages()).toMatchObject([{ role: "assistant" }]);
});

it.each([false, true])("上下文族 %s 严格核对标记、原库归属与绑定，不接受未知同长格式或伪装降级", async (enabled) => {
	const { open, directory, grant } = await fixture();
	const options = { contextDelivery: enabled ? grant : undefined };
	const run = await open(undefined, options);
	const path = run.session.sessionPath!;
	const marker = join(dirname(path), "format.json");
	if (!enabled) expect(() => run.session.deliverContext([notice], "record")).toThrow(/capability is unavailable/);
	await run.host.close();
	const original = await readFile(marker, "utf8");
	const format = `pi-square.pi-durable/${enabled ? 2 : 1}`;
	expect(JSON.parse(original).format).toBe(format);
	await expect(open(path, { contextDelivery: enabled ? undefined : grant, revision: "different" })).rejects.toThrow(
		/binding mismatch/,
	);
	for (const malformed of [
		original.replace(format, "pi-square.pi-durable/3"),
		` ${original}`,
		original.replace(/"database":"./, '"database":"x'),
	]) {
		await writeFile(marker, malformed);
		await expect(open(path, options)).rejects.toThrow(/unowned Durable format/);
	}
	await writeFile(marker, original.replace(format, `pi-square.pi-durable/${enabled ? 1 : 2}`));
	await expect(open(path, options)).rejects.toThrow(/format mismatch/);
	await expect(listDurableSessions(directory)).rejects.toThrow(/format mismatch/);
	await expect(listDurableSessions(directory, { ownershipOnly: true })).rejects.toThrow(/format mismatch/);
	const reasons: string[] = [];
	expect(
		await listDurableSessions(directory, { maxBytes: 0, onUnavailable: ({ reason }) => reasons.push(reason) }),
	).toEqual([]);
	expect(reasons).toEqual(["invalid"]);
	await expect(readDurableHistory(directory, sessionId, path)).rejects.toThrow(/format mismatch/);
	await expect(verifyDurableFamilyBackup(directory, sessionId, path)).rejects.toThrow(/format mismatch/);
	await expect(
		readBoundDurablePendingOperations(directory, sessionId, path, {
			revision,
			cwd: directory,
			agentId: "queue",
			subject: "test",
		}),
	).rejects.toThrow(/binding mismatch/);
	await writeFile(marker, original);
	expect(await listDurableSessions(directory)).toMatchObject([{ id: sessionId }]);
	await open(path, options);
});

it("未发布族沿用原预留，物理库替换后不能发布任何版本", async () => {
	const { directory } = await fixture();
	const lease = await acquireFamily(directory, sessionId);
	onTestFinished(() => lease.release());
	expect(await isPendingFamily(lease.path, familyKey(sessionId))).toBe(true);
	expect(await listDurableSessions(directory)).toEqual([]);
	const reserved = await readFile(join(dirname(lease.path), "reserved.json"), "utf8");
	expect(reserved).toContain("pi-square.pi-durable/1");
	await rename(lease.path, `${lease.path}.original`);
	await writeFile(lease.path, "replacement");
	for (const enabled of [false, true]) await expect(lease.publish(enabled)).rejects.toThrow(/Cannot publish/);
	await expect(readFile(join(dirname(lease.path), "format.json"))).rejects.toMatchObject({ code: "ENOENT" });
});
