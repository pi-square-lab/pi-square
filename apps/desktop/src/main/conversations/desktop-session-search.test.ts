import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import type { HistoryEntry } from "@pi-square/runtime-core";
import { expect, it, vi } from "vitest";
import type { DesktopSessionSearchEvent, DesktopSessionSearchRequest } from "../../shared/session-search.js";
import { mergeSessionSearchResults } from "../../shared/session-search-results.js";
import { desktopSessionSearch } from "./desktop-session-search.js";

const deps = vi.hoisted(() => ({ runtime: vi.fn(), access: vi.fn(), sources: vi.fn() }));
vi.mock("../runtime.js", () => ({ getSharedRuntime: deps.runtime }));
vi.mock("./desktop-conversation-service.js", () => ({ getDesktopConversationService: deps.access }));
vi.mock("./session-search-sources.js", () => ({ listDesktopSessionSearchSources: deps.sources }));

function fixture(cwd = resolve("project")) {
	const path = resolve(cwd, ".pi-square/sessions/owner.pi/session.sqlite");
	const file = resolve(cwd, "plain.jsonl");
	const access = { readHistory: true, resume: false, delete: false, rename: false };
	const row = {
		cwd,
		path,
		id: "managed",
		agentId: "agent",
		firstMessage: "first",
		modifiedAt: 23,
		name: "title",
		familyPath: path,
		familyId: "managed",
	};
	const reads: string[] = [];
	const scans: string[] = [];
	const rows = [row];
	const cursors: (string | undefined)[] = [];
	const lease = new AbortController();
	const claims = new Set<() => void>();
	let duringRead = () => {};
	let visible = true;
	const history: HistoryEntry[] = [
		{ type: "message", entryId: "body", message: { role: "user", content: "ＦＯＯ\n  ＢＡＲ", timestamp: 1 } },
	];
	const runtime = {
		resolveSessionAccess: async (target: string) => (target === file ? access : undefined),
		async listManagedSearchSessions(project: string) {
			scans.push(project);
			return project === cwd ? rows : [];
		},
		managedHistorySignal: () => lease.signal,
		async readManagedHistory() {
			throw new Error("Unexpected full history");
		},
		async readDesktopHistoryPage(target: string, { limit, before }: { limit: number; before?: string }) {
			reads.push(target);
			cursors.push(before);
			duringRead();
			const end = before ? Number(before) : history.length;
			const offset = Math.max(0, end - limit);
			return {
				entries: history.slice(offset, end),
				total: history.length,
				revision: 1,
				before: offset ? String(offset) : undefined,
			};
		},
	};
	deps.runtime.mockReturnValue(runtime);
	let currentRecords: object | undefined;
	const service = {
		readOnlyRecordsFor: () => currentRecords,
		async resolveSearchAccess(project: string, target: string, id: string, agentId: string) {
			return visible &&
				project === cwd &&
				rows.some((candidate) => candidate.path === target && candidate.id === id && candidate.agentId === agentId)
				? access
				: undefined;
		},
		onTeamClaim(_path: string, notify: () => void) {
			claims.add(notify);
			return () => claims.delete(notify);
		},
		isUserSession: async () => true,
	};
	deps.access.mockReturnValue(service);
	deps.sources.mockResolvedValue([
		{ cwd, kind: "project", name: "project" },
		{ cwd: resolve("batch"), kind: "batch", sessions: [row], executionModeByPath: new Map([[path, "sandbox"]]) },
	]);
	const search = async (request: DesktopSessionSearchRequest) => {
		const events: DesktopSessionSearchEvent[] = [];
		let finish!: () => void;
		const ended = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const owner = Object.assign(new EventEmitter(), {
			id: 1,
			isDestroyed: () => false,
			send(_channel: string, event: DesktopSessionSearchEvent) {
				events.push(event);
				if (event.done) finish();
			},
		});
		desktopSessionSearch.start(owner, "same", request);
		await ended;
		expect(events.filter((e) => e.done)).toHaveLength(1);
		expect(events.at(-1)?.error).toBeUndefined();
		return {
			results: mergeSessionSearchResults(
				[],
				events.flatMap((e) => e.results ?? []),
				request.limit,
			),
			last: events.at(-1),
			sources: events[0].sources,
		};
	};
	return {
		path,
		cwd,
		file,
		search,
		reads,
		scans,
		cursors,
		history,
		rows,
		lease,
		claims,
		records(kind: "batch" | "knowledge" = "batch") {
			const knowledge = kind === "knowledge";
			const readPage = runtime.readDesktopHistoryPage;
			runtime.readDesktopHistoryPage = async () => {
				throw new Error("Unexpected project paging");
			};
			const root = resolve("batch");
			const records = {
				root,
				signal: lease.signal,
				owns: (value: string) => value === path,
				list: async () => [{ ...row, bound: true }],
				cwd,
				readPage: async (target: string, id: string, request: { limit: number; before?: string }) => {
					if (id !== row.id || target !== row.path) throw new Error("Unbound record");
					return readPage(target, request);
				},
			};
			currentRecords = records;
			Object.assign(runtime, knowledge ? { knowledgeRecords: records } : { batchRecords: records });
			return knowledge ? cwd : root;
		},
		addOlder() {
			rows.push({
				...row,
				id: "older",
				path: resolve(cwd, "older.pi/session.sqlite"),
				modifiedAt: 5,
				name: "other",
			});
		},
		replaceRecords() {
			currentRecords = {};
		},
		hide() {
			visible = false;
		},
		during(fn: () => void) {
			duringRead = fn;
		},
	};
}

it("SSH 筛选保留主机和远端大小写，不匹配同名本地路径", async () => {
	const f = fixture("ssh://host/srv/App");
	expect((await f.search({ query: "title", projectCwd: resolve(f.cwd) })).results).toEqual([]);
	expect((await f.search({ query: "title", projectCwd: f.cwd.toLowerCase() })).results).toEqual([]);
	expect((await f.search({ query: "title", projectCwd: "ssh://host/srv//App/" })).results[0].sourceCwd).toBe(f.cwd);
	expect(f.scans).toEqual([f.cwd]);
});

it.each(["lease", "team", "project", "records"])("批量正文读取期间 %s 失效，已开始的查询也不交付", async (reason) => {
	const f = fixture();
	const projectCwd = f.records();
	const request = { query: "bar", sourceKind: "batch" as const, projectCwd };
	const initial = await f.search(request);
	expect(initial.results).toMatchObject([
		{ sourceKind: "batch", sourceCwd: projectCwd, session: { cwd: f.cwd, path: f.path } },
	]);
	expect(initial.sources?.find(({ kind }) => kind === "batch")).not.toHaveProperty("sessions");
	f.during(() => {
		if (reason === "lease") f.lease.abort();
		if (reason === "team") for (const claim of f.claims) claim();
		if (reason === "project") f.hide();
		if (reason === "records") f.replaceRecords();
	});
	expect((await f.search(request)).results).toEqual([]);
	expect(f.reads).toEqual([f.path, f.path]);
	expect(f.claims.size).toBe(0);
	expect(f.scans).toEqual([]);
});

it("只搜索已授权的受管历史，不派发旧文件线程", async () => {
	const f = fixture();
	f.rows.push({ ...f.rows[0], id: "plain", path: f.file, name: "foo bar", modifiedAt: 55 });
	const { results, last } = await f.search({ query: "foo bar", activePaths: [f.file, f.path], limit: 2 });
	expect(results.map((r) => r.session.path)).toEqual([f.path]);
	expect(results[0].match).toMatchObject({ field: "userMessage", entryId: "body" });
	expect(last?.limited).toBe(false);
	expect(f.reads).toEqual([f.path]);
	expect((await f.search({ query: "foo bar", limit: 1 })).results[0].session.path).toBe(f.path);
});

it("只列受管活动路径不启动文件搜索；标题与筛选不读正文", async () => {
	const f = fixture();
	expect((await f.search({ query: "", activePaths: [f.path] })).results.map((r) => r.session.path)).toEqual([f.path]);
	expect((await f.search({ query: "title" })).results[0].match.field).toBe("title");
	expect((await f.search({ query: "bar", modifiedBefore: 23 })).results).toEqual([]);
	expect((await f.search({ query: "bar", projectCwd: resolve("another") })).results).toEqual([]);
	f.hide();
	expect((await f.search({ query: "title" })).results).toEqual([]);
	expect(f.reads).toEqual([]);
});

it("纯 JSONL 活动路径跳过受管目录，混合活动路径只接受受管记录", async () => {
	const f = fixture();
	await f.search({ query: "", activePaths: [f.file] });
	expect(f.scans).toEqual([]);
	const mixed = await f.search({ query: "", activePaths: [f.path, f.file] });
	expect(mixed.results[0].session.path).toBe(f.path);
	expect(f.reads).toEqual([]);
});

it("已授权标题填满窗口后不读取更早正文，不能将未读项计作失败", async () => {
	const f = fixture();
	f.addOlder();
	f.during(() => {
		throw new Error("unnecessary history read");
	});
	const { results, last } = await f.search({ query: "title", limit: 1 });
	expect(results.map((r) => r.session.path)).toEqual([f.path]);
	expect(f.reads).toEqual([]);
	expect(last).toMatchObject({ limited: true, skipped: 0 });
});

it("受管读取失败只计跳过，不得转投文件搜索", async () => {
	const f = fixture();
	f.during(() => {
		throw new Error("unavailable");
	});
	const { results, last } = await f.search({ query: "foo bar" });
	expect(results.map((r) => r.session.path)).toEqual([]);
	expect(last).toMatchObject({ done: true, skipped: 1 });
	expect(f.claims.size).toBe(0);
});

it.each(["lease", "team", "project"])("受管正文读取期间 %s 失效后不交付", async (reason) => {
	const f = fixture();
	f.during(() => {
		if (reason === "lease") f.lease.abort();
		if (reason === "team") for (const claim of f.claims) claim();
		if (reason === "project") f.hide();
	});
	expect((await f.search({ query: "bar" })).results).toEqual([]);
	expect(f.reads).toEqual([f.path]);
	expect(f.claims.size).toBe(0);
});
it("跨页搜索只看用户和助手文本，不返回工具参数、输出、思考或其他隐藏内容", async () => {
	const f = fixture();
	f.history.push(
		...Array.from(
			{ length: 128 },
			(_, i) =>
				({
					type: "message",
					entryId: String(i),
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "private", text: "private" },
							{ type: "toolCall", name: "read", arguments: { path: "private" } },
							{ type: "text", text: "public result" },
						],
						timestamp: 2,
					},
				}) as HistoryEntry,
		),
		{
			type: "message",
			entryId: "tool",
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				isError: false,
				timestamp: 3,
				content: [{ type: "text", text: "private" }],
			},
		},
	);
	expect((await f.search({ query: "foo bar" })).results[0]?.match).toMatchObject({
		field: "userMessage",
		entryId: "body",
	});
	expect(f.cursors).toEqual([undefined, "2"]);
	expect((await f.search({ query: "private" })).results).toEqual([]);
	expect((await f.search({ query: "public" })).results[0]?.match).toMatchObject({
		field: "assistantMessage",
		snippet: "public result",
	});
});

it.each(["batch", "knowledge"] as const)("%s 只读记录跨页查找早期正文，不借用项目目录", async (kind) => {
	const f = fixture();
	const projectCwd = f.records(kind);
	f.history.push(
		...Array.from(
			{ length: 128 },
			(_, i): HistoryEntry => ({
				type: "message",
				entryId: String(i),
				message: { role: "user", timestamp: 2, content: "later" },
			}),
		),
	);
	const { results } = await f.search({ query: "foo bar", projectCwd });
	expect(results[0]?.match).toMatchObject({ field: "userMessage", entryId: "body" });
	expect(f.cursors).toEqual([undefined, "1"]);
	expect(f.scans).toEqual([]);
});

it.each(["project", "batch", "knowledge"] as const)("%s 查下一页前重新查权，过期搜索不再读取更早正文", async (kind) => {
	const f = fixture();
	const projectCwd = kind === "project" ? f.cwd : f.records(kind);
	f.history.push(
		...Array.from(
			{ length: 128 },
			(_, i): HistoryEntry => ({
				type: "message",
				entryId: String(i),
				message: { role: "user", timestamp: 2, content: "later" },
			}),
		),
	);
	f.during(f.hide);
	const { results, last } = await f.search({ query: "foo bar", projectCwd });
	expect(results).toEqual([]);
	expect(last?.skipped).toBe(0);
	expect(f.cursors).toEqual([undefined]);
});

it("标题命中不读正文，更新后的目录按最近修改时间和半开区间筛选", async () => {
	const f = fixture();
	f.rows[0].name = `${"背景".repeat(200)}预算计划`;
	f.rows.push({ ...f.rows[0], modifiedAt: 24, path: "new", id: "new" });
	const first = await f.search({ query: "预算", modifiedFrom: 23, modifiedBefore: 24 });
	expect(first.results.map((r) => r.session.id)).toEqual(["managed"]);
	expect(first.results[0].match.snippet).toContain("预算");
	expect((await f.search({ query: "预算", limit: 1 })).results.map((r) => r.session.id)).toEqual(["new"]);
	expect(f.reads).toEqual([]);
});
