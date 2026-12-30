import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type backup, DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	archiveDurableFamily,
	listDurableSessions,
	provisionDurableRecovery,
	readBoundDurableHistoryWindow,
	readDurableHistory,
	restoreDurableArchive,
	restoreDurableRecovery,
	verifyDurableFamilyBackup,
} from "../src/index.js";
import { acquireFamily, familyKey, readFamily } from "../src/storage/lease.js";
import { openQueue, sessionId } from "./queue-fixture.js";

// 只在文件系统改名和 SQLite 备份交界处注入故障；排他锁、快照、还原仍由原实现执行。
const fault = vi.hoisted(() => ({
	remove: undefined as ((name: string) => Promise<void>) | undefined,
	reserve: undefined as ((name: string) => Promise<void>) | undefined,
	move: undefined as ((from: string, to: string) => Promise<void>) | undefined,
	afterBackup: undefined as ((to: string) => Promise<void>) | undefined,
}));
vi.mock("node:sqlite", async (original) => {
	const native = await original<{ backup: typeof backup }>();
	const snapshot: typeof backup = async (db, path, options) => {
		const pages = await native.backup(db, path, options);
		if (typeof path === "string") await fault.afterBackup?.(path);
		return pages;
	};
	return { ...native, backup: snapshot };
});
vi.mock("node:fs/promises", async (original) => {
	const native = await original<typeof fs>();
	const rename: typeof fs.rename = async (from, to) => {
		if (typeof from === "string" && typeof to === "string") await fault.move?.(from, to);
		return native.rename(from, to);
	};
	const writeFile: typeof fs.writeFile = async (path, data, options) => {
		if (typeof path === "string" && dirname(path).includes(".preparing-")) await fault.reserve?.(basename(path));
		return native.writeFile(path, data, options);
	};
	const unlink: typeof fs.unlink = async (path) => {
		if (typeof path === "string" && basename(dirname(path)).startsWith(".offline-"))
			await fault.remove?.(basename(path));
		return native.unlink(path);
	};
	return { ...native, rename, writeFile, unlink };
});

async function files(path: string) {
	const dir = dirname(path);
	return Promise.all((await fs.readdir(dir)).sort().map(async (name) => [name, await fs.readFile(join(dir, name))]));
}

async function fixture() {
	const root = await fs.mkdtemp(join(import.meta.dirname, ".scratch-test-"));
	onTestFinished(async () => {
		fault.remove = undefined;
		fault.reserve = undefined;
		fault.move = undefined;
		fault.afterBackup = undefined;
		await fs.rm(root, { recursive: true, force: true });
	});
	const { host, session, calls } = await openQueue(root);
	onTestFinished(() => host.close());
	const path = session.sessionPath!;
	const input = { text: "seed", messageId: "seed" };
	const receipt = await session.prompt(input);
	const history = session.readHistory();
	await host.close();
	const before = await files(path);
	const scratch = join(root, `.offline-${familyKey(sessionId)}`);
	const verify = (signal?: AbortSignal) => verifyDurableFamilyBackup(root, sessionId, path, { signal });
	return { root, path, input, receipt, history, calls, before, scratch, verify };
}

it("并行预留遇到失败时等全部在途写退出再交锁，不复制正文或发布残槽", async () => {
	const { root, path, before, history, scratch } = await fixture();
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	let overlap = false;
	let reserving = false;
	fault.reserve = async (name) => {
		if (name === "source.sqlite") {
			reserving = true;
			await blocked;
			reserving = false;
		} else if (name === "backup.sqlite") {
			overlap = reserving;
			throw new Error("reservation failed");
		}
	};
	let settled = false;
	const result = readDurableHistory(root, sessionId, path)
		.then(
			() => "unexpected history",
			(error: Error) => error.message,
		)
		.finally(() => {
			settled = true;
		});
	try {
		await expect.poll(() => overlap).toBe(true);
		await expect(acquireFamily(root, sessionId, path)).rejects.toThrow(/writer/);
		expect(settled).toBe(false);
	} finally {
		release();
		await result;
		fault.reserve = undefined;
	}
	expect(await result).toBe("reservation failed");
	await expect(fs.lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await files(path)).toEqual(before);
	expect(await readDurableHistory(root, sessionId, path)).toEqual(history);
});

it("并行回收失败要等在途删除结束才交锁，留下凭据供下次重开核实", async () => {
	const { root, path, before, history, scratch } = await fixture();
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	let pending = false;
	let overlap = false;
	let failed: string | undefined;
	fault.remove = async (name) => {
		if (!pending) {
			pending = true;
			await blocked;
			pending = false;
		} else if (!failed) {
			failed = name;
			overlap = true;
			throw new Error("cleanup failed");
		}
	};
	const result = readDurableHistory(root, sessionId, path).then(
		() => "unexpected history",
		(error: Error) => error.message,
	);
	try {
		await expect.poll(() => overlap).toBe(true);
		await expect(acquireFamily(root, sessionId, path)).rejects.toThrow(/writer/);
	} finally {
		release();
		await result;
		fault.remove = undefined;
	}
	expect(await result).toBe("cleanup failed");
	expect((await fs.readdir(scratch)).sort()).toEqual(["owner", failed].sort());
	expect(await readDurableHistory(root, sessionId, path)).toEqual(history);
	await expect(fs.lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await files(path)).toEqual(before);
});

it("普通读取与重开不占还原槽，整族还原演练必须取得该槽", async () => {
	const { root, path, history, before, verify } = await fixture();
	fault.reserve = async (name) => {
		if (name.startsWith("restore.sqlite")) throw new Error("restore unavailable");
	};
	expect(await readDurableHistory(root, sessionId, path)).toEqual(history);
	expect(await listDurableSessions(root, { ownershipOnly: true })).toMatchObject([{ id: sessionId }]);
	await expect(verify()).rejects.toThrow("restore unavailable");
	expect(await files(path)).toEqual(before);
	const reopened = await openQueue(root, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(reopened.session.readHistory()).toEqual(history);
	expect(reopened.calls).toEqual([]);
	await reopened.host.close();
	fault.reserve = undefined;
	await expect(verify()).resolves.toMatchObject([{ id: sessionId }]);
});

it("绑定窗口每次只取得一份备份，取消不交付或遗留临时槽", async () => {
	const { root, path, history, before, calls } = await fixture();
	const binding = { cwd: root, agentId: "queue", revision: "r1" };
	let copies = 0;
	fault.afterBackup = async () => {
		copies++;
	};
	const page = await readBoundDurableHistoryWindow(root, sessionId, path, binding);
	expect(page.entries).toEqual(history);
	expect(copies).toBe(1);
	const mutable = { ...binding, revision: "wrong" };
	const denied = readBoundDurableHistoryWindow(root, sessionId, path, mutable);
	mutable.revision = binding.revision;
	await expect(denied).rejects.toThrow(/binding/);
	const controller = new AbortController();
	fault.afterBackup = async () => controller.abort(new Error("window cancelled"));
	await expect(
		readBoundDurableHistoryWindow(root, sessionId, path, binding, { signal: controller.signal }),
	).rejects.toThrow("window cancelled");
	expect((await fs.readdir(root)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(1);
	fault.afterBackup = undefined;
	expect(await readBoundDurableHistoryWindow(root, sessionId, path, binding)).toEqual(page);
});

it("绑定尾页只取得一次静止备份，备份后取消时不交付结果", async () => {
	const { root, path, history, before } = await fixture();
	const binding = { cwd: root, agentId: "queue", revision: "r1" };
	let copies = 0;
	fault.afterBackup = async () => {
		copies++;
	};
	const tail = await readBoundDurableHistoryWindow(root, sessionId, path, binding, { tail: true, limit: 1 });
	expect(tail.entries).toEqual(history.slice(-1));
	expect(copies).toBe(1);
	const controller = new AbortController();
	fault.afterBackup = async () => controller.abort(new Error("tail cancelled"));
	await expect(
		readBoundDurableHistoryWindow(root, sessionId, path, binding, { tail: true, signal: controller.signal }),
	).rejects.toThrow("tail cancelled");
	expect((await fs.readdir(root)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	expect(await files(path)).toEqual(before);
});

function blockMove(
	scratch: string,
	stage: "promote" | "retire",
	code: string,
	inject?: (from: string, to: string) => Promise<void>,
) {
	let stopped = false;
	fault.move = async (from, to) => {
		if (stopped || (stage === "promote" ? to !== scratch : from !== scratch)) return;
		stopped = true;
		await inject?.(from, to);
		throw Object.assign(new Error(`rename ${code}`), { code });
	};
}

it.each(["promote", "retire"] as const)("临时槽 %s 短暂占用只恢复同一次改名，不重放读取或调度", async (stage) => {
	const { root, path, scratch, before, input, receipt, history, calls, verify } = await fixture();
	const snapshots: string[] = [];
	blockMove(scratch, stage, stage === "promote" ? "EPERM" : "EBUSY", async (from) => {
		await expect(acquireFamily(root, sessionId, path)).rejects.toThrow(/writer/);
		snapshots.push(await fs.readFile(join(from, "owner"), "utf8"));
	});
	if (process.platform !== "win32") {
		await expect(verify()).rejects.toThrow(/rename/);
	} else {
		await expect(verify()).resolves.toMatchObject([{ id: sessionId, firstMessage: "seed" }]);
		expect((await fs.readdir(root)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	}
	expect(snapshots).toHaveLength(1);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(1);
	const reopened = await openQueue(root, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(reopened.session.readHistory()).toEqual(history);
	expect(await reopened.session.prompt(input)).toMatchObject({ status: "completed", turnId: receipt.turnId });
	expect(reopened.calls).toEqual([]);
});

it("退休被短时占用时不重复执行离线回调，失败仍可交锁", async () => {
	const { root, path, scratch, before } = await fixture();
	const seen: string[] = [];
	blockMove(scratch, "retire", "EACCES");
	const value = readFamily(root, familyKey(sessionId), {}, async (copy) => {
		seen.push(copy);
		return "snapshot";
	});
	if (process.platform === "win32") await expect(value).resolves.toBe("snapshot");
	else await expect(value).rejects.toMatchObject({ code: "EACCES" });
	expect(seen).toEqual([join(scratch, "backup.sqlite")]);
	expect(await files(path)).toEqual(before);
	expect(await readDurableHistory(root, sessionId, path)).toHaveLength(2);
});

it.each(["promote", "retire"] as const)("临时槽 %s 改名等待期间目标出现，必须保留占用者且不交付", async (stage) => {
	const { path, scratch, before, verify } = await fixture();
	let blocker = "";
	blockMove(scratch, stage, "EPERM", async (_from, to) => {
		blocker = to;
		await fs.mkdir(to);
	});
	await expect(verify()).rejects.toMatchObject({ code: process.platform === "win32" ? "EEXIST" : "EPERM" });
	expect(await fs.readdir(blocker)).toEqual([]);
	expect(await files(path)).toEqual(before);
});

it.each(["owner", "directory", "placeholder", "source", "lock", "unknown"])(
	"晋级占用期间 %s 被替换时不能重用或自动清理",
	async (change) => {
		const { root, path, scratch, verify } = await fixture();
		let staging = "";
		blockMove(scratch, "promote", "EPERM", async (from) => {
			staging = from;
			if (change === "unknown") return fs.writeFile(join(from, "keep"), "not owned");
			if (change === "lock") return fs.link(join(dirname(path), "writer.lock"), join(root, "duplicate-lock"));
			if (change === "directory") {
				const old = join(root, "prior");
				await fs.rename(from, old);
				await fs.mkdir(from);
				for (const file of await fs.readdir(old)) await fs.rename(join(old, file), join(from, file));
				return;
			}
			const target =
				change === "owner" ? join(from, "owner") : change === "placeholder" ? join(from, "restore.sqlite") : path;
			await fs.rename(target, join(root, "original"));
			await fs.copyFile(join(root, "original"), target);
		});
		await expect(verify()).rejects.toThrow(
			process.platform === "win32"
				? /Changed Durable|alias rejected|unowned Durable|source changed/
				: "rename EPERM",
		);
		if (change === "lock") expect((await fs.lstat(join(root, "duplicate-lock"))).nlink).toBe(2);
		expect(await fs.readdir(staging)).toContain("owner");
		await expect(fs.lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
	},
);

it("取消晋级等待不会复制数据、覆盖目标或取消后续读取", async () => {
	const { root, path, scratch, before, verify } = await fixture();
	const cancellation = new AbortController();
	blockMove(scratch, "promote", "EPERM", async () => cancellation.abort(new Error("cancel promotion")));
	await expect(verify(cancellation.signal)).rejects.toThrow(
		process.platform === "win32" ? "cancel promotion" : "rename EPERM",
	);
	expect(await files(path)).toEqual(before);
	expect(await listDurableSessions(root)).toMatchObject([{ firstMessage: "seed" }]);
});

it("还原目标被另一族的硬链接替换时，拒绝在目标上执行 SQLite 备份", async () => {
	const { root, path, before, verify, scratch } = await fixture();
	const other = await acquireFamily(root, "unrelated");
	onTestFinished(() => other.release());
	const db = new DatabaseSync(other.path);
	try {
		db.exec("CREATE TABLE other (value TEXT); INSERT INTO other VALUES ('untouched')");
	} finally {
		db.close();
	}
	await other.publish();
	await other.release();
	const original = await files(other.path);
	const digest = async () =>
		createHash("sha256")
			.update(await fs.readFile(other.path))
			.digest("hex");
	const beforeDigest = await digest();
	fault.afterBackup = async (target) => {
		if (basename(target) !== "backup.sqlite") return;
		const restore = join(scratch, "restore.sqlite");
		await fs.unlink(restore);
		await fs.link(other.path, restore);
	};
	await expect(verify()).rejects.toThrow();
	expect(await digest()).toBe(beforeDigest);
	expect(await files(other.path)).toEqual(original);
	expect(await files(path)).toEqual(before);
	expect((await fs.lstat(join(scratch, "restore.sqlite"))).nlink).toBe(2);
});

it.each(["interrupt", "corrupt", "mismatch"])("还原 %s 不交付结果，临时副本回收后原会话可读取和续问", async (stage) => {
	const { root, path, before, verify, calls, history } = await fixture();
	fault.afterBackup = async (target) => {
		if (basename(target) !== "restore.sqlite") return;
		if (stage === "interrupt") throw new Error("restore interrupted");
		if (stage === "corrupt") return fs.writeFile(target, "not a database");
		// 只改不参与完整性检查的 application_id，避免可写打开引发 WAL/SHM 重建。
		const bytes = await fs.readFile(target);
		bytes.writeUInt32BE(47, 68);
		await fs.writeFile(target, bytes);
	};
	await expect(verify()).rejects.toThrow(
		stage === "interrupt" ? /restore interrupted/ : stage === "corrupt" ? /database|malformed/i : /backup mismatch/,
	);
	expect(await files(path)).toEqual(before);
	expect((await fs.readdir(root)).sort()).toEqual([".pi-square-root", basename(dirname(path))]);
	fault.afterBackup = undefined;
	await expect(verify()).resolves.toMatchObject([{ id: sessionId, firstMessage: "seed" }]);
	expect(calls).toHaveLength(1);
	const reopened = await openQueue(root, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(reopened.session.readHistory()).toEqual(history);
	expect(await reopened.session.prompt({ messageId: "new", text: "next" })).toMatchObject({ status: "completed" });
	expect(reopened.calls).toHaveLength(1);
});

it("存档已落盘但原租约尚未交还时取消，不发布收据；下一轮只用新收据恢复", async () => {
	const { root, path, scratch, before, history, calls } = await fixture();
	const binding = { cwd: root, agentId: "queue", revision: "r1" };
	const stop = new AbortController();
	fault.move = async (from) => {
		if (from === scratch) stop.abort(new Error("cancel archive"));
	};
	await expect(archiveDurableFamily(root, sessionId, binding, { signal: stop.signal })).rejects.toThrow(
		"cancel archive",
	);
	const archives = async () => (await fs.readdir(root)).filter((name) => name.includes(".archive-"));
	expect(await archives()).toHaveLength(1);
	fault.move = undefined;
	const receipt = await archiveDurableFamily(root, sessionId, binding);
	expect(await archives()).toHaveLength(2);
	const read = () => restoreDurableArchive(root, sessionId, binding, receipt);
	fault.afterBackup = async (target) => fs.writeFile(target, "interrupted");
	await expect(read()).rejects.toThrow(/archive receipt mismatch/);
	fault.afterBackup = undefined;
	expect(await read()).toEqual([{ id: sessionId, history }]);
	expect(await files(path)).toEqual(before);
	expect(calls).toHaveLength(1);
});

it("灾备预置退休前取消不交付收据，重新预置不认领孤立映像，恢复临时槽不留收据摘要", async () => {
	const { root, history, calls } = await fixture();
	const binding = { cwd: root, agentId: "queue", revision: "r1" };
	const archive = await archiveDurableFamily(root, sessionId, binding);
	const recovery = await fs.mkdtemp(join(import.meta.dirname, ".recovery-"));
	onTestFinished(() => fs.rm(recovery, { recursive: true, force: true }));
	const stop = new AbortController();
	fault.move = async (from) => {
		if (!from.includes(".preparing-") && from.includes(".recover-")) stop.abort(new Error("cancel recovery"));
	};
	await expect(
		provisionDurableRecovery(root, recovery, sessionId, binding, archive, { signal: stop.signal }),
	).rejects.toThrow("cancel recovery");
	const images = async () => (await fs.readdir(recovery)).filter((name) => name.includes(".recovery-"));
	const orphaned = await images();
	expect(orphaned).toHaveLength(1);
	fault.move = undefined;
	const receipt = await provisionDurableRecovery(root, recovery, sessionId, binding, archive);
	expect(await images()).toHaveLength(2);
	expect(orphaned[0]).not.toContain(receipt.id);
	let marker: string | undefined;
	fault.afterBackup = async (target) => {
		marker = await fs.readFile(join(dirname(target), "owner"), "utf8");
	};
	expect(await restoreDurableRecovery(root, recovery, sessionId, binding, receipt)).toEqual([
		{ id: sessionId, history },
	]);
	expect(marker).toBeDefined();
	expect(marker).not.toContain(receipt.digest);
	expect(calls).toHaveLength(1);
});

it.runIf(process.platform === "win32").each(["busy", "replace", "marker", "persistent"])(
	"恢复临时库删除受阻时仅重核本次占位并有限重试：%s",
	async (stage) => {
		const { root, history, calls } = await fixture();
		const binding = { cwd: root, agentId: "queue", revision: "r1" };
		const archive = await archiveDurableFamily(root, sessionId, binding);
		const recovery = await fs.mkdtemp(join(import.meta.dirname, ".recovery-"));
		onTestFinished(() => fs.rm(recovery, { recursive: true, force: true }));
		const receipt = await provisionDurableRecovery(root, recovery, sessionId, binding, archive);
		const original = await fs.readdir(recovery);
		let scratch = "";
		let copies = 0;
		let attempts = 0;
		fault.afterBackup = async (target) => {
			scratch = dirname(target);
			copies++;
		};
		fault.remove = async (name) => {
			if (name !== "source.sqlite") return;
			attempts++;
			if (attempts > 1 && stage !== "persistent") return;
			if (stage === "marker") await fs.writeFile(join(scratch, "owner"), "changed");
			if (stage === "replace") {
				const file = join(scratch, name);
				await fs.rename(file, join(recovery, "original"));
				await fs.writeFile(file, "replacement", { flag: "wx" });
			}
			throw Object.assign(new Error("delete busy"), { code: "EBUSY" });
		};
		const read = restoreDurableRecovery(root, recovery, sessionId, binding, receipt);
		if (stage === "busy") {
			await expect(read).resolves.toEqual([{ id: sessionId, history }]);
			expect(await fs.readdir(recovery)).toEqual(original);
			expect(attempts).toBe(2);
		} else {
			await expect(read).rejects.toThrow(stage === "persistent" ? /delete busy/ : /scratch (file|proof)/);
			expect((await fs.readdir(scratch)).sort()).toEqual(["owner", "source.sqlite"]);
			if (stage === "replace") expect(await fs.readFile(join(scratch, "source.sqlite"), "utf8")).toBe("replacement");
			expect(attempts).toBe(stage === "persistent" ? 5 : 1);
		}
		expect(copies).toBe(1);
		expect(calls).toHaveLength(1);
	},
);

it("退休等待期间原族增添相邻文件，不得交付之前的快照", async () => {
	const { scratch, verify, path } = await fixture();
	const adjacent = `${path}-journal`;
	blockMove(scratch, "retire", "EBUSY", async () => fs.writeFile(adjacent, "unexpected", { flag: "wx" }));
	await expect(verify()).rejects.toThrow(process.platform === "win32" ? /source changed/ : "rename EBUSY");
	expect(await fs.readFile(adjacent, "utf8")).toBe("unexpected");
});

it("非短时错误不重试，保留临时空占位但下一轮仍能使用原族", async () => {
	const { scratch, verify, root, path, before } = await fixture();
	blockMove(scratch, "promote", "EXDEV");
	await expect(verify()).rejects.toMatchObject({ code: "EXDEV" });
	const name = (await fs.readdir(root)).find((item) => item.includes(".preparing-"));
	if (!name) throw new Error("Missing staging directory");
	const staging = join(root, name);
	for (const file of await fs.readdir(staging))
		if (file !== "owner") expect((await fs.lstat(join(staging, file))).size).toBe(0);
	await expect(verify()).resolves.toMatchObject([{ id: sessionId }]);
	expect(await files(path)).toEqual(before);
});

it("持续占用时退休失败仍保留有效凭据，释放后下次读取可核验回收", async () => {
	const { scratch, verify, before, path } = await fixture();
	fault.move = async (from) => {
		if (from === scratch) throw Object.assign(new Error("still busy"), { code: "EPERM" });
	};
	await expect(verify()).rejects.toThrow("still busy");
	expect(await fs.readdir(scratch)).toEqual(["owner"]);
	expect(await files(path)).toEqual(before);
	fault.move = undefined;
	await expect(verify()).resolves.toMatchObject([{ firstMessage: "seed" }]);
	await expect(fs.lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
});
