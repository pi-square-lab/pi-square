import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { RuntimeHost } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import {
	createDurableSessionBackend,
	isDurableFamilyReserved,
	listBoundDurableSessions,
	listDurableSessions,
	readBoundDurableHistory,
	readBoundDurableHistoryWindow,
	readBoundDurablePendingOperations,
	readDurableHistory,
	readDurableHistoryWindow,
	verifyDurableFamilyBackup,
} from "../src/index.js";
import { acquireFamily, familyKey, readFamily } from "../src/storage/lease.js";
import { openQueue, type Scenario, sessionId } from "./queue-fixture.js";

async function fixture(scenario: Scenario = {}) {
	const directory = await mkdtemp(join(import.meta.dirname, ".offline-test-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const run = await openQueue(directory, scenario);
	onTestFinished(() => run.host.close());
	const path = run.session.sessionPath;
	if (!path) throw new Error("Missing Durable path");
	return { ...run, directory, path };
}

async function files(path: string) {
	const names = (await readdir(dirname(path))).sort();
	return Promise.all(names.map(async (name) => [name, await readFile(join(dirname(path), name))]));
}

it("超过 Windows 普通路径上限的会话沿用原路径持锁、离线备份和重开续问", async () => {
	const root = await mkdtemp(join(import.meta.dirname, ".offline-test-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "project-".repeat(12), "workspace-".repeat(10));
	const path = join(directory, `${familyKey(sessionId)}.pi`, "session.sqlite");
	expect(path.length).toBeGreaterThan(260);
	const { host, session } = await openQueue(directory);
	onTestFinished(() => host.close());
	expect(session.sessionPath).toBe(path);
	const input = { text: "first", messageId: "seed" };
	const receipt = await session.prompt(input);
	expect(receipt.status).toBe("completed");
	const history = session.readHistory();
	await expect(readDurableHistory(directory, sessionId, path)).rejects.toThrow(/writer/);
	await host.close();
	const before = await files(path);
	expect(await readDurableHistory(directory, sessionId, path)).toEqual(history);
	const binding = { cwd: directory, agentId: "queue", revision: "r1", subject: "local" };
	expect(await readBoundDurablePendingOperations(directory, sessionId, path, binding)).toEqual({
		count: 0,
		references: [],
	});
	expect(await verifyDurableFamilyBackup(directory, sessionId, path)).toMatchObject([
		{ id: sessionId, cwd: directory, path, familyPath: path, firstMessage: "first", lastMessagePreview: "done" },
	]);
	expect(await files(path)).toEqual(before);
	const reopened = await openQueue(directory, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(reopened.session.sessionPath).toBe(path);
	expect(reopened.session.readHistory()).toEqual(history);
	expect(await reopened.session.prompt(input)).toEqual(receipt);
	expect(reopened.calls).toHaveLength(0);
	expect((await reopened.session.prompt({ text: "follow", messageId: "second" })).status).toBe("completed");
	expect(reopened.calls).toHaveLength(1);
	await reopened.host.close();
	expect(await readDurableHistory(directory, sessionId, path)).toHaveLength(4);
});

it("混合目录读取、搜索、还原均只读；有写者时由控制端另取在线快照", async () => {
	const { directory, path, session, host, calls } = await fixture({
		inputRequestPreparer: {
			async prepare(request) {
				return {
					action: "continue",
					input: { message: { role: "user", content: `${request.displayText} [prepared]`, timestamp: 1 } },
				};
			},
		},
	});
	const old = join(directory, "original.jsonl");
	await writeFile(old, "legacy");
	await expect(listDurableSessions(directory)).rejects.toThrow(/writer/);
	await expect(listDurableSessions(directory, { activeFamilyPaths: [path] })).resolves.toEqual([]);
	await expect(verifyDurableFamilyBackup(directory, sessionId, path)).rejects.toThrow(/writer/);
	await host.renameSessionById(sessionId, "offline sample");
	const attachment = { kind: "file" as const, path: "/isolated/notes" };
	expect(await session.prompt({ text: "first", messageId: "seed", attachments: [attachment] })).toMatchObject({
		status: "completed",
	});
	await session.prompt({ text: "second", messageId: "follow" });
	const online = session.readHistory();
	await host.close();
	const before = await files(path);
	const routes = await listDurableSessions(directory, { ownershipOnly: true });
	expect(routes).toMatchObject([{ id: sessionId, path, firstMessage: "", revision: 0 }]);
	expect(routes[0].name).toBeUndefined();
	expect(routes[0].lastMessagePreview).toBeUndefined();
	await expect(listDurableSessions(directory, { ownershipOnly: true, maxBytes: 1 })).rejects.toThrow(/capacity/);
	const items = await listDurableSessions(directory);
	expect(items).toMatchObject([
		{
			id: sessionId,
			path,
			familyId: sessionId,
			familyPath: path,
			cwd: directory,
			name: "offline sample",
			firstMessage: "first",
			lastMessagePreview: "done",
		},
	]);
	const [{ revision }] = items;
	const page = await readDurableHistoryWindow(directory, sessionId, path, { revision, limit: 2 });
	expect(page).toMatchObject({ revision, total: 4, nextOffset: 2, entries: online.slice(0, 2) });
	expect(Object.values(page.attachments)).toEqual([[attachment]]);
	const next = await readDurableHistoryWindow(directory, sessionId, path, { revision, offset: page.nextOffset });
	expect(next.entries).toEqual(online.slice(2));
	expect(next.nextOffset).toBeUndefined();
	const hits = await readDurableHistoryWindow(directory, sessionId, path, { query: "SecONd" });
	expect(hits.entries).toEqual([online[2]]);
	await expect(readDurableHistory(directory, sessionId, old)).rejects.toThrow(/Unowned/);
	await expect(verifyDurableFamilyBackup(directory, sessionId, path)).resolves.toEqual(items);
	expect(await files(path)).toEqual(before);
	expect(await readFile(old, "utf8")).toBe("legacy");
	expect((await readdir(directory)).sort()).toEqual(
		[".pi-square-root", basename(dirname(path)), "original.jsonl"].sort(),
	);
	expect(calls).toHaveLength(2);
	const reopened = await openQueue(directory, {}, path);
	onTestFinished(() => reopened.host.close());
	await reopened.session.prompt({ text: "later", messageId: "more" });
	await reopened.host.close();
	await expect(readDurableHistoryWindow(directory, sessionId, path, { revision })).rejects.toThrow(/Stale/);
});

it("绑定目录在同一副本核对 owner，错误主体、工作区或端点版本不投影内容", async () => {
	const { directory, path, session, host, calls } = await fixture();
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	await host.renameSessionById(sessionId, "hidden title");
	await session.prompt({ text: "hidden question", messageId: "seed" });
	const expected = session.readHistory();
	const revision = session.readDocument().revision;
	await expect(listBoundDurableSessions(directory, binding)).rejects.toThrow(/writer/);
	await host.close();
	const before = await files(path);
	const normal = await listDurableSessions(directory);
	const ownership = await listDurableSessions(directory, { ownershipOnly: true });
	expect(normal[0]).toMatchObject({ name: "hidden title", firstMessage: "hidden question", revision });
	expect(normal[0]).not.toHaveProperty("bound");
	expect(await listBoundDurableSessions(directory, binding)).toEqual(normal.map((row) => ({ ...row, bound: true })));
	expect(await readBoundDurableHistory(directory, sessionId, path, binding)).toEqual(expected);
	expect(await listBoundDurableSessions(directory, binding, { ownershipOnly: true })).toMatchObject([
		{ id: sessionId, bound: true, firstMessage: "", revision: 0 },
	]);
	for (const changed of [{ cwd: join(directory, "other") }, { agentId: "other" }, { revision: "other" }]) {
		const other = { ...binding, ...changed };
		for (const options of [{}, { ownershipOnly: true }, { maxBytes: 1, onUnavailable: () => {} }]) {
			const restricted = await listBoundDurableSessions(directory, other, options);
			expect(restricted).toMatchObject([{ id: sessionId, path, bound: false, firstMessage: "", revision: 0 }]);
			expect(restricted).toEqual(ownership.map((row) => ({ ...row, bound: false })));
			expect(restricted[0]).not.toHaveProperty("name");
			expect(restricted[0]).not.toHaveProperty("lastMessagePreview");
		}
		await expect(readBoundDurableHistory(directory, sessionId, path, other)).rejects.toThrow(/binding/);
	}
	const mutable = { ...binding, revision: "wrong" };
	const denied = readBoundDurableHistory(directory, sessionId, path, mutable);
	mutable.revision = binding.revision;
	await expect(denied).rejects.toThrow(/binding/);
	await expect(listBoundDurableSessions(directory, { ...binding, revision: "" })).rejects.toThrow(/binding/);
	await expect(readBoundDurableHistory(directory, "other", path, binding)).rejects.toThrow(/Unowned/);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(1);
});

it("未签发预览的同绑定族只能核验归属，传入清单事后变更不能放宽读取", async () => {
	const { directory, session, host, path } = await fixture();
	await session.prompt("not available");
	await host.close();
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	const previewRootIds: string[] = [];
	const restricted = listBoundDurableSessions(directory, binding, { previewRootIds });
	previewRootIds.push(sessionId);
	const rows = await restricted;
	expect(rows).toMatchObject([{ id: sessionId, path, bound: true, revision: 0, firstMessage: "" }]);
	expect(rows[0]).not.toHaveProperty("lastMessagePreview");
	expect(await listBoundDurableSessions(directory, binding, { previewRootIds })).toMatchObject([
		{ id: sessionId, firstMessage: "not available" },
	]);
	expect(await listBoundDurableSessions(directory, binding, { previewRootIds, ownershipOnly: true })).toEqual(rows);
});

it("按需预览只把绑定匹配的原根交给筛选，拒绝仍保留归属且策略异常不可降级", async () => {
	const { directory, path, session, host, calls } = await fixture();
	await session.prompt("private body");
	await host.close();
	const before = await files(path);
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	const seen: string[] = [];
	const previewRootIds = (id: string) => {
		seen.push(id);
		return false;
	};
	const denied = await listBoundDurableSessions(directory, binding, { previewRootIds });
	expect(denied).toEqual(await listBoundDurableSessions(directory, binding, { ownershipOnly: true, previewRootIds }));
	expect(JSON.stringify(denied)).not.toContain("private body");
	await listBoundDurableSessions(directory, { ...binding, revision: "other" }, { previewRootIds });
	expect(seen).toEqual([sessionId]);
	expect(
		await listBoundDurableSessions(directory, binding, { previewRootIds: (id) => id === sessionId }),
	).toMatchObject([{ firstMessage: "private body", bound: true }]);
	await expect(
		listBoundDurableSessions(directory, binding, {
			previewRootIds: () => {
				throw new Error("denied");
			},
			onUnavailable: () => {
				throw new Error("wrong classification");
			},
		}),
	).rejects.toThrow(/selection failed/);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(1);
});

it("绑定根历史先核验主体再搜索翻页，写入后旧修订不可继续", async () => {
	const { directory, path, session, host, calls } = await fixture();
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	await session.prompt("note one");
	await session.prompt("note two");
	const online = session.readHistory();
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding)).rejects.toThrow(/writer/);
	await host.close();
	const before = await files(path);
	const options = { query: "NoTe", limit: 1 };
	const page = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, options);
	expect(page).toMatchObject({ total: 2, nextOffset: 1, entries: [online[0]] });
	const next = { ...options, offset: page.nextOffset, revision: page.revision };
	const tail = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, next);
	expect(tail.entries).toEqual([online[2]]);
	expect(tail.nextOffset).toBeUndefined();
	for (const changed of [
		{ cwd: join(directory, "other") },
		{ agentId: "other" },
		{ revision: "other" },
		{ revision: "" },
	]) {
		await expect(
			readBoundDurableHistoryWindow(directory, sessionId, path, { ...binding, ...changed }, next),
		).rejects.toThrow(/binding/);
	}
	await expect(readBoundDurableHistoryWindow(directory, "other", path, binding)).rejects.toThrow(/Unowned/);
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding, { maxBytes: 1 })).rejects.toThrow(
		/capacity/,
	);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(2);
	const reopened = await openQueue(directory, {}, path);
	onTestFinished(() => reopened.host.close());
	await reopened.session.prompt("note three");
	await reopened.host.close();
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding, next)).rejects.toThrow(/Stale/);
});

it("绑定尾页跨投影页只留最近四十个位置，滚动淘汰旧附件并保留修订", async () => {
	const { directory, path, session, host, calls } = await fixture({
		inputRequestPreparer: {
			async prepare(request) {
				return {
					action: "continue",
					input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
				};
			},
		},
	});
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	for (let index = 0; index < 35; index++) {
		await session.prompt({ text: `question-${index}`, attachments: [{ kind: "file", path: `/isolated/${index}` }] });
	}
	const history = session.readHistory();
	const revision = session.readDocument().revision;
	await host.close();
	const tail = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true });
	expect(tail.total).toBe(70);
	expect(tail.revision).toBe(revision);
	expect(tail.entries).toEqual(history.slice(-40));
	expect(tail).not.toHaveProperty("nextOffset");
	expect(Object.values(tail.attachments)).toEqual(
		Array.from({ length: 20 }, (_, i) => [{ kind: "file", path: `/isolated/${i + 15}` }]),
	);
	const short = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, {
		tail: true,
		limit: 3,
		revision,
	});
	expect(short.entries).toEqual(history.slice(-3));
	expect(Object.values(short.attachments)).toEqual([[{ kind: "file", path: "/isolated/34" }]]);
	expect(calls).toHaveLength(35);
}, 30000);

it("绑定尾页的大行占一个位置，移出窗口即丢弃，按绝对位置取回原附件", async () => {
	const { directory, path, session, host } = await fixture();
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	await session.prompt("older");
	const image = { kind: "image" as const, path: "/isolated/large" };
	await session.prompt({
		text: "large",
		images: [{ type: "image", mimeType: "image/png", data: "QUJD".repeat(70000) }],
		attachments: [image],
	});
	const history = session.readHistory();
	await host.close();
	const tail = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true, limit: 2 });
	expect(tail.total).toBe(4);
	expect(tail.deferred).toMatchObject([{ offset: 2 }]);
	expect(tail.entries).toEqual([history[3]]);
	expect(tail.attachments).toEqual({});
	expect(JSON.stringify(tail)).not.toContain("QUJD");
	const { entryId, offset } = tail.deferred[0];
	const detail = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, {
		offset,
		revision: tail.revision,
		limit: 1,
		includeLargeEntry: true,
	});
	expect(detail.entries).toEqual([history[2]]);
	expect(detail.attachments[entryId]).toEqual([image]);
	const last = await readBoundDurableHistoryWindow(directory, sessionId, path, binding, { tail: true, limit: 1 });
	expect(last.entries).toEqual([history[3]]);
	expect(last.deferred).toEqual([]);
	expect(last).not.toHaveProperty("nextOffset");
});

it("绑定尾页仅支持根会话尾读，拒绝未绑定入口、查询、偏移和大行详情", async () => {
	const { directory, path, host } = await fixture();
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	await host.close();
	const tail = { tail: true, limit: 1 } as const;
	await expect(readDurableHistoryWindow(directory, sessionId, path, tail)).rejects.toThrow(/Invalid/);
	for (const extra of [
		{ offset: 0 },
		{ query: "" },
		{ includeLargeEntry: false },
		{ includeLargeEntry: true, revision: 0 },
		{ limit: 0 },
		{ limit: 129 },
	]) {
		await expect(
			readBoundDurableHistoryWindow(directory, sessionId, path, binding, { ...tail, ...extra }),
		).rejects.toThrow(/Invalid/);
	}
	await expect(
		readBoundDurableHistoryWindow(directory, sessionId, path, { ...binding, revision: "wrong" }, tail),
	).rejects.toThrow(/binding/);
	await expect(
		readBoundDurableHistoryWindow(directory, sessionId, path, binding, { ...tail, revision: 1 }),
	).rejects.toThrow(/Stale/);
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding, tail)).resolves.toEqual({
		entries: [],
		attachments: {},
		deferred: [],
		revision: 0,
		total: 0,
	});
});

it("超大图片只按原修订取回，搜索不命中隐藏上下文或附件内容", async () => {
	const { directory, path, session, host, calls } = await fixture();
	const attachment = { kind: "image" as const, path: "/isolated/private-image" };
	const data = "QUJD".repeat(70_000);
	const result = await session.prompt({
		text: "visible",
		messageId: "attachment",
		images: [{ type: "image", mimeType: "image/png", data }],
		attachments: [attachment],
		context: [{ type: "private", content: "hidden", modelVisible: false }],
	});
	// 未配置产品输入准备器时，含附件的输入不能发给模型；离线预览仍须保留原输入和失败终态。
	expect(result).toMatchObject({ status: "failed", error: { code: "AI_STREAM_PROTOCOL_FAILED" } });
	const online = session.readHistory();
	await host.close();
	const preview = await readDurableHistoryWindow(directory, sessionId, path);
	expect(preview.total).toBe(2);
	expect(preview.entries).toEqual([online[1]]);
	expect(preview.deferred).toMatchObject([{ offset: 0 }]);
	expect(JSON.stringify(preview)).not.toContain("QUJD");
	for (const query of ["QUJD", "private-image", "hidden"]) {
		const matches = await readDurableHistoryWindow(directory, sessionId, path, { query });
		expect(matches.total).toBe(0);
	}
	const detail = await readDurableHistoryWindow(directory, sessionId, path, {
		limit: 1,
		includeLargeEntry: true,
		revision: preview.revision,
	});
	expect(detail.entries).toEqual([online[0]]);
	expect(detail.attachments[preview.deferred[0].entryId]).toEqual([attachment]);
	const binding = { cwd: directory, agentId: "queue", revision: "r1" };
	const bound = await readBoundDurableHistoryWindow(directory, sessionId, path, binding);
	expect(bound).toEqual(preview);
	const options = { offset: bound.deferred[0].offset, limit: 1, includeLargeEntry: true };
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding, options)).rejects.toThrow(/Invalid/);
	const fetch = { ...options, revision: bound.revision };
	await expect(readBoundDurableHistoryWindow(directory, sessionId, path, binding, fetch)).resolves.toEqual(detail);
	await expect(
		readBoundDurableHistoryWindow(directory, sessionId, path, { ...binding, revision: "other" }, fetch),
	).rejects.toThrow(/binding/);
	expect(calls).toHaveLength(0);
});

it("拒绝超额、已取消、非法窗口；交付前取消仍清理副本和写者锁", async () => {
	const { directory, path, host } = await fixture();
	await host.close();
	const before = await files(path);
	const controller = new AbortController();
	await expect(verifyDurableFamilyBackup(directory, sessionId, path, { maxBytes: 1 })).rejects.toThrow(/capacity/);
	for (const options of [{ offset: -1 }, { limit: 129 }, { includeLargeEntry: true, limit: 1 }]) {
		await expect(readDurableHistoryWindow(directory, sessionId, path, options)).rejects.toThrow(/Invalid/);
	}
	const { signal } = controller;
	await expect(
		readFamily(directory, familyKey(sessionId), { signal }, async () => {
			controller.abort(new Error("cancelled"));
			return "stale";
		}),
	).rejects.toThrow("cancelled");
	await expect(listDurableSessions(directory, { signal })).rejects.toThrow("cancelled");
	expect((await readdir(directory)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	expect(await files(path)).toEqual(before);
	await expect(readDurableHistory(directory, sessionId, path)).resolves.toEqual([]);
});

const markerStages = ["reserved", "format", "format-context"];
it.each(markerStages)("%s 标记半写强退只隔离未完成族，其他目录和历史仍可读", async (stage) => {
	const { directory, host, path } = await fixture();
	await host.close();
	const id = `crash-${stage}`;
	const script = `
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { basename } from "node:path";
		const [directory, id, stage] = process.argv.slice(1);
		const { open, writeFile } = fs;
		fs.open = async (path, ...args) => {
			const handle = await open(path, ...args);
			if (basename(path) === (stage === "reserved" ? "reserved.json" : ".format.json.tmp")) {
				const write = handle.writeFile.bind(handle);
				handle.writeFile = async () => {
					await write("{");
					process.exit(77);
				};
			}
			return handle;
		};
		syncBuiltinESMExports();
		const { acquireFamily } = await import("../src/storage/lease.ts");
		const lease = await acquireFamily(directory, id);
		await writeFile(lease.path, "initial commit");
		await lease.publish(stage === "format-context");
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, directory, id, stage], {
		cwd: import.meta.dirname,
		env: { SystemRoot: process.env.SystemRoot },
		encoding: "utf8",
		timeout: 10000,
	});
	expect(child.status, child.stderr).toBe(77);
	const before = (await readdir(directory)).sort();
	const finalName = `${familyKey(id)}.pi`;
	expect(before.includes(finalName)).toBe(stage !== "reserved");
	const failedPath = join(directory, finalName, "session.sqlite");
	await expect(readDurableHistory(directory, id, failedPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(listDurableSessions(directory)).resolves.toMatchObject([{ id: sessionId, path }]);
	await expect(isDurableFamilyReserved(directory, id)).resolves.toBe(true);
	await expect(acquireFamily(directory, id)).rejects.toMatchObject({ code: "EEXIST" });
	await expect(readDurableHistory(directory, sessionId, path)).resolves.toEqual([]);
	expect((await readdir(directory)).sort()).toEqual(before);
});

it("同族并发预留只有一个赢家，不替换既有族和发布标记", async () => {
	const { directory, host } = await fixture();
	await host.close();
	const empty = join(directory, `${familyKey("empty")}.pi`);
	await mkdir(empty);
	await expect(acquireFamily(directory, "empty")).rejects.toMatchObject({ code: "EEXIST" });
	expect(await readdir(empty)).toEqual([]);
	const results = await Promise.allSettled([acquireFamily(directory, "race"), acquireFamily(directory, "race")]);
	const winners = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
	for (const winner of winners) onTestFinished(() => winner.release());
	expect(winners).toHaveLength(1);
	expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "EEXIST" } });
	const [winner] = winners;
	const marker = join(dirname(winner.path), "format.json");
	await writeFile(winner.path, "first commit");
	await writeFile(marker, "existing", { flag: "wx" });
	await expect(winner.publish()).rejects.toMatchObject({ code: "EEXIST" });
	expect(await readFile(marker, "utf8")).toBe("existing");
});

it("首次绑定失败只隔离未发布预留，正常目录仍可读、同一族不可重建", async () => {
	const { directory, host, path } = await fixture();
	await host.close();
	const control = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				throw new Error("First binding failed");
			},
		}),
	});
	onTestFinished(() => control.close());
	const id = "incomplete";
	const create = () => control.createConversation({ sessionId: id, cwd: directory, executionMode: "sandbox" });
	await expect(isDurableFamilyReserved(directory, id)).resolves.toBe(false);
	await expect(isDurableFamilyReserved(directory, sessionId)).resolves.toBe(true);
	await expect(isDurableFamilyReserved(`${directory}\0`, id)).rejects.toThrow();
	await expect(create()).rejects.toThrow("First binding failed");
	await expect(isDurableFamilyReserved(directory, id)).resolves.toBe(true);
	const pending = join(directory, `${familyKey(id)}.pi`, "session.sqlite");
	const before = await files(pending);
	await expect(listDurableSessions(directory)).resolves.toMatchObject([{ id: sessionId, path }]);
	await expect(readDurableHistory(directory, id, pending)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
	expect(await files(pending)).toEqual(before);
	await writeFile(pending, "partial commit");
	await expect(listDurableSessions(directory, { ownershipOnly: true })).resolves.toMatchObject([{ id: sessionId }]);
	expect(await readFile(pending, "utf8")).toBe("partial commit");
	const reserved = join(dirname(pending), "reserved.json");
	const original = await readFile(reserved);
	await writeFile(reserved, "invalid");
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unverified Durable reservation/);
	await writeFile(reserved, original);
	await rm(join(dirname(path), "format.json"));
	await expect(listDurableSessions(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("仅复制格式标记不能授权删除同名临时库", async () => {
	const { directory, host, path } = await fixture();
	await host.close();
	const scratch = join(directory, `.offline-${familyKey(sessionId)}`);
	await mkdir(scratch);
	await writeFile(join(scratch, "owner"), await readFile(join(dirname(path), "format.json")));
	await writeFile(join(scratch, "backup.sqlite"), "not ours");
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unverified/);
	expect(await readFile(join(scratch, "backup.sqlite"), "utf8")).toBe("not ours");
});

it("离线回调期间被替换的同名文件不能按白名单删除", async () => {
	const { directory, host } = await fixture();
	await host.close();
	const scratch = join(directory, `.offline-${familyKey(sessionId)}`);
	await expect(
		readFamily(directory, familyKey(sessionId), {}, async (copy) => {
			await rename(copy, join(directory, "original"));
			await writeFile(copy, "outside replacement", { flag: "wx" });
		}),
	).rejects.toThrow(/Unverified/);
	expect(await readFile(join(scratch, "backup.sqlite"), "utf8")).toBe("outside replacement");
});

it("额外无主 Conversation 在离线和可写准入前均拒绝，不绑定或改源", async () => {
	const { directory, host, path } = await fixture();
	await host.close();
	const lease = await acquireFamily(directory, sessionId, path);
	onTestFinished(() => lease.release());
	const harness = await Harness.open(
		await openNodeSqliteStorage(path),
		{ models: createModels(), registry: createRegistry() },
		ctx,
	);
	try {
		await harness.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
	} finally {
		await harness.close(ctx);
		await lease.release();
	}
	const before = await files(path);
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unverified Durable conversation/);
	await expect(listDurableSessions(directory, { ownershipOnly: true })).rejects.toThrow(
		/Unverified Durable conversation/,
	);
	await expect(verifyDurableFamilyBackup(directory, sessionId, path)).rejects.toThrow(
		/Unverified Durable conversation/,
	);
	await expect(readDurableHistory(directory, sessionId, path)).rejects.toThrow(/Unverified Durable conversation/);
	const control = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				throw new Error("Unexpected binding");
			},
		}),
	});
	onTestFinished(() => control.close());
	await expect(
		control.createConversation({ sessionId, sessionPath: path, cwd: directory, executionMode: "sandbox" }),
	).rejects.toThrow(/Unverified Durable conversation/);
	expect(await files(path)).toEqual(before);
});

it("离线读强退后按原租约清理遗留副本，不误删同名未知内容", async () => {
	const { directory, path, host } = await fixture();
	await host.close();
	const probe = `
		import { readFamily, familyKey } from "../src/storage/lease.ts";
		await readFamily(process.argv[1], familyKey(process.argv[2]), {}, async () => process.exit(77));
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, directory, sessionId], {
		cwd: import.meta.dirname,
		env: { SystemRoot: process.env.SystemRoot },
		encoding: "utf8",
		timeout: 10000,
	});
	expect(child.status, child.stderr).toBe(77);
	const scratch = join(directory, `.offline-${familyKey(sessionId)}`);
	expect(await readdir(scratch)).toContain("backup.sqlite");
	const before = await files(path);
	expect(await listDurableSessions(directory)).toMatchObject([{ id: sessionId }]);
	expect((await readdir(directory)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	expect(await files(path)).toEqual(before);
	await mkdir(scratch);
	await writeFile(join(scratch, "keep"), "not ours");
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unverified/);
	expect(await readFile(join(scratch, "keep"), "utf8")).toBe("not ours");
});

it("识别到超前的归属映射版本时不交付目录或历史，原数据库不降级", async () => {
	const { directory, host } = await fixture();
	await host.close();
	const sessionId = "future";
	const lease = await acquireFamily(directory, sessionId);
	onTestFinished(() => lease.release());
	const future = defineDoc({
		kind: "pi-square.owner",
		version: 2,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ sessionId, agentId: "future", cwd: directory, revision: "v2", createdAt: 1 }),
		checkpointWhen: () => true,
	});
	const harness = await Harness.open(
		await openNodeSqliteStorage(lease.path),
		{ models: createModels(), registry: createRegistry() },
		ctx,
	);
	try {
		await harness.root(ctx, {
			init: async (tx, id) => {
				await tx.doc(future, id);
			},
		});
		await lease.publish();
	} finally {
		await harness.close(ctx);
		await lease.release();
	}
	const before = await files(lease.path);
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unsupported Durable owner version/);
	await expect(readDurableHistory(directory, sessionId, lease.path)).rejects.toThrow(
		/Unsupported Durable owner version/,
	);
	expect(await files(lease.path)).toEqual(before);
});

it("目录摘要匹配但库内根身份不符，拒绝读、枚举和还原", async () => {
	const { directory, path, host } = await fixture();
	await host.close();
	const other = await acquireFamily(directory, "other");
	onTestFinished(() => other.release());
	await writeFile(other.path, await readFile(path));
	await other.publish();
	await other.release();
	const before = await files(other.path);
	let bound = false;
	const control = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				bound = true;
				throw new Error("Unexpected host binding");
			},
		}),
	});
	onTestFinished(() => control.close());
	await expect(
		control.createConversation({
			sessionId: "other",
			sessionPath: other.path,
			cwd: directory,
			executionMode: "sandbox",
		}),
	).rejects.toThrow(/Unowned/);
	expect(bound).toBe(false);
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unowned/);
	await expect(readDurableHistory(directory, "other", other.path)).rejects.toThrow(/Unowned/);
	await expect(verifyDurableFamilyBackup(directory, "other", other.path)).rejects.toThrow(/Unowned/);
	expect(await files(other.path)).toEqual(before);
});
