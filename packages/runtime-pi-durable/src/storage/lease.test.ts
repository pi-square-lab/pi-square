import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, onTestFinished, vi } from "vitest";
import { acquireFamily, familyKey, readFamily } from "./lease.js";

const sessionId = "isolated";

async function trial() {
	const directory = await mkdtemp(join(import.meta.dirname, ".lease-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const root = join(directory, "families");
	const writer = await acquireFamily(root, sessionId);
	onTestFinished(() => writer.release());
	const harness = await Harness.open(
		await openNodeSqliteStorage(writer.path),
		{
			models: createModels(),
			registry: createRegistry(),
		},
		context,
	);
	onTestFinished(() => harness.close(context));
	await harness.root(context);
	await writer.publish();
	return {
		root,
		path: writer.path,
		open: () => acquireFamily(root, sessionId, writer.path),
		async close() {
			await harness.close(context);
			await writer.release();
		},
	};
}

async function files(directory: string) {
	const names = (await readdir(directory)).sort();
	return Promise.all(names.map(async (name) => [name, await readFile(join(directory, name))]));
}

function contender(root: string, path: string) {
	// 真实进程不经过 Vitest 模块缓存；取得写权后只提交一条显示记录并在关闭前强退。
	const probe = `
		import { acquireFamily } from "./lease.ts";
		import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
		import { createModels } from "@earendil-works/pi-ai";
		import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
		import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
		const lease = await acquireFamily(...process.argv.slice(1)).catch(error => {
			if (error.message === "Durable family already has a writer") process.exit(75);
			throw error;
		});
		const harness = await Harness.open(await openNodeSqliteStorage(lease.path), {
			models: createModels(), registry: createRegistry()
		}, ctx);
		const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
		await root.submit({type: "write", entry: {kind: "test.committed", data: "from-wal"}}, ctx);
		process.exit(77);
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root, sessionId, path], {
		cwd: import.meta.dirname,
		env: { SystemRoot: process.env.SystemRoot },
		encoding: "utf8",
		timeout: 10_000,
	});
	if (child.error) throw child.error;
	if (child.status !== 75 && child.status !== 77) throw new Error(child.stderr);
	return child.status;
}

it("跨进程写者互斥；关闭后交接，强退的已提交 WAL 只在隔离副本恢复", async () => {
	const family = await trial();
	const { root, path } = family;
	await expect(family.open()).rejects.toThrow(/already has a writer/);
	expect(contender(root, path)).toBe(75);
	await family.close();
	expect(contender(root, path)).toBe(77);
	const before = await files(dirname(path));
	expect(before.map(([name]) => name)).toContain("session.sqlite-wal");
	const lease = await family.open();
	onTestFinished(() => lease.release());
	const entries = await lease.offline(async (copy) => {
		expect(dirname(copy)).not.toBe(dirname(path));
		const reader = await Harness.open(
			await openNodeSqliteStorage(copy),
			{
				models: createModels(),
				registry: createRegistry(),
				readOnly: true,
			},
			context,
		);
		try {
			const conversation = await reader.conversation(ROOT_CONVERSATION_ID, context);
			if (!conversation) throw new Error("Missing durable root");
			return await conversation.entries({}, 10, undefined, context);
		} finally {
			await reader.close(context);
		}
	});
	expect(entries.items).toMatchObject([{ kind: "test.committed", data: "from-wal" }]);
	await lease.release();
	expect(await files(dirname(path))).toEqual(before);
}, 25_000);

it("离线回调仍在使用副本时延迟交还租约，回调异常清理副本而不改源目录", async () => {
	const family = await trial();
	await family.close();
	const before = await files(dirname(family.path));
	const lease = await family.open();
	onTestFinished(() => lease.release());
	let released: Promise<void> | undefined;
	await expect(
		lease.offline(async () => {
			released = lease.release();
			await expect(family.open()).rejects.toThrow(/already has a writer/);
			throw new Error("offline failure");
		}),
	).rejects.toThrow("offline failure");
	await released;
	await expect(lease.publish()).rejects.toThrow(/released/);
	expect((await readdir(family.root)).sort()).toEqual([".pi-square-root", basename(dirname(family.path))]);
	expect(await files(dirname(family.path))).toEqual(before);
	await (await family.open()).release();
});

function failLockClose() {
	const nativeClose = DatabaseSync.prototype.close;
	let blocked: DatabaseSync | undefined;
	const close = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (this: DatabaseSync) {
		if (!blocked && basename(this.location() ?? "") === "writer.lock") {
			blocked = this;
			throw new Error("lock close failed");
		}
		return nativeClose.call(this);
	});
	onTestFinished(() => {
		close.mockRestore();
		if (blocked?.isOpen) blocked.close();
	});
	return () => blocked;
}

it.each([false, true])("控制锁关闭失败只重试原锁，不再开放旧租约或重复读取（离线=%s）", async (offline) => {
	const family = await trial();
	await family.close();
	const before = await files(dirname(family.path));
	const lease = offline ? undefined : await family.open();
	const blocked = failLockClose();
	let reads = 0;
	const operation = lease ? lease.release() : readFamily(family.root, familyKey(sessionId), {}, async () => ++reads);
	await expect(operation).rejects.toThrow("lock close failed");
	expect(blocked()?.isTransaction).toBe(true);
	if (lease) {
		await expect(lease.offline(async () => ++reads)).rejects.toThrow(/released/);
		await expect(Promise.all([lease.release(), lease.release()])).resolves.toEqual([undefined, undefined]);
	}
	const next = await family.open();
	onTestFinished(() => next.release());
	expect(blocked()?.isOpen).toBe(false);
	await expect(family.open()).rejects.toThrow(/already has a writer/);
	await next.release();
	expect(reads).toBe(offline ? 1 : 0);
	expect(await files(dirname(family.path))).toEqual(before);
});

it.each(["acquire", "owner", "offline"])("%s 与交锁均失败时保留两个错误，下次只回收原锁", async (stage) => {
	const family = await trial();
	await family.close();
	const scratch = join(family.root, `.offline-${familyKey(sessionId)}`);
	if (stage === "acquire") await mkdir(scratch);
	const blocked = failLockClose();
	const refuse = async () => {
		throw new Error("read failed");
	};
	const operation =
		stage === "offline"
			? readFamily(family.root, familyKey(sessionId), {}, refuse)
			: acquireFamily(family.root, sessionId, family.path, refuse);
	await expect(operation).rejects.toMatchObject({
		errors: [
			{ message: stage === "acquire" ? "Unverified Durable scratch directory" : "read failed" },
			{ message: "lock close failed" },
		],
	});
	expect(blocked()?.isTransaction).toBe(true);
	if (stage === "acquire") await rmdir(scratch);
	await (await family.open()).release();
	expect(blocked()?.isOpen).toBe(false);
});

it("拒绝重建、跨会话路径、别名、旧格式与未发布库", async () => {
	const family = await trial();
	await family.close();
	const { root, path } = family;
	await expect(acquireFamily(root, sessionId)).rejects.toMatchObject({ code: "EEXIST" });
	await expect(acquireFamily(root, "other", path)).rejects.toThrow(/Unowned/);
	const old = join(root, "old.jsonl");
	await writeFile(old, "legacy");
	await expect(acquireFamily(root, sessionId, old)).rejects.toThrow(/Unowned/);
	expect(await readFile(old, "utf8")).toBe("legacy");
	const alias = join(dirname(root), "alias");
	await symlink(root, alias, "junction");
	await expect(acquireFamily(alias, sessionId, path.replace(root, alias))).rejects.toThrow(/alias/);
	await link(path, join(root, "alias.sqlite"));
	await expect(family.open()).rejects.toThrow(/alias/);
	const incomplete = await acquireFamily(root, "not-published");
	await incomplete.release();
	await expect(acquireFamily(root, "not-published", incomplete.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("隔离读取期间源文件集变化时拒绝交付旧结果", async () => {
	const family = await trial();
	await family.close();
	const lease = await family.open();
	onTestFinished(() => lease.release());
	await expect(
		lease.offline(async () => {
			await writeFile(`${family.path}-wal`, "unexpected sidecar");
			return "stale";
		}),
	).rejects.toThrow(/source changed/);
	expect((await readdir(family.root)).sort()).toEqual([".pi-square-root", basename(dirname(family.path))]);
});

it("取得排他后若标记被替换，不交付副本", async () => {
	const family = await trial();
	await family.close();
	const lease = await family.open();
	onTestFinished(() => lease.release());
	await writeFile(join(dirname(family.path), "format.json"), "{}");
	await expect(lease.offline(async () => "stale")).rejects.toThrow(/unowned Durable format/);
});

it("拒绝旧 SQLite schema 而不在源目录迁移，格式版本不匹配也不尝试打开", async () => {
	const family = await trial();
	await family.close();
	const db = new DatabaseSync(family.path);
	try {
		db.exec("UPDATE durable_schema SET version = 2");
	} finally {
		db.close();
	}
	const directory = dirname(family.path);
	const before = await files(directory);
	await expect(family.open()).rejects.toThrow(/Unsupported Durable SQLite schema/);
	expect(await files(directory)).toEqual(before);
	await writeFile(join(directory, "format.json"), JSON.stringify({ format: "different" }));
	await expect(family.open()).rejects.toThrow(/unowned Durable format/);
});
