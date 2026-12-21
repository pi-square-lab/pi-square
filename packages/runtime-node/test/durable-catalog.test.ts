import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FileConversationRepository } from "../src/conversation/index.js";
import { createMixedSessionDirectory, type DurableCatalogRow } from "../src/durable.js";
import { nodeRuntimeQueueSidecarStore } from "../src/host/runtime-host-services.js";

async function setup() {
	const directory = await mkdtemp(join(import.meta.dirname, ".mixed-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const cwd = directory;
	const repo = new FileConversationRepository({ rootDir: directory });
	await repo.create({ cwd, sessionId: "native", createdAt: 10 });
	await repo.append("native", 0, [
		{ type: "turn.started", sessionId: "native", turnId: "incomplete", snapshotId: "r1", timestamp: 11 },
		{
			type: "message.appended",
			sessionId: "native",
			turnId: "incomplete",
			timestamp: 12,
			message: { role: "user", content: "pending", timestamp: 12 },
		},
	]);
	const path = repo.resolveConversationPath("native");
	await repo.close();
	const calls: string[] = [];
	const durablePath = join(directory, `${"a".repeat(64)}.pi`, "session.sqlite");
	const row: DurableCatalogRow = {
		id: "pi",
		familyId: "pi",
		familyPath: durablePath,
		path: durablePath,
		firstMessage: "prompt",
		modifiedAt: 12,
		cwd,
	};
	const rows = [row];
	const options = {
		cwd,
		directory,
		newSessions: "durable" as const,
		kernel: {
			async createAssembly() {
				calls.push("kernel");
				throw new Error("old unavailable");
			},
		},
		durable: {
			async createAssembly() {
				calls.push("durable");
				throw new Error("new unavailable");
			},
		},
		async isDurableFamilyReserved() {
			return false;
		},
		async listDurable() {
			return rows;
		},
		async readDurable() {
			throw new Error("Never read an active family offline");
		},
	};
	const mixed = createMixedSessionDirectory(options);
	const request = {
		sessionId: "native",
		cwd,
		executionMode: "sandbox" as const,
		sessionPath: path,
		getSessionId: () => undefined,
	};
	return { mixed, options, cwd, directory, row, rows, path, request, calls };
}

it("并发切换新建默认值时，两个宿主不能同时发布相同 ID", async () => {
	const { options, request, calls } = await setup();
	let entered!: () => void;
	let finish!: () => void;
	const published = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const first = createMixedSessionDirectory({
		...options,
		durable: {
			async createAssembly() {
				entered();
				await gate;
				throw new Error("bind failed");
			},
		},
	});
	const second = createMixedSessionDirectory({ ...options, newSessions: "kernel" });
	const input = { ...request, sessionPath: undefined, sessionId: "new" };
	const opening = first.backend.createAssembly(input);
	await published;
	try {
		await expect(second.backend.createAssembly(input)).rejects.toThrow();
	} finally {
		finish();
		await expect(opening).rejects.toThrow("bind failed");
	}
	expect(calls).toEqual([]);
	// RPC 失败不能证明另一端未写入；退出后同一身份仍须留给核查，无关身份可继续创建。
	await expect(second.backend.createAssembly(input)).rejects.toThrow();
	expect(calls).toEqual([]);
	await expect(second.backend.createAssembly({ ...input, sessionId: "different" })).rejects.toThrow("old unavailable");
	expect(calls).toEqual(["kernel"]);
});

it.each([true, false])("中断 JSONL 和队列原样读取；暂停=%s，不按新默认值重试", async (paused) => {
	const { mixed, cwd, path, request, calls } = await setup();
	const queue = {
		paused,
		entries: paused
			? [{ id: "a", attachments: [{ kind: "file", path: "a" }] }, { kind: "context_compaction" }, { id: "b" }]
			: [],
	};
	await nodeRuntimeQueueSidecarStore.write(path, queue);
	const before = await readFile(path);
	expect(await mixed.catalog.listProjects()).toEqual([{ cwd, sessionCount: 2 }]);
	expect(await mixed.readHistory(path)).toMatchObject([{ message: { role: "user", content: "pending" } }]);
	await expect(mixed.backend.createAssembly(request)).rejects.toThrow("old unavailable");
	expect(calls).toEqual(["kernel"]);
	expect(await readFile(path)).toEqual(before);
	expect(await nodeRuntimeQueueSidecarStore.read(path)).toEqual(queue);
	await mixed.catalog.renameSession(path, "renamed");
	expect(await mixed.catalog.listSessions(cwd)).toContainEqual(expect.objectContaining({ path, name: "renamed" }));
});

it("旧版嵌套分支保留活动叶，不可重命名、写入或删除", async () => {
	const { mixed, request, directory, cwd, calls } = await setup();
	const path = join(directory, "legacy.jsonl");
	const timestamp = "2026-01-01T00:00:00.000Z";
	const lines = [
		{ type: "session", version: 3, id: "legacy", timestamp, cwd },
		...[
			["root", null],
			["first", "root"],
			["nested", "first"],
			["other", "root"],
			["leaf", "first"],
		].map(([id, parentId]) => ({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content: id, timestamp: 1 },
		})),
	]
		.map((value) => JSON.stringify(value))
		.join("\n");
	await writeFile(path, lines);
	expect((await mixed.readHistory(path)).map((row) => (row.type === "message" ? row.entryId : null))).toEqual([
		"root",
		"first",
		"leaf",
	]);
	expect(await mixed.access.resolve(path)).toEqual({ readHistory: true, rename: false, resume: false, delete: false });
	await expect(mixed.catalog.renameSession(path, "changed")).rejects.toThrow();
	await expect(mixed.catalog.deleteSessionArtifacts(path)).rejects.toThrow();
	await expect(mixed.backend.createAssembly({ ...request, sessionPath: path, sessionId: "legacy" })).rejects.toThrow();
	expect(calls).toEqual([]);
	expect(await readFile(path, "utf8")).toBe(lines);
});

it("混合目录拒绝未知路径、同 ID、损坏、跨项目和不匹配身份；无后端被试写", async () => {
	const { mixed, cwd, path, request, calls, rows, row } = await setup();
	for (const sessionPath of ["", join(cwd, "unowned"), row.path])
		await expect(mixed.backend.createAssembly({ ...request, sessionPath })).rejects.toThrow();
	await expect(mixed.catalog.listSessions(cwd, join(cwd, ".."))).rejects.toThrow();
	rows.push({ ...row, id: "native" });
	await expect(mixed.catalog.deleteSessionArtifacts(path)).rejects.toThrow("Conflicting");
	await expect(mixed.backend.createAssembly(request)).rejects.toThrow("Conflicting");
	rows.pop();
	await writeFile(path, "{broken");
	await expect(mixed.catalog.renameSession(path, "changed")).rejects.toThrow();
	expect(await readFile(path, "utf8")).toBe("{broken");
	expect(calls).toEqual([]);
});

it("只向持锁 Worker 读取活动族；删除同族分支不能影响原会话", async () => {
	const { row, options, directory } = await setup();
	const branch = { ...row, id: "fork", path: join(directory, "branch") };
	const mixed = createMixedSessionDirectory({
		...options,
		activeFamilies: () => [
			{
				rows: [row, branch],
				read(id) {
					expect(id).toBe("fork");
					return [];
				},
			},
		],
		async listDurable(_root, { activeFamilyPaths }) {
			expect(activeFamilyPaths).toEqual([row.path]);
			return [];
		},
	});
	expect(await mixed.readHistory(branch.path)).toEqual([]);
	await expect(mixed.catalog.deleteSessionArtifacts(branch.path)).rejects.toThrow("Family deletion unavailable");
	expect(await mixed.catalog.ownsSession(row.path)).toBe(true);
});
