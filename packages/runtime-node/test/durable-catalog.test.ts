import fs, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { type ConversationDocument, createEmptyConversationDocument } from "@pi-square/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createDurableLoopback,
	createDurablePeer,
	createDurableSessionDirectory,
	type DurableCatalogRow,
	type DurableDirectoryOptions,
	type DurableHistoryWindowRequest,
	IncompleteSessionOwnershipError,
} from "../src/durable.js";
import { remotePorts } from "../src/durable-session/control.js";

async function setup() {
	const directory = await mkdtemp(join(import.meta.dirname, ".directoryHost-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const cwd = directory;
	// 与受管族同 ID 的旧 V2 文件只能作为拒绝样本，不经过任何仓储装配。
	const sessionId = "pi";
	const path = join(directory, `${Buffer.from(sessionId).toString("base64url")}.conversation.jsonl`);
	const header = { recordType: "conversation.header", schemaVersion: 2, sessionId, cwd, createdAt: 20 };
	await writeFile(path, `${JSON.stringify(header)}\n`);
	const calls: string[] = [];
	const durablePath = join(directory, `${"a".repeat(64)}.pi`, "session.sqlite");
	const row: DurableCatalogRow = {
		id: sessionId,
		familyId: sessionId,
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
	const directoryHost = createDurableSessionDirectory(options);
	const request = {
		sessionId,
		cwd,
		executionMode: "sandbox" as const,
		sessionPath: path,
		getSessionId: () => undefined,
	};
	return { directoryHost, options, cwd, directory, row, rows, path, request, calls };
}

it("同一目录受信选择仅用于新建；按原身份重开不触发选择或正文预览", async () => {
	const { options, row, path, request, calls } = await setup();
	const chosen: string[] = [];
	const directoryHost = createDurableSessionDirectory({
		...options,
		requireCreation(id) {
			chosen.push(id);
		},
		listDurable: async (_, query) => {
			expect(query.ownershipOnly).toBe(true);
			return [row];
		},
	});
	for (const sessionId of ["special", "other"])
		await expect(
			directoryHost.backend.createAssembly({ ...request, sessionId, sessionPath: undefined }),
		).rejects.toThrow("unavailable");
	expect(await directoryHost.resolveDurable(row.path)).toEqual(row);
	expect(await directoryHost.resolveDurable(path)).toBeUndefined();
	await expect(
		directoryHost.backend.createAssembly({ ...request, sessionPath: row.path, sessionId: row.id }),
	).rejects.toThrow("new unavailable");
	expect(calls).toEqual(["durable", "durable", "durable"]);
	expect(new Set(chosen)).toEqual(new Set(["special", "other"]));
});

it.each(["busy", "invalid", "capacity"] as const)(
	"未确定归属的 %s 族不阻断精确历史，禁止改写与跨格式接管",
	async (reason) => {
		const { options, row, path, request, calls } = await setup();
		const problems: string[] = [];
		const directoryHost = createDurableSessionDirectory({
			...options,
			onUnavailable: (p) => problems.push(p.reason),
			listDurable: async (_, query) => {
				query.onUnavailable?.({ familyPath: row.path, reason });
				return [];
			},
		});
		expect(await directoryHost.catalog.listSessions(request.cwd)).toEqual([]);
		expect(problems).toEqual([reason]);
		await expect(directoryHost.readHistory(path)).rejects.toThrow("Unowned");
		await expect(directoryHost.access.resolve(path)).rejects.toThrow("Unowned");
		await expect(directoryHost.catalog.renameSession(path, "other")).rejects.toThrow("Incomplete");
		await expect(directoryHost.catalog.deleteSessionArtifacts(path)).rejects.toThrow("Incomplete");
		await expect(directoryHost.resolveDurable(row.path)).rejects.toThrow(IncompleteSessionOwnershipError);
		await expect(directoryHost.backend.createAssembly(request)).rejects.toThrow("Incomplete");
		await expect(
			directoryHost.backend.createAssembly({ ...request, sessionId: row.id, sessionPath: undefined }),
		).rejects.toThrow("Incomplete");
		expect(calls).toEqual([]);
	},
);

it("拒绝规范化后与既有 Durable 行冲突的新建身份", async () => {
	const { options, row, request, calls } = await setup();
	const directoryHost = createDurableSessionDirectory(options);
	await expect(
		directoryHost.backend.createAssembly({ ...request, sessionId: ` ${row.id} `, sessionPath: undefined }),
	).rejects.toThrow("Invalid session root or ID");
	expect(calls).toEqual([]);
});

it("目录核验期间撤销新建绑定不能退回另一个后端", async () => {
	const { options, request, calls } = await setup();
	let enabled = true;
	const directoryHost = createDurableSessionDirectory({
		...options,
		canAccessDurable: () => enabled,
		async isDurableFamilyReserved() {
			enabled = false;
			return false;
		},
	});
	await expect(
		directoryHost.backend.createAssembly({ ...request, sessionId: "other", sessionPath: undefined }),
	).rejects.toThrow("Worker binding unavailable");
	expect(calls).toEqual([]);
});

it("并发新建时，两个宿主不能同时发布相同 ID", async () => {
	const { options, request, calls } = await setup();
	let entered!: () => void;
	let finish!: () => void;
	const published = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const first = createDurableSessionDirectory({
		...options,
		durable: {
			async createAssembly() {
				entered();
				await gate;
				throw new Error("bind failed");
			},
		},
	});
	const second = createDurableSessionDirectory(options);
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
	await expect(second.backend.createAssembly({ ...input, sessionId: "different" })).rejects.toThrow("new unavailable");
	expect(calls).toEqual(["durable"]);
});

it("即使旧记录同名且更晚，列举、直读、续问、删除、改名均不探测 JSONL 或队列", async () => {
	const { cwd, row, directoryHost, path, request, calls } = await setup();
	const old = join(cwd, "latest.jsonl");
	await writeFile(
		old,
		`${JSON.stringify({ type: "session", version: 3, id: row.id, cwd, timestamp: new Date().toISOString() })}\n`,
	);
	const files = [old, path, `${old}.queue`];
	await writeFile(files[2], "pending");
	const before = await Promise.all(files.map((file) => readFile(file)));
	const read = vi.spyOn(fs, "readFile");
	const open = vi.spyOn(fs, "open");
	const scan = vi.spyOn(fs, "readdir");
	const stat = vi.spyOn(fs, "lstat");
	syncBuiltinESMExports();
	try {
		expect(await directoryHost.catalog.listSessions(cwd)).toEqual([row]);
		for (const source of files) {
			expect(await directoryHost.catalog.ownsSession(source)).toBe(false);
			await expect(directoryHost.readHistory(source)).rejects.toThrow("Unowned");
			await expect(directoryHost.readHistoryPage(source, { limit: 1 })).rejects.toThrow("Unowned");
			await expect(directoryHost.backend.createAssembly({ ...request, sessionPath: source })).rejects.toThrow(
				"Unowned",
			);
			await expect(directoryHost.catalog.deleteSessionArtifacts(source)).rejects.toThrow();
			await expect(directoryHost.catalog.renameSession(source, "x")).rejects.toThrow();
		}
		expect(calls).toEqual([]);
		expect(scan.mock.calls.filter(([p]) => p === cwd)).toEqual([]);
		for (const spy of [read, open, stat])
			expect(spy.mock.calls.filter(([p]) => files.includes(String(p)))).toEqual([]);
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	}
	expect(await Promise.all(files.map((file) => readFile(file)))).toEqual(before);
});

it("单后端目录拒绝未知路径、同 ID、损坏、跨项目和不匹配身份；无后端被试写", async () => {
	const { directoryHost, cwd, path, request, calls, rows, row } = await setup();
	for (const sessionPath of ["", join(cwd, "unowned"), row.path])
		await expect(
			directoryHost.backend.createAssembly({ ...request, sessionId: "other", sessionPath }),
		).rejects.toThrow();
	await expect(directoryHost.catalog.listSessions(cwd, join(cwd, ".."))).rejects.toThrow();
	rows.push({ ...row, id: "native" });
	await expect(directoryHost.catalog.deleteSessionArtifacts(path)).rejects.toThrow("Conflicting");
	await expect(directoryHost.backend.createAssembly(request)).rejects.toThrow("Conflicting");
	rows.pop();
	await writeFile(path, "{broken");
	await expect(directoryHost.catalog.renameSession(path, "changed")).rejects.toThrow();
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
	const group: DurableDirectoryOptions = {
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
	const directoryHost = createDurableSessionDirectory(group);
	const reopen = () =>
		directoryHost.backend.createAssembly({ ...request, sessionId: target.id, sessionPath: target.path });
	return { group, directoryHost, row, request, path, cwd, calls, target, worker, firstView, reopen, releaseLock };
}

it.each(["root", "branch", "disconnect"])("重开 %s 持锁至 Worker 首帧前，同组目录不争锁也不授权写入", async (mode) => {
	const { group, directoryHost, row, request, path, cwd, calls, target, worker, firstView, reopen, releaseLock } =
		await setupWorker(mode);
	const other = createDurableSessionDirectory({ ...group });
	const opening = reopen();
	await Promise.race([firstView.entered, opening]);
	try {
		expect(await other.catalog.listSessions(cwd)).toEqual([]);
		const busy: unknown[] = [];
		const reporting = createDurableSessionDirectory({ ...group, onUnavailable: (issue) => busy.push(issue) });
		expect(await reporting.isOwnershipComplete()).toBe(false);
		expect(busy).toEqual([{ familyPath: row.familyPath, reason: "busy" }]);
		await expect(directoryHost.access.resolve(path)).rejects.toThrow("Incomplete");
		await expect(other.backend.createAssembly(request)).rejects.toThrow("Incomplete");
		await expect(other.catalog.ownsSession(target.path)).rejects.toThrow("Incomplete");
		await expect(directoryHost.resolveDurable(target.path, { readOnly: true })).rejects.toThrow("Incomplete");
		const independent = createDurableSessionDirectory({ ...group, activeFamilies: () => [] });
		await expect(independent.catalog.listSessions(cwd)).rejects.toThrow("already has a writer");
		expect(calls).toEqual([]);
	} finally {
		if (mode === "disconnect") worker.close();
		firstView.release();
		await Promise.allSettled([opening]);
	}
	if (mode === "disconnect") {
		await expect(opening).rejects.toThrow();
		await expect(directoryHost.catalog.listSessions(cwd)).rejects.toThrow("already has a writer");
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
	const other = createDurableSessionDirectory({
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
		const access = expect(other.access.resolve(path)).rejects.toThrow("Incomplete");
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
		await access;
		expect(await complete).toBe(false);
		expect(await projects).toEqual([]);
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
	const other = createDurableSessionDirectory({
		...group,
		durable: {
			async createAssembly() {
				throw new Error("new unavailable");
			},
		},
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
	if (action === "reserve") await expect(actions.reserve()).rejects.toThrow("new unavailable");
});

it("未通过持久化绑定核验的离线行只能识别归属，不能取得预览、正文或恢复权限", async () => {
	const { options, row, request, cwd, calls } = await setup();
	const directory = createDurableSessionDirectory({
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
	const directoryHost = createDurableSessionDirectory({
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
	expect(await directoryHost.access.resolve(row.path)).toMatchObject({ readHistory: false, resume: false });
	await session.lifecycle.dispose();
	enabled = true;
	const access = directoryHost.access.resolve(row.path);
	await Promise.race([access, gate.entered]);
	enabled = false;
	gate.release();
	expect(await access).toEqual({ readHistory: false, resume: false, rename: false, delete: false });
	expect(await directoryHost.catalog.ownsSession(row.path)).toBe(true);
	const identity = await directoryHost.resolveDurable(row.path, { readOnly: true });
	expect(identity).toMatchObject({ id: row.id, path: row.path, familyId: row.id, firstMessage: "" });
	expect(identity).not.toHaveProperty("name");
	expect(identity).not.toHaveProperty("lastMessagePreview");
	expect((await directoryHost.catalog.listSessions(cwd)).find((item) => item.path === row.path)).toEqual(identity);
	await expect(directoryHost.resolveDurable(row.path)).rejects.toThrow();
	await expect(directoryHost.readHistory(row.path)).rejects.toThrow();
	await expect(
		directoryHost.backend.createAssembly({ ...request, sessionId: row.id, sessionPath: row.path }),
	).rejects.toThrow("unavailable");
	expect(reads).toBe(0);
	await expect(directoryHost.access.resolve(path)).rejects.toThrow("Unowned");
	enabled = true;
	expect(await directoryHost.readHistory(row.path)).toEqual([]);
	expect(reads).toBe(1);
});

it("宿主查权只接收已确认的路径，冲突或等待时撤权均不读取正文", async () => {
	const { options, path, row } = await setup();
	let allowed = true;
	let conflict = true;
	const directoryHost = createDurableSessionDirectory({
		...options,
		canAccessDurable: () => allowed,
		async verifyDurableRead(candidate) {
			if (candidate !== row.path) throw new Error("Unexpected catalog path");
			if (conflict) throw new Error("Conflicting catalog");
			allowed = false;
		},
	});
	await expect(directoryHost.inspectAccess(path)).rejects.toThrow("Unowned");
	await expect(directoryHost.readHistory(`${row.path}.unknown`)).rejects.toThrow("Unowned");
	await expect(directoryHost.inspectAccess(row.path)).rejects.toThrow("Conflicting catalog");
	await expect(directoryHost.readHistory(row.path)).rejects.toThrow("Conflicting catalog");
	conflict = false;
	const denied = await directoryHost.inspectAccess(row.path);
	expect(denied.access).toEqual({ readHistory: false, resume: false, rename: false, delete: false });
	expect(denied.durable).toMatchObject({ id: row.id, firstMessage: "" });
	await expect(directoryHost.readHistory(row.path)).rejects.toThrow("unavailable");
});

it("宿主核对另一目录期间整次重开，拒绝过期权限和正文，后续按新写者读取", async () => {
	const { group, row, reopen, firstView } = await setupWorker();
	const gate = latch();
	const other = createDurableSessionDirectory({ ...group, verifyDurableRead: () => gate.wait() });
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
	const other = createDurableSessionDirectory({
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
		expect(await other.readHistoryPage(row.path, { limit: 40 })).toEqual({ entries: [], total: 0, revision: 0 });
	} finally {
		await assembly.lifecycle.dispose();
	}
});

it("受管预览只向离线端索取指定尾页并拒绝越界", async () => {
	const { options, row } = await setup();
	const requests: (number | undefined)[] = [];
	const directoryHost = createDurableSessionDirectory({
		...options,
		async readDurable(_row, tail) {
			requests.push(tail);
			return [];
		},
	});
	await expect(directoryHost.readHistory(row.path, { tail: 40 })).resolves.toEqual([]);
	expect(requests).toEqual([40]);
	for (const tail of [0, -1, 129, 1.1]) await expect(directoryHost.readHistory(row.path, { tail })).rejects.toThrow();
	expect(requests).toEqual([40]);
});

it("离线读取中途撤权不得交付旧正文，拒绝新建不占用预留", async () => {
	const { options, row, request, calls } = await setup();
	let allowed = true;
	const gate = latch();
	const directoryHost = createDurableSessionDirectory({
		...options,
		canAccessDurable: () => allowed,
		async readDurable() {
			await gate.wait();
			return [];
		},
	});
	const read = directoryHost.readHistory(row.path);
	await Promise.race([gate.entered, read]);
	allowed = false;
	gate.release();
	await expect(read).rejects.toThrow("unavailable");
	const create = () =>
		directoryHost.backend.createAssembly({ ...request, sessionId: "fresh", sessionPath: undefined });
	await expect(create()).rejects.toThrow("unavailable");
	expect(calls).toEqual([]);
	allowed = true;
	await expect(create()).rejects.toThrow("new unavailable");
	expect(calls).toEqual(["durable"]);
});

it("离线按原修订连续向前翻页，不能混用路径、目录或改写游标", async () => {
	const { options, row, rows, directory } = await setup();
	const branch = { ...row, id: "fork", path: join(directory, "fork.branch") };
	rows.push(branch);
	const entries = Array.from({ length: 269 }, (_, i) => ({
		type: "error" as const,
		message: `row-${i}`,
		timestamp: new Date(i).toISOString(),
	}));
	const queries: DurableHistoryWindowRequest[] = [];
	let revision = 17;
	const binding = {
		...options,
		async readDurableWindow(_row: DurableCatalogRow, query: DurableHistoryWindowRequest) {
			queries.push(query);
			const offset = "tail" in query ? entries.length - query.limit : query.offset;
			return { entries: entries.slice(offset, offset + query.limit), revision, total: entries.length, deferred: [] };
		},
	};
	const { readHistoryPage } = createDurableSessionDirectory(binding);
	for (const limit of [0, -1, 129, 1.5]) await expect(readHistoryPage(row.path, { limit })).rejects.toThrow();
	const last = await readHistoryPage(row.path, { limit: 128 });
	expect(last).toMatchObject({ total: 269, revision, before: expect.any(String) });
	const next = { limit: 128, before: last.before };
	await expect(readHistoryPage(branch.path, next)).rejects.toThrow();
	await expect(createDurableSessionDirectory(binding).readHistoryPage(row.path, next)).rejects.toThrow();
	await expect(readHistoryPage(row.path, { ...next, before: `${next.before}x` })).rejects.toThrow();
	const middle = await readHistoryPage(row.path, next);
	const first = await readHistoryPage(row.path, { limit: 40, before: middle.before });
	expect(first.before).toBeUndefined();
	expect([...first.entries, ...middle.entries, ...last.entries]).toEqual(entries);
	expect(queries).toEqual([
		{ tail: true, limit: 128 },
		{ offset: 13, limit: 128, revision },
		{ offset: 0, limit: 13, revision },
	]);
	revision++;
	await expect(readHistoryPage(row.path, next)).rejects.toThrow();
});

it("分页不退回全量、跳过大行或交付被撤销的结果", async () => {
	const { options, row } = await setup();
	const page = { limit: 40 };
	await expect(createDurableSessionDirectory(options).readHistoryPage(row.path, page)).rejects.toThrow(/unavailable/);
	const entry = { type: "error" as const, message: "x".repeat(250_000), timestamp: new Date(0).toISOString() };
	for (const invalid of [
		{ total: 1, entries: [], deferred: [{ offset: 0, entryId: "x", bytes: 300_000 }] },
		{ total: 1, entries: [{ ...entry, message: "文".repeat(100_000) }], deferred: [] },
		{ total: 14, entries: Array.from({ length: 14 }, () => entry), deferred: [] },
		{ total: 2, entries: [entry], deferred: [] },
	]) {
		const sessions = createDurableSessionDirectory({
			...options,
			readDurableWindow: async () => ({ ...invalid, revision: 1 }),
		});
		await expect(sessions.readHistoryPage(row.path, page)).rejects.toThrow();
	}
	const checks: string[] = [];
	let allowed = true;
	const sessions = createDurableSessionDirectory({
		...options,
		canAccessDurable: () => allowed,
		async verifyDurableRead(path) {
			checks.push(path);
		},
		async readDurableWindow() {
			allowed = false;
			return { revision: 1, total: 1, entries: [entry], deferred: [] };
		},
	});
	await expect(sessions.readHistoryPage(row.path, page)).rejects.toThrow(/unavailable/);
	expect(checks).toEqual([row.path]);
});

it("挂接换代后即使路径和修订未变也要重新取尾页，不向新写者转交原位置", async () => {
	const { options, row } = await setup();
	let lease = "first";
	let reads = 0;
	const sessions = createDurableSessionDirectory({
		...options,
		listDurable: async () => [],
		activeFamilies: () => [
			{
				rows: [row],
				historyLease: lease,
				read: () => {
					throw new Error("Unexpected full read");
				},
				async readWindow() {
					reads++;
					return {
						revision: 3,
						total: 2,
						entries: [{ type: "error", message: lease, timestamp: "time" }],
						deferred: [],
					};
				},
			},
		],
	});
	const last = await sessions.readHistoryPage(row.path, { limit: 1 });
	lease = "second";
	await expect(sessions.readHistoryPage(row.path, { limit: 1, before: last.before })).rejects.toThrow(/Stale/);
	expect(reads).toBe(1);
	expect((await sessions.readHistoryPage(row.path, { limit: 1 })).entries).toMatchObject([{ message: lease }]);
});

it("同组重开拦截迟到的离线页，原游标不能交给同名、同修订的新写者", async () => {
	const entries = [onlineMessage(0), onlineMessage(1)];
	const { group, row, reopen, firstView } = await setupWorker("root", { entries, activeLeafId: entries[1].id });
	const gate = latch();
	const sessions = createDurableSessionDirectory({
		...group,
		async readDurableWindow(_row, query) {
			if ("offset" in query) await gate.wait();
			return { revision: 0, total: 2, entries: [{ type: "error", message: "old", timestamp: "old" }], deferred: [] };
		},
	});
	const last = await sessions.readHistoryPage(row.path, { limit: 1 });
	const next = { limit: 1, before: last.before };
	const pending = sessions.readHistoryPage(row.path, next);
	await Promise.race([gate.entered, pending]);
	firstView.release();
	const session = await reopen();
	try {
		gate.release();
		await expect(pending).rejects.toThrow(IncompleteSessionOwnershipError);
		await expect(sessions.readHistoryPage(row.path, next)).rejects.toThrow();
		expect((await sessions.readHistoryPage(row.path, { limit: 1 })).entries).toMatchObject([{ entryId: "entry-1" }]);
	} finally {
		await session.lifecycle.dispose();
	}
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
	const { directoryHost, row, reopen, firstView } = await setupWorker("root", {
		entries,
		activeLeafId: entries.at(-1)!.id,
	});
	firstView.release();
	const session = await reopen();
	try {
		const full = await directoryHost.readHistory(row.path);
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
		for (const tail of [1, 40, 128])
			expect(await directoryHost.readHistory(row.path, { tail })).toEqual(full.slice(-tail));
		expect(accessed).toBe(false);
		const last = await directoryHost.readHistoryPage(row.path, { limit: 128 });
		accessed = false;
		const prev = await directoryHost.readHistoryPage(row.path, { limit: 64, before: last.before });
		expect([...prev.entries, ...last.entries]).toEqual(full.slice(-192));
		const displayed = last.entries.at(-1);
		if (displayed?.type !== "message") throw new Error("Missing displayed message");
		Object.assign(displayed.message, { content: "changed in viewer" });
		expect((await directoryHost.readHistoryPage(row.path, { limit: 1 })).entries).toMatchObject([
			{ message: { content: "row-4999" } },
		]);
		expect(accessed).toBe(false);
		expect(await directoryHost.readHistory(row.path)).toHaveLength(5000);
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
	const { directoryHost, row, reopen, firstView, group } = await setupWorker("root", history);
	firstView.release();
	const session = await reopen();
	try {
		const writer = group.activeFamilies!()[0];
		for (const tail of [0, -1, 129, 1.5])
			expect(() => writer.read(row.id, tail)).toThrow("Invalid Durable history limit");
		expect(await directoryHost.readHistory(row.path, { tail: 1 })).toMatchObject([{ type: "compaction" }]);
		expect(await directoryHost.readHistory(row.path, { tail: 2 })).toMatchObject([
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
	const { directoryHost, row, reopen, firstView } = await setupWorker("root", { entries, activeLeafId: "label" });
	firstView.release();
	const session = await reopen();
	try {
		const full = await directoryHost.readHistory(row.path);
		expect(full).toMatchObject([
			{ entryId: "entry-0" },
			{ entryId: "entry-2", branch: { siblings: ["entry-1", "entry-2"] } },
			{ message: { content: "rejected" } },
			{ type: "error", message: "failed" },
		]);
		const last = await directoryHost.readHistoryPage(row.path, { limit: 1 });
		const prev = await directoryHost.readHistoryPage(row.path, { limit: 3, before: last.before });
		expect([...prev.entries, ...last.entries]).toEqual(full);
		expect(prev.before).toBeUndefined();
		for (const tail of [1, 2, 3, 40])
			expect(await directoryHost.readHistory(row.path, { tail })).toEqual(full.slice(-tail));
	} finally {
		await session.lifecycle.dispose();
	}
});

it("只向持锁 Worker 读取活动族；删除同族分支不能影响原会话", async () => {
	const { row, options, directory } = await setup();
	const branch = { ...row, id: "fork", path: join(directory, "branch") };
	const directoryHost = createDurableSessionDirectory({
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
	expect(await directoryHost.readHistory(branch.path)).toEqual([]);
	await expect(directoryHost.catalog.deleteSessionArtifacts(branch.path)).rejects.toThrow(
		"Family deletion unavailable",
	);
	expect(await directoryHost.catalog.ownsSession(row.path)).toBe(true);
});
