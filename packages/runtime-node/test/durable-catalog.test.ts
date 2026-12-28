import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ConversationDocument, createEmptyConversationDocument } from "@tengen/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { FileConversationRepository } from "../src/conversation/index.js";
import {
	createDurableLoopback,
	createDurablePeer,
	createMixedSessionDirectory,
	type DurableCatalogRow,
	IncompleteSessionOwnershipError,
	type MixedDirectoryOptions,
} from "../src/durable.js";
import { remotePorts } from "../src/durable-session/control.js";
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

it("同一目录受信选择仅用于新建；按原身份重开不触发选择或正文预览", async () => {
	const { options, row, path, request, calls } = await setup();
	const chosen: string[] = [];
	const mixed = createMixedSessionDirectory({
		...options,
		newSessions: (id) => {
			chosen.push(id);
			return id === "special" ? "durable" : "kernel";
		},
		listDurable: async (_, query) => {
			expect(query.ownershipOnly).toBe(true);
			return [row];
		},
	});
	for (const sessionId of ["special", "other"])
		await expect(mixed.backend.createAssembly({ ...request, sessionId, sessionPath: undefined })).rejects.toThrow(
			"unavailable",
		);
	expect(await mixed.resolveDurable(row.path)).toEqual(row);
	expect(await mixed.resolveDurable(path)).toBeUndefined();
	await expect(mixed.backend.createAssembly({ ...request, sessionPath: row.path, sessionId: row.id })).rejects.toThrow(
		"new unavailable",
	);
	expect(calls).toEqual(["durable", "kernel", "durable"]);
	expect(new Set(chosen)).toEqual(new Set(["special", "other"]));
});

it.each(["busy", "invalid", "capacity"] as const)(
	"未确定归属的 %s 族不阻断精确历史，禁止改写与跨格式接管",
	async (reason) => {
		const { options, row, path, request, calls } = await setup();
		const problems: string[] = [];
		const mixed = createMixedSessionDirectory({
			...options,
			onUnavailable: (p) => problems.push(p.reason),
			listDurable: async (_, query) => {
				query.onUnavailable?.({ familyPath: row.path, reason });
				return [];
			},
		});
		expect((await mixed.catalog.listSessions(request.cwd)).map((r) => r.id)).toEqual(["native"]);
		expect(problems).toEqual([reason]);
		expect(await mixed.readHistory(path)).toMatchObject([{ message: { content: "pending" } }]);
		expect(await mixed.access.resolve(path)).toEqual({
			readHistory: true,
			resume: false,
			rename: false,
			delete: false,
		});
		await expect(mixed.catalog.renameSession(path, "other")).rejects.toThrow("Incomplete");
		await expect(mixed.catalog.deleteSessionArtifacts(path)).rejects.toThrow("Incomplete");
		await expect(mixed.resolveDurable(row.path)).rejects.toThrow(IncompleteSessionOwnershipError);
		await expect(mixed.backend.createAssembly(request)).rejects.toThrow("Incomplete");
		await expect(
			mixed.backend.createAssembly({ ...request, sessionId: row.id, sessionPath: undefined }),
		).rejects.toThrow("Incomplete");
		expect(calls).toEqual([]);
	},
);

it("拒绝在 Kernel 规范化后与既有 Durable 行冲突的新建身份", async () => {
	const { options, row, request, calls } = await setup();
	const mixed = createMixedSessionDirectory({ ...options, newSessions: "kernel" });
	await expect(
		mixed.backend.createAssembly({ ...request, sessionId: ` ${row.id} `, sessionPath: undefined }),
	).rejects.toThrow("Invalid session root or ID");
	expect(calls).toEqual([]);
});

it("目录核验期间撤销新建绑定不能退回另一个后端", async () => {
	const { options, request, calls } = await setup();
	let enabled = true;
	const mixed = createMixedSessionDirectory({
		...options,
		newSessions: () => (enabled ? "durable" : "kernel"),
		async isDurableFamilyReserved() {
			enabled = false;
			return false;
		},
	});
	await expect(
		mixed.backend.createAssembly({ ...request, sessionId: "other", sessionPath: undefined }),
	).rejects.toThrow("route changed");
	expect(calls).toEqual([]);
});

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

it("混合目录按实际文件和分支报告版本快照，重复列表不触发导入，归属不明不报零", async () => {
	const { options, cwd, directory, row, rows, calls, path } = await setup();
	const versions = [undefined, 1, 2, 3, 99];
	const sources = versions.map((version, i) => ({
		path: join(directory, `private-${i}.jsonl`),
		text: JSON.stringify({ type: "session", version, id: `private-${i}`, timestamp: new Date(1).toISOString(), cwd }),
	}));
	for (const source of sources) await writeFile(source.path, source.text);
	rows.push({ ...row, id: "branch", path: join(directory, "private.branch"), bound: false });
	let busy = false;
	const mixed = createMixedSessionDirectory({
		...options,
		onUnavailable: () => {},
		async listDurable(_, query) {
			if (!busy) return rows;
			query.onUnavailable?.({ familyPath: row.familyPath, reason: "busy" });
			return [];
		},
	});
	const audit = channel("tengen.runtime-node.durable");
	const events: unknown[] = [];
	const listener = (record: unknown) => events.push(record);
	audit.subscribe(listener);
	onTestFinished(() => {
		audit.unsubscribe(listener);
	});
	const expected = {
		version: 1,
		event: "directory_inventory",
		complete: true,
		native: 1,
		legacyV1: 2,
		legacyV2: 1,
		legacyV3: 1,
		legacyOther: 1,
		durableRoots: 1,
		durableBranches: 1,
	};
	const before = await mixed.catalog.listSessions(cwd);
	expect(before).toHaveLength(8);
	expect(await mixed.catalog.listSessions(cwd)).toEqual(before);
	expect((await mixed.inspectAccess(path)).originalWritable).toBe(true);
	expect((await mixed.inspectAccess(row.path)).originalWritable).toBe(false);
	for (const [i, source] of sources.entries()) {
		const { access, originalWritable } = await mixed.inspectAccess(source.path);
		expect(originalWritable).toBe(versions[i] !== 99);
		expect(access).toEqual({ readHistory: true, resume: false, rename: false, delete: false });
	}
	expect(events).toEqual([expected, expected]);
	busy = true;
	expect(await mixed.catalog.listSessions(cwd)).toHaveLength(6);
	expect((await mixed.inspectAccess(sources[0].path)).originalWritable).toBe(false);
	busy = false;
	rows.push({ ...row, id: "native" });
	await expect(mixed.catalog.listSessions(cwd)).rejects.toThrow("Conflicting session ownership");
	const unknown = { version: 1, event: "directory_inventory", complete: false };
	expect(events).toEqual([expected, expected, unknown, unknown]);
	for (const source of sources) expect(await readFile(source.path, "utf8")).toBe(source.text);
	expect(calls).toEqual([]);
});

it("查权、回看和装配失败不算旧执行器使用；无法表示的旧源只报告分类", async () => {
	const { mixed, directory, cwd, path, request } = await setup();
	const sourcePath = join(directory, "unrepresentable.jsonl");
	const timestamp = new Date(1).toISOString();
	const source = [
		{ type: "session", version: 3, id: "private-source", timestamp, cwd },
		{ type: "future_entry", id: "unknown", parentId: null, timestamp, payload: "private-body" },
	]
		.map((row) => JSON.stringify(row))
		.join("\n");
	await writeFile(sourcePath, source);
	const audit = channel("tengen.runtime-node.durable");
	const events: unknown[] = [];
	const listener = (record: unknown) => events.push(record);
	audit.subscribe(listener);
	onTestFinished(() => {
		audit.unsubscribe(listener);
	});
	expect(await mixed.access.resolve(sourcePath)).toMatchObject({ readHistory: true });
	expect(await mixed.readHistory(path)).toMatchObject([{ message: { content: "pending" } }]);
	await expect(mixed.backend.createAssembly(request)).rejects.toThrow("old unavailable");
	expect(events).toEqual([]);
	await expect(
		mixed.migrateLegacy({
			sourcePath,
			targetRootDir: directory,
			targetSessionId: "target",
			entryNormalizer: (entry) => entry,
		}),
	).rejects.toMatchObject({ analysis: { status: "not-representable" } });
	expect(events).toEqual([{ version: 1, event: "legacy_import", result: "incompatible" }]);
	expect(await readFile(sourcePath, "utf8")).toBe(source);
});

it("历史导入与新建争用同一身份，未发布时拒绝另一宿主，发布后只复用原目标", async () => {
	const { options, mixed, directory, cwd, request, calls, row } = await setup();
	const sourcePath = join(directory, "source.jsonl");
	const source = JSON.stringify({
		type: "session",
		version: 3,
		id: "original",
		timestamp: new Date(1).toISOString(),
		cwd,
	});
	await writeFile(sourcePath, source);
	const input = {
		sourcePath,
		targetRootDir: directory,
		targetSessionId: "imported",
		reuseIdenticalTarget: true,
		entryNormalizer: (entry: Readonly<Record<string, unknown>>) => entry,
	};
	const gate = latch();
	const other = createMixedSessionDirectory({
		...options,
		async isDurableFamilyReserved() {
			await gate.wait();
			return false;
		},
	});
	const publish = other.migrateLegacy(input);
	await Promise.race([gate.entered, publish]);
	const create = () =>
		mixed.backend.createAssembly({ ...request, sessionId: input.targetSessionId, sessionPath: undefined });
	try {
		await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
		await expect(mixed.migrateLegacy(input)).rejects.toMatchObject({ code: "EEXIST" });
	} finally {
		gate.release();
	}
	const { targetPath } = await publish;
	await expect(create()).rejects.toThrow("identity unavailable");
	expect(await mixed.migrateLegacy(input)).toMatchObject({ created: false, targetPath });
	await expect(mixed.migrateLegacy({ ...input, targetSessionId: " imported " })).rejects.toThrow(
		"Invalid session root or ID",
	);
	for (const targetSessionId of ["original", row.id])
		await expect(mixed.migrateLegacy({ ...input, targetSessionId })).rejects.toThrow("identity unavailable");
	await expect(mixed.migrateLegacy({ ...input, sourcePath: targetPath })).rejects.toThrow("Invalid legacy source");
	const pending = createMixedSessionDirectory({ ...options, isDurableFamilyReserved: async () => true });
	await expect(pending.migrateLegacy({ ...input, targetSessionId: "pending" })).rejects.toThrow(
		"identity unavailable",
	);
	expect((await mixed.catalog.listSessions(cwd)).map((item) => item.id).sort()).toEqual([
		"imported",
		"native",
		"original",
		"pi",
	]);
	expect(await readFile(sourcePath, "utf8")).toBe(source);
	expect(calls).toEqual([]);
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

it.each([1, 2, 3])("旧版 v%s 便携路径只认当前项目，不能用其他项目的历史续写", async (version) => {
	const { mixed, directory, cwd, calls } = await setup();
	vi.stubEnv("TENGEN_HOME", directory);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const path = join(directory, "legacy.jsonl");
	const source = (project: string) =>
		`${JSON.stringify({ type: "session", version, id: "old", timestamp: new Date(1).toISOString(), cwd: project })}\n`;
	await writeFile(path, source("$TENGEN_HOME"));
	expect(await mixed.catalog.listSessions(cwd)).toContainEqual(expect.objectContaining({ id: "old", path, cwd }));
	await writeFile(path, source("$TENGEN_HOME/other"));
	await expect(
		mixed.migrateLegacy({
			sourcePath: path,
			targetRootDir: directory,
			targetSessionId: "imported",
			entryNormalizer: (entry) => entry,
		}),
	).rejects.toThrow("Conflicting session ownership");
	expect(await readFile(path, "utf8")).toBe(source("$TENGEN_HOME/other"));
	expect(calls).toEqual([]);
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

function latch() {
	let arrive!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		entered,
		release,
		wait() {
			arrive();
			return gate;
		},
	};
}

async function setupWorker(mode = "root", history?: Pick<ConversationDocument, "entries" | "activeLeafId">) {
	const { row, request, options, path, cwd, calls } = await setup();
	const branch = { ...row, id: "fork", path: join(cwd, "branch") };
	const target = mode === "branch" ? branch : row;
	const scope = { family: target.id, subject: "test", epoch: 1, revision: "r", cwd, agentId: "a" };
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onEvent: (event) => ports.onEvent(event),
		onGap: () => ports.onGap(),
	});
	const ports = remotePorts(scope, control);
	let locked = false;
	const firstView = latch();
	function releaseLock() {
		locked = false;
	}
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			async open() {
				locked = true;
				await firstView.wait();
				return { sessionId: target.id, position: 0 };
			},
			observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: target.id, edges: [] } }),
			"session.command": () => ({ value: null }),
			"session.view"({ offset }) {
				const data = JSON.stringify({
					path: target.path,
					rows: [{ ...row, name: "online" }, branch],
					busy: false,
					state: { messageCount: 0 },
					queue: { paused: false, entries: [] },
					document: { ...createEmptyConversationDocument({ sessionId: target.id, createdAt: 1 }), ...history },
				});
				return { data: data.slice(offset, offset + 16384), revision: 1, total: data.length };
			},
			"session.release"() {
				releaseLock();
				return { accepted: true };
			},
		},
	});
	onTestFinished(() => {
		firstView.release();
		worker.close();
		control.close();
	});
	await control.connect();
	const group: MixedDirectoryOptions = {
		...options,
		durable: ports.backend,
		activeFamilies: () => {
			const family = ports.activeFamily();
			return family ? [family] : [];
		},
		async listDurable(_, { activeFamilyPaths }) {
			if (activeFamilyPaths.includes(row.familyPath)) return [];
			if (locked) throw new Error("Durable family already has a writer");
			return [row, branch];
		},
	};
	const mixed = createMixedSessionDirectory(group);
	const reopen = () => mixed.backend.createAssembly({ ...request, sessionId: target.id, sessionPath: target.path });
	return { group, mixed, row, request, path, cwd, calls, target, worker, firstView, reopen, releaseLock };
}

it.each(["root", "branch", "disconnect"])("重开 %s 持锁至 Worker 首帧前，同组目录不争锁也不授权写入", async (mode) => {
	const { group, mixed, row, request, path, cwd, calls, target, worker, firstView, reopen, releaseLock } =
		await setupWorker(mode);
	const other = createMixedSessionDirectory({ ...group });
	const opening = reopen();
	await Promise.race([firstView.entered, opening]);
	try {
		expect((await other.catalog.listSessions(cwd)).map((r) => r.id)).toEqual(["native"]);
		const busy: unknown[] = [];
		const reporting = createMixedSessionDirectory({ ...group, onUnavailable: (issue) => busy.push(issue) });
		expect(await reporting.isOwnershipComplete()).toBe(false);
		expect(busy).toEqual([{ familyPath: row.familyPath, reason: "busy" }]);
		expect(await mixed.access.resolve(path)).toMatchObject({
			readHistory: true,
			resume: false,
			rename: false,
			delete: false,
		});
		await expect(other.backend.createAssembly(request)).rejects.toThrow("Incomplete");
		await expect(other.catalog.ownsSession(target.path)).rejects.toThrow("Incomplete");
		await expect(mixed.resolveDurable(target.path, { readOnly: true })).rejects.toThrow("Incomplete");
		const independent = createMixedSessionDirectory({ ...group, activeFamilies: () => [] });
		await expect(independent.catalog.listSessions(cwd)).rejects.toThrow("already has a writer");
		expect(calls).toEqual([]);
	} finally {
		if (mode === "disconnect") worker.close();
		firstView.release();
		await Promise.allSettled([opening]);
	}
	if (mode === "disconnect") {
		await expect(opening).rejects.toThrow();
		await expect(mixed.catalog.listSessions(cwd)).rejects.toThrow("already has a writer");
		releaseLock();
	} else {
		const assembly = await opening;
		expect(await other.resolveDurable(row.path)).toEqual({ ...row, name: "online" });
		expect(await other.readHistory(target.path)).toEqual([]);
		await assembly.lifecycle.dispose();
	}
	expect(await other.resolveDurable(row.path)).toEqual(row);
});

it.each([false, true])("旧的同轮查权不能跨越同组重开，首帧已到=%s", async (finished) => {
	const { group, row, path, cwd, reopen, firstView } = await setupWorker();
	const listing = latch();
	const other = createMixedSessionDirectory({
		...group,
		async listDurable(dir, query) {
			const rows = await group.listDurable(dir, query);
			await listing.wait();
			return rows;
		},
	});
	const complete = other.isOwnershipComplete();
	await Promise.race([listing.entered, complete]);
	const opening = reopen();
	await Promise.race([firstView.entered, opening]);
	try {
		const access = other.access.resolve(path);
		const projects = other.catalog.listProjects();
		const unknown = join(cwd, "unknown");
		const checks = Promise.allSettled([
			other.catalog.ownsSession(unknown),
			other.resolveDurable(unknown, { readOnly: true }),
			other.readHistory(row.path),
		]);
		if (finished) {
			firstView.release();
			await opening;
		}
		listing.release();
		expect(await access).toEqual({ readHistory: true, resume: false, rename: false, delete: false });
		expect(await complete).toBe(false);
		expect(await projects).toEqual([{ cwd, sessionCount: 1 }]);
		for (const result of await checks)
			expect(result).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: "Incomplete session ownership" }),
			});
	} finally {
		listing.release();
		firstView.release();
		await (await opening).lifecycle.dispose();
	}
	expect(await other.isOwnershipComplete()).toBe(true);
});

it.each(["resume", "resolve", "rename", "delete", "reserve"] as const)("同组重开使写级检查失效：%s", async (action) => {
	const { group, row, path, request, calls, reopen, firstView } = await setupWorker();
	const gate = latch();
	const before = await readFile(path);
	const other = createMixedSessionDirectory({
		...group,
		newSessions: "kernel",
		async listDurable(dir, query) {
			const rows = await group.listDurable(dir, query);
			if (action !== "reserve") await gate.wait();
			return rows;
		},
		async isDurableFamilyReserved() {
			await gate.wait();
			return false;
		},
	});
	const actions = {
		resume: () => other.backend.createAssembly(request),
		resolve: () => other.resolveDurable(row.path),
		rename: () => other.catalog.renameSession(path, "stale"),
		delete: () => other.catalog.deleteSessionArtifacts(path),
		reserve: () => other.backend.createAssembly({ ...request, sessionId: "new", sessionPath: undefined }),
	};
	const writing = actions[action]();
	await Promise.race([gate.entered, writing]);
	const opening = reopen();
	await Promise.race([firstView.entered, opening]);
	try {
		gate.release();
		await expect(writing).rejects.toThrow("Incomplete session ownership");
		expect(calls).toEqual([]);
		expect(await readFile(path)).toEqual(before);
	} finally {
		gate.release();
		firstView.release();
		await (await opening).lifecycle.dispose();
	}
	if (action === "reserve") await expect(actions.reserve()).rejects.toThrow("old unavailable");
});

it("未通过持久化绑定核验的离线行只能识别归属，不能取得预览、正文或恢复权限", async () => {
	const { options, row, request, cwd, calls } = await setup();
	const directory = createMixedSessionDirectory({
		...options,
		canAccessDurable: () => true,
		listDurable: async () => [{ ...row, bound: false, name: "private", lastMessagePreview: "private" }],
	});
	expect(await directory.access.resolve(row.path)).toEqual({
		readHistory: false,
		resume: false,
		rename: false,
		delete: false,
	});
	await expect(directory.readHistory(row.path)).rejects.toThrow("unavailable");
	await expect(directory.resolveDurable(row.path)).rejects.toThrow("unavailable");
	await expect(
		directory.backend.createAssembly({ ...request, sessionId: row.id, sessionPath: row.path }),
	).rejects.toThrow("unavailable");
	expect(calls).toEqual([]);
	const identity = await directory.resolveDurable(row.path, { readOnly: true });
	expect(identity).toMatchObject({ id: row.id, familyId: row.familyId, firstMessage: "" });
	expect(identity).not.toHaveProperty("name");
	expect(identity).not.toHaveProperty("lastMessagePreview");
	expect((await directory.catalog.listSessions(cwd)).find((r) => r.path === row.path)).toEqual(identity);
	expect(await directory.catalog.ownsSession(row.path)).toBe(true);
});

it("已交锁的族仍受宿主授权约束，离线归属不等于正文和恢复权限", async () => {
	const { group, row, cwd, path, request, reopen, firstView } = await setupWorker();
	firstView.release();
	const session = await reopen();
	let enabled = true;
	let reads = 0;
	const gate = latch();
	const mixed = createMixedSessionDirectory({
		...group,
		canAccessDurable: (id) => id !== row.id || enabled,
		async listDurable(dir, query) {
			const rows = await group.listDurable(dir, query);
			if (!query.activeFamilyPaths.length) await gate.wait();
			return rows.map((item) => ({ ...item, name: "title", firstMessage: "first", lastMessagePreview: "last" }));
		},
		async readDurable() {
			reads++;
			return [];
		},
	});
	enabled = false;
	expect(await mixed.access.resolve(row.path)).toMatchObject({ readHistory: false, resume: false });
	await session.lifecycle.dispose();
	enabled = true;
	const access = mixed.access.resolve(row.path);
	await Promise.race([access, gate.entered]);
	enabled = false;
	gate.release();
	expect(await access).toEqual({ readHistory: false, resume: false, rename: false, delete: false });
	expect(await mixed.catalog.ownsSession(row.path)).toBe(true);
	const identity = await mixed.resolveDurable(row.path, { readOnly: true });
	expect(identity).toMatchObject({ id: row.id, path: row.path, familyId: row.id, firstMessage: "" });
	expect(identity).not.toHaveProperty("name");
	expect(identity).not.toHaveProperty("lastMessagePreview");
	expect((await mixed.catalog.listSessions(cwd)).find((item) => item.path === row.path)).toEqual(identity);
	await expect(mixed.resolveDurable(row.path)).rejects.toThrow();
	await expect(mixed.readHistory(row.path)).rejects.toThrow();
	await expect(mixed.backend.createAssembly({ ...request, sessionId: row.id, sessionPath: row.path })).rejects.toThrow(
		"unavailable",
	);
	expect(reads).toBe(0);
	expect(await mixed.access.resolve(path)).toMatchObject({ resume: true, rename: true });
	enabled = true;
	expect(await mixed.readHistory(row.path)).toEqual([]);
	expect(reads).toBe(1);
});

it("宿主查权只接收已确认的路径，冲突或等待时撤权均不读取正文", async () => {
	const { options, path, row } = await setup();
	let allowed = true;
	let conflict = true;
	const mixed = createMixedSessionDirectory({
		...options,
		canAccessDurable: () => allowed,
		async verifyDurableRead(candidate) {
			if (candidate !== row.path) throw new Error("Unexpected catalog path");
			if (conflict) throw new Error("Conflicting catalog");
			allowed = false;
		},
	});
	expect((await mixed.inspectAccess(path)).durable).toBeUndefined();
	await expect(mixed.readHistory(`${row.path}.unknown`)).rejects.toThrow("Unowned");
	await expect(mixed.inspectAccess(row.path)).rejects.toThrow("Conflicting catalog");
	await expect(mixed.readHistory(row.path)).rejects.toThrow("Conflicting catalog");
	conflict = false;
	const denied = await mixed.inspectAccess(row.path);
	expect(denied.access).toEqual({ readHistory: false, resume: false, rename: false, delete: false });
	expect(denied.durable).toMatchObject({ id: row.id, firstMessage: "" });
	await expect(mixed.readHistory(row.path)).rejects.toThrow("unavailable");
});

it("宿主核对另一目录期间整次重开，拒绝过期权限和正文，后续按新写者读取", async () => {
	const { group, row, reopen, firstView } = await setupWorker();
	const gate = latch();
	const other = createMixedSessionDirectory({ ...group, verifyDurableRead: () => gate.wait() });
	const pending = Promise.allSettled([other.inspectAccess(row.path), other.readHistory(row.path)]);
	await Promise.race([gate.entered, pending]);
	firstView.release();
	const assembly = await reopen();
	try {
		gate.release();
		for (const result of await pending)
			expect(result).toMatchObject({ status: "rejected", reason: expect.any(IncompleteSessionOwnershipError) });
		expect((await other.inspectAccess(row.path)).access.readHistory).toBe(true);
		expect(await other.readHistory(row.path)).toEqual([]);
	} finally {
		await assembly.lifecycle.dispose();
	}
});

it("离线尾页在同组重开后迟到，不交付原快照", async () => {
	const { group, row, reopen, firstView } = await setupWorker();
	const gate = latch();
	const other = createMixedSessionDirectory({
		...group,
		async readDurable() {
			await gate.wait();
			return [];
		},
	});
	const read = other.readHistory(row.path, { tail: 40 });
	await Promise.race([gate.entered, read]);
	firstView.release();
	const assembly = await reopen();
	try {
		gate.release();
		await expect(read).rejects.toThrow("Incomplete session ownership");
		expect(await other.readHistory(row.path, { tail: 40 })).toEqual([]);
	} finally {
		await assembly.lifecycle.dispose();
	}
});

it("受管预览只向离线端索取指定尾页并拒绝越界", async () => {
	const { options, row } = await setup();
	const requests: (number | undefined)[] = [];
	const mixed = createMixedSessionDirectory({
		...options,
		async readDurable(_row, tail) {
			requests.push(tail);
			return [];
		},
	});
	await expect(mixed.readHistory(row.path, { tail: 40 })).resolves.toEqual([]);
	expect(requests).toEqual([40]);
	for (const tail of [0, -1, 129, 1.1]) await expect(mixed.readHistory(row.path, { tail })).rejects.toThrow();
	expect(requests).toEqual([40]);
});

it("离线读取中途撤权不得交付旧正文，拒绝新建不占用预留", async () => {
	const { options, row, request, calls } = await setup();
	let allowed = true;
	const gate = latch();
	const mixed = createMixedSessionDirectory({
		...options,
		canAccessDurable: () => allowed,
		async readDurable() {
			await gate.wait();
			return [];
		},
	});
	const read = mixed.readHistory(row.path);
	await Promise.race([gate.entered, read]);
	allowed = false;
	gate.release();
	await expect(read).rejects.toThrow("unavailable");
	const create = () => mixed.backend.createAssembly({ ...request, sessionId: "fresh", sessionPath: undefined });
	await expect(create()).rejects.toThrow("unavailable");
	expect(calls).toEqual([]);
	allowed = true;
	await expect(create()).rejects.toThrow("new unavailable");
	expect(calls).toEqual(["durable"]);
});

function onlineMessage(n: number, parentId: string | null = n === 0 ? null : `entry-${n - 1}`) {
	return {
		type: "message" as const,
		id: `entry-${n}`,
		parentId,
		timestamp: new Date(n).toISOString(),
		message: { role: "user", content: `row-${n}`, timestamp: n },
	};
}

it("在线预览五千条单链只投影末页，完整读取与原写者一致", async () => {
	const entries = Array.from({ length: 5000 }, (_, i) => onlineMessage(i));
	const { mixed, row, reopen, firstView } = await setupWorker("root", { entries, activeLeafId: entries.at(-1)!.id });
	firstView.release();
	const session = await reopen();
	try {
		const full = await mixed.readHistory(row.path);
		expect(full).toHaveLength(5000);
		const first = session.conversationView!.readDocument().entries[0];
		if (first.type !== "message") throw new Error("Missing first message");
		const message = first.message;
		let accessed = false;
		Object.defineProperty(first, "message", {
			get() {
				accessed = true;
				return message;
			},
		});
		for (const tail of [1, 40, 128]) expect(await mixed.readHistory(row.path, { tail })).toEqual(full.slice(-tail));
		expect(accessed).toBe(false);
		expect(await mixed.readHistory(row.path)).toHaveLength(5000);
		expect(accessed).toBe(true);
	} finally {
		await session.lifecycle.dispose();
	}
}, 20000);

it("在线尾页按可见行计数，视图刷新不能复用旧单链判定", async () => {
	const entries: ConversationDocument["entries"][number][] = [
		onlineMessage(0),
		onlineMessage(1),
		{ ...onlineMessage(2), origin: { kind: "continuation", source: "task" } },
		{
			type: "compaction",
			id: "summary",
			parentId: "entry-2",
			summary: "summary",
			firstKeptEntryId: "entry-0",
			tokensBefore: 5,
			timestamp: new Date(4).toISOString(),
		},
	];
	const history = { entries, activeLeafId: "summary" };
	const { mixed, row, reopen, firstView, group } = await setupWorker("root", history);
	firstView.release();
	const session = await reopen();
	try {
		const writer = group.activeFamilies!()[0];
		for (const tail of [0, -1, 129, 1.5])
			expect(() => writer.read(row.id, tail)).toThrow("Invalid Durable history limit");
		expect(await mixed.readHistory(row.path, { tail: 1 })).toMatchObject([{ type: "compaction" }]);
		expect(await mixed.readHistory(row.path, { tail: 2 })).toMatchObject([
			{ entryId: "entry-1" },
			{ type: "compaction" },
		]);
		entries.push(onlineMessage(5, "entry-0"));
		history.activeLeafId = "entry-5";
		await session.historyController.setName("refresh");
		expect(writer.read(row.id, 1)).toMatchObject([
			{ entryId: "entry-5", branch: { siblings: ["entry-1", "entry-5"] } },
		]);
		history.activeLeafId = "entry-1";
		await session.historyController.setName("back");
		expect(writer.read(row.id, 1)).toMatchObject([
			{ entryId: "entry-1", branch: { siblings: ["entry-1", "entry-5"] } },
		]);
	} finally {
		await session.lifecycle.dispose();
	}
});

it("在线尾读遇到分支、隐藏条目和多行错误仍按完整投影计数", async () => {
	const entries = [
		onlineMessage(0),
		onlineMessage(1),
		onlineMessage(2, "entry-0"),
		{
			type: "custom" as const,
			id: "reject",
			parentId: "entry-2",
			timestamp: new Date(3).toISOString(),
			customType: "prompt_rejected",
			data: { text: "rejected", error: "failed" },
		},
		{
			type: "label" as const,
			id: "label",
			parentId: "reject",
			timestamp: new Date(4).toISOString(),
			targetId: "entry-2",
		},
	];
	const { mixed, row, reopen, firstView } = await setupWorker("root", { entries, activeLeafId: "label" });
	firstView.release();
	const session = await reopen();
	try {
		const full = await mixed.readHistory(row.path);
		expect(full).toMatchObject([
			{ entryId: "entry-0" },
			{ entryId: "entry-2", branch: { siblings: ["entry-1", "entry-2"] } },
			{ message: { content: "rejected" } },
			{ type: "error", message: "failed" },
		]);
		for (const tail of [1, 2, 3, 40]) expect(await mixed.readHistory(row.path, { tail })).toEqual(full.slice(-tail));
	} finally {
		await session.lifecycle.dispose();
	}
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
