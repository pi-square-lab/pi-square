import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, onTestFinished } from "vitest";
import { owner } from "../src/admission.js";
import { type DurableOfflineOptions, listDurableSessions, readDurableHistoryWindow } from "../src/index.js";
import { acquireFamily, familyKey } from "../src/storage/lease.js";
import { openQueue, sessionId } from "./queue-fixture.js";

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".directory-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const { host, session, calls } = await openQueue(directory);
	onTestFinished(() => host.close());
	const path = session.sessionPath!;
	await session.prompt({ text: "original", messageId: "seed" });
	await host.close();
	return { path, directory, calls };
}

function observe() {
	const unavailable: Parameters<NonNullable<DurableOfflineOptions["onUnavailable"]>>[0][] = [];
	return { unavailable, onUnavailable: (row: (typeof unavailable)[number]) => unavailable.push(row) };
}

it("仅显式降级预览；超限仍复核归属，不能绕过历史读取或归属专用配额", async () => {
	const { directory, path, calls } = await fixture();
	const before = await readFile(path);
	const { unavailable, onUnavailable } = observe();
	await expect(listDurableSessions(directory, { maxBytes: 1 })).rejects.toThrow(/capacity/);
	const rows = await listDurableSessions(directory, { maxBytes: 1, onUnavailable });
	expect(rows).toMatchObject([{ id: sessionId, familyPath: path, firstMessage: "", revision: 0 }]);
	expect(rows[0].lastMessagePreview).toBeUndefined();
	expect(await listDurableSessions(directory, { ownershipOnly: true, maxBytes: 1, onUnavailable })).toEqual([]);
	expect(unavailable).toEqual(Array(2).fill({ familyPath: path, reason: "capacity" }));
	await expect(readDurableHistoryWindow(directory, sessionId, path, { maxBytes: 1 })).rejects.toThrow(/capacity/);
	expect(await listDurableSessions(directory)).toMatchObject([{ firstMessage: "original" }]);
	expect(await readFile(path)).toEqual(before);
	expect(calls).toHaveLength(1);
});

it("坏库和争写只在明确告警时隔离；不交付身份错误的摘要，也不吞掉回调异常和取消", async () => {
	const { directory, path } = await fixture();
	const other = await acquireFamily(directory, "mismatch");
	onTestFinished(() => other.release());
	await writeFile(other.path, await readFile(path));
	await other.publish();
	await other.release();
	const original = await readFile(other.path);
	const { unavailable, onUnavailable } = observe();
	await expect(listDurableSessions(directory)).rejects.toThrow(/Unowned/);
	expect(await listDurableSessions(directory, { onUnavailable })).toMatchObject([
		{ id: sessionId, firstMessage: "original" },
	]);
	expect(unavailable).toEqual([{ familyPath: other.path, reason: "invalid" }]);
	unavailable.length = 0;
	expect(await listDurableSessions(directory, { maxBytes: 1, onUnavailable })).toMatchObject([
		{ id: sessionId, revision: 0 },
	]);
	expect(unavailable).toHaveLength(2);
	expect(unavailable).toContainEqual({ familyPath: other.path, reason: "invalid" });
	const busy = await acquireFamily(directory, sessionId, path);
	onTestFinished(() => busy.release());
	unavailable.length = 0;
	expect(await listDurableSessions(directory, { ownershipOnly: true, onUnavailable })).toEqual([]);
	expect(unavailable).toContainEqual({ familyPath: path, reason: "busy" });
	await expect(acquireFamily(directory, sessionId, path)).rejects.toThrow(/writer/);
	await expect(
		listDurableSessions(directory, {
			onUnavailable() {
				throw new Error("observer failed");
			},
		}),
	).rejects.toThrow("observer failed");
	const cancel = new AbortController();
	await expect(
		listDurableSessions(directory, {
			signal: cancel.signal,
			onUnavailable() {
				cancel.abort(new Error("cancelled"));
			},
		}),
	).rejects.toThrow("cancelled");
	expect(await readFile(other.path)).toEqual(original);
});

it("未识别的族目录只报告路径，不读取或改写其内容", async () => {
	const { directory } = await fixture();
	const bad = join(directory, "not-a-key.pi");
	await mkdir(bad);
	await writeFile(join(bad, "private"), "untouched");
	await expect(listDurableSessions(directory)).rejects.toThrow(/Invalid Durable family/);
	const { unavailable, onUnavailable } = observe();
	expect(await listDurableSessions(directory, { onUnavailable })).toMatchObject([{ id: sessionId }]);
	expect(unavailable).toEqual([{ familyPath: join(bad, "session.sqlite"), reason: "invalid" }]);
	expect(await readFile(join(bad, "private"), "utf8")).toBe("untouched");
});

it.each(["register", "cleanup", "retire"])("临时副本 %s 强退后下一次读取不需要删除无凭据文件", async (stage) => {
	const { directory, path } = await fixture();
	const original = await readFile(path);
	const probe = `
		import fs from "node:fs/promises";
		import {syncBuiltinESMExports} from "node:module";
		import {basename} from "node:path";
		const [directory,id,stage]=process.argv.slice(1);
		const {open,unlink}=fs;
		fs.open=async(path,...args)=>{
			const handle=await open(path,...args);
			if(stage==="register"&&basename(path)==="owner"){
				await handle.writeFile("{");
				process.exit(77);
			}
			return handle;
		};
		fs.unlink=async path=>{
			await unlink(path);
			if((stage==="cleanup"&&basename(path)==="backup.sqlite")||(stage==="retire"&&basename(path)==="owner"))process.exit(77);
		};
		syncBuiltinESMExports();
		const {readFamily,familyKey}=await import("../src/storage/lease.ts");
		await readFamily(directory,familyKey(id),{},async()=>{});
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, directory, sessionId, stage], {
		cwd: import.meta.dirname,
		env: { SystemRoot: process.env.SystemRoot },
		encoding: "utf8",
		timeout: 10000,
	});
	expect(child.status, child.stderr).toBe(77);
	expect(await listDurableSessions(directory)).toMatchObject([{ id: sessionId, firstMessage: "original" }]);
	expect(await readFile(path)).toEqual(original);
	const remaining = await readdir(directory);
	expect(remaining).not.toContain(`.offline-${familyKey(sessionId)}`);
	for (const name of remaining) {
		if (name === ".pi-square-root" || name === basename(dirname(path))) continue;
		const other = join(directory, name);
		for (const file of await readdir(other))
			expect((await readFile(join(other, file))).length).toBeLessThanOrEqual(1);
	}
});

it("同一族的分支登记重复，即使回调可隔离坏族也必须拒绝", async () => {
	const { directory, path } = await fixture();
	const lease = await acquireFamily(directory, sessionId, path);
	onTestFinished(() => lease.release());
	const storage = await openNodeSqliteStorage(path);
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
	try {
		await harness.commit(async (tx) => {
			const identity = await tx.doc(owner, ROOT_CONVERSATION_ID);
			const branch = { sessionId: "branch", path: join(directory, "branch"), id: ROOT_CONVERSATION_ID, at: 1 };
			identity.forks = [branch, { ...branch }];
		}, ctx);
	} finally {
		await harness.close(ctx);
		await lease.release();
	}
	const { onUnavailable, unavailable } = observe();
	await expect(listDurableSessions(directory, { onUnavailable })).rejects.toThrow(/Conflicting Durable/);
	expect(unavailable).toEqual([]);
});

it("五千条已提交历史跨页定位、筛选和修订一致，不触发模型", async () => {
	const { directory, path, calls } = await fixture();
	const lease = await acquireFamily(directory, sessionId, path);
	onTestFinished(() => lease.release());
	const storage = await openNodeSqliteStorage(path);
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
	try {
		const first = await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 64, undefined, ctx);
		const assistant = first.items.find((entry) => entry.model?.[0]?.role === "assistant")?.model?.[0];
		if (assistant?.role !== "assistant") throw new Error("Missing seed reply");
		await harness.commit(async (tx) => {
			for (let index = 2; index < 5000; index++)
				await tx.appendEntry(ROOT_CONVERSATION_ID, {
					kind: "sample",
					model: [{ ...assistant, content: [{ type: "text", text: `reply-${index}` }] }],
				});
		}, ctx);
	} finally {
		await harness.close(ctx);
		await lease.release();
	}
	const start = await readDurableHistoryWindow(directory, sessionId, path, { offset: 60, limit: 128 });
	expect(start).toMatchObject({ total: 5000, nextOffset: 188, revision: 5000 });
	expect(start.entries).toHaveLength(128);
	const end = await readDurableHistoryWindow(directory, sessionId, path, { offset: 4999, revision: start.revision });
	expect(end.entries).toMatchObject([{ message: { content: [{ text: "reply-4999" }] } }]);
	expect(end.nextOffset).toBeUndefined();
	const selected = await readDurableHistoryWindow(directory, sessionId, path, {
		query: "REPLY-4999",
		revision: start.revision,
	});
	expect(selected.entries).toEqual(end.entries);
	expect(calls).toHaveLength(1);
}, 30000);
