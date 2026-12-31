import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProfile, AgentTeamDocument } from "@pi-square/agent-team";
import { type RuntimeHost, runtimeError, type SessionConfig } from "@pi-square/runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSessionSearchResult } from "../../shared/session-search.js";
import type * as DesktopConfig from "../config/desktop-config-store.js";
import { KB_PROCESSING_CWD, KB_PROCESSING_SESSION_DIR } from "../config/desktop-config-store.js";
import { onConversationListChanged } from "./conversation-list-events.js";
import type { ConversationOwnershipCatalogPort } from "./conversation-ownership-catalog.js";
import { type DesktopConversationError, DesktopConversationService } from "./desktop-conversation-service.js";
import { searchManagedSessions } from "./managed-session-search.js";
import { readSessionAgentBinding, recordSessionAgentBinding } from "./session-agent-binding-store.js";
import { resolveDesktopRuntimeSessionRoots } from "./session-catalog-roots.js";
import { listDesktopSessionSearchSources } from "./session-search-sources.js";

vi.mock("./session-catalog-roots.js", () => ({ resolveDesktopRuntimeSessionRoots: vi.fn() }));

vi.mock("../logger.js", () => ({
	getAppLogger: () => ({
		debug: () => undefined,
		error: () => undefined,
		info: () => undefined,
		warn: () => undefined,
	}),
}));

vi.mock("../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession: () => undefined,
}));

const registered = vi.hoisted(() => [] as { path: string }[]);
const allowedRoots = vi.hoisted(() => new Set<string>());
vi.mock("../config/desktop-config-store.js", async (original) => ({
	...(await original<typeof DesktopConfig>()),
	readConfigSync: () => ({ projects: registered }),
	readDesktopConfig: async () => ({ projects: registered }),
}));
vi.mock("../ipc/fs.js", () => ({
	allowProjectRoot: (root: string) => allowedRoots.add(root),
	DEFAULT_CONVERSATION_CWD: "C:/pi-square/conversation",
	DEFAULT_CONVERSATION_SESSION_DIR: "C:/pi-square/conversation/.pi-square/sessions",
	DEFAULT_IM_CONVERSATION_CWD: "C:/pi-square/im",
	DEFAULT_IM_CONVERSATION_SESSION_DIR: "C:/pi-square/im/.pi-square/sessions",
	KB_PROCESSING_CWD: "C:/pi-square/knowledge",
	KB_PROCESSING_SESSION_DIR: "C:/pi-square/knowledge/.pi-square/sessions",
	readDesktopConfig: async () => ({
		defaultAgentMode: "work",
		defaultExecutionMode: "sandbox",
		experimental: {},
	}),
}));

vi.mock("../plugins/plugin-catalog.js", () => ({
	pluginAgentContributionService: {
		buildRuntimeConfig: () => undefined,
	},
}));

vi.mock("../runtime.js", () => ({
	getSharedRuntime: () => {
		throw new Error("Unexpected shared runtime access in unit test");
	},
}));

const probe = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: probe,
}));

const temporaryRoots: string[] = [];

function createAgentTeamDocument(agents: readonly AgentProfile[]): AgentTeamDocument {
	return { schemaVersion: 1, revision: 1, agents, teams: [] } as AgentTeamDocument;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolvePromise: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return {
		promise,
		resolve: (value) => resolvePromise?.(value),
	};
}

afterEach(async () => {
	registered.length = 0;
	allowedRoots.clear();
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DesktopConversationService session access", () => {
	it("缺少命令沙盒时只允许宿主确认的纯文本会话，不信任窗口的 textOnly", async () => {
		const cwd = await createTemporaryRoot();
		registered.push({ path: cwd });
		let textOnly = false;
		const runtime = {
			selectManagedDesktopSession: () => async () => ({ id: "text" }),
			isTextOnlyProject: () => textOnly,
			managedInteractionPolicy: () => ({ mode: "work" }),
			createSession: async ({ executionMode }: SessionConfig) => {
				expect(executionMode).toBe("sandbox");
				return { sessionId: "text" };
			},
			getSessionPath: () => join(cwd, "session.sqlite"),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);
		probe.mockRejectedValue(new Error("Missing native sandbox"));
		try {
			const config = { cwd, scenario: "project" as const, executionMode: "sandbox" as const, textOnly: true };
			await expect(service.createSession(config, "conversation", "interactive")).rejects.toThrow(
				"Missing native sandbox",
			);
			textOnly = true;
			await expect(
				service.createSession({ ...config, executionMode: "full-access" }, "conversation", "interactive"),
			).rejects.toThrow();
			await expect(service.createSession(config, "conversation", "interactive")).resolves.toMatchObject({
				cwd,
				sessionId: "text",
			});
		} finally {
			probe.mockReset();
		}
	});
	it.each(["task", "search me"])("交付 %s 前最后一次目录查询期间发生接管，即使没有通知也不返回结果", async (query) => {
		const root = await createTemporaryRoot();
		registered.push({ path: root });
		const path = join(root, "family.pi", "session.sqlite");
		const row = {
			id: "family",
			agentId: "agent",
			cwd: join(root, "task"),
			path,
			name: "task",
			firstMessage: "first",
			modifiedAt: 1,
			bound: true,
			familyId: "family",
			familyPath: path,
		};
		let team = false;
		let reading = false;
		let switchOwner = () => {
			team = true;
		};
		const records = {
			root,
			signal: new AbortController().signal,
			owns: (target: string) => target === path,
			list: async () => [row],
			lookup: async () => {
				if (query === "task" || reading) switchOwner();
				return row;
			},
			readPage: async () => {
				reading = true;
				return {
					total: 1,
					revision: 1,
					entries: [
						{ type: "message", entryId: "one", message: { role: "user", content: "search me", timestamp: 3 } },
					],
				};
			},
		};
		const host = { batchRecords: records };
		const runtime = host as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => (team ? [] : [...rows]),
		});
		const results: DesktopSessionSearchResult[] = [];
		const search = () =>
			searchManagedSessions(
				runtime,
				service,
				{ query },
				[{ cwd: root, kind: "batch" }],
				new AbortController().signal,
				(hit) => results.push(hit),
			);
		expect(await search()).toBe(0);
		expect(team).toBe(true);
		expect(results).toEqual([]);
		team = false;
		reading = false;
		switchOwner = () => {
			host.batchRecords = { ...records };
		};
		expect(await search()).toBe(0);
		expect(host.batchRecords).not.toBe(records);
		expect(results).toEqual([]);
	});

	it("本地同名项目和 SSH 项目不共享授权，普通查权期间被目录接管时拒绝交付", async () => {
		const root = await createTemporaryRoot();
		const cwd = "ssh://host/srv/App";
		const path = join(root, "family.pi", "session.sqlite");
		await mkdir(join(root, "family.pi"));
		await writeFile(path, "synthetic");
		vi.mocked(resolveDesktopRuntimeSessionRoots).mockReturnValue([{ cwd, sessionDir: root }]);
		let changeOwner = () => {};
		let team = false;
		const runtime = {
			resolveManagedSession: async () => ({
				id: "family",
				agentId: "agent",
				cwd,
				path,
				familyId: "family",
				familyPath: path,
			}),
			resolveSessionAccess: async () => {
				changeOwner();
				return { readHistory: true, resume: true, rename: false, delete: false };
			},
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => (team ? [] : [...rows]),
		});
		const check = () => service.resolveSearchAccess(cwd, path, "family", "agent");
		registered.push({ path: join(root, "App") }, { path: "ssh://other/srv/App" }, { path: "ssh://host/srv/app" });
		expect(await check()).toBeUndefined();
		registered.push({ path: "ssh://host/srv//App/" });
		expect(await check()).toMatchObject({ readHistory: true });
		changeOwner = () => {
			team = true;
		};
		expect(await check()).toBeUndefined();
		team = false;
		changeOwner = () => {
			Object.assign(runtime, { batchRecords: { owns: () => true } });
		};
		expect(await check()).toBeUndefined();
		expect([...allowedRoots]).toEqual([]);
	});

	it.each(["batch", "knowledge"])("从 %s 来源查询正文只返回只读权限，不登记根或恢复会话", async (kind) => {
		const root = await createTemporaryRoot();
		const batch = kind === "batch";
		const cwd = batch ? join(root, "task") : KB_PROCESSING_CWD;
		if (batch) registered.push({ path: root });
		const path = join(batch ? root : KB_PROCESSING_SESSION_DIR, "family.pi", "session.sqlite");
		const row = {
			id: "family",
			agentId: "agent",
			cwd,
			path,
			name: "task",
			firstMessage: "first",
			modifiedAt: 1,
			bound: true,
			familyId: "family",
			familyPath: path,
		};
		const lease = new AbortController();
		const reads: string[] = [];
		let current = row;
		let cancel: AbortController | undefined;
		let team = false;
		const records = {
			root: batch ? root : KB_PROCESSING_SESSION_DIR,
			cwd,
			signal: lease.signal,
			owns: (target: string) => target === path,
			list: async () => [
				row,
				{ ...row, path: join(root, "legacy.jsonl") },
				{ ...row, bound: false, name: "private" },
			],
			lookup: async () => current,
			readPage: async (target: string, id: string, { limit, before }: { limit: number; before?: string }) => {
				reads.push(`${id}:${limit}:${before}:${target}`);
				cancel?.abort();
				return {
					total: 1,
					revision: 1,
					entries: [
						{ type: "message", entryId: "one", message: { role: "user", content: "search me", timestamp: 3 } },
					],
				};
			},
		};
		const writers = new Set<string>();
		const runtime = {
			[batch ? "batchRecords" : "knowledgeRecords"]: records,
			async createSession({ sessionPath }: SessionConfig) {
				writers.add(sessionPath ?? "new");
				throw new Error("Unexpected writer");
			},
			listManagedSearchSessions: async () => [],
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => (team ? [] : [...rows]),
		});
		const sourceKind = batch ? "batch" : "project";
		const projectCwd = batch ? root : cwd;
		const find = async (query: string, results: DesktopSessionSearchResult[] = []) => {
			await searchManagedSessions(
				runtime,
				service,
				{ query, sourceKind, projectCwd },
				await listDesktopSessionSearchSources(runtime),
				cancel?.signal ?? new AbortController().signal,
				(hit) => results.push(hit),
			);
			return results;
		};
		expect(await find("search me")).toMatchObject([
			{
				sourceKind,
				sourceCwd: projectCwd,
				match: { field: "userMessage", entryId: "one" },
				session: { path, cwd, access: { readHistory: true, resume: false, delete: false, rename: false } },
			},
		]);
		expect((await find("task"))[0].match.field).toBe("title");
		expect(await find("private")).toEqual([]);
		for (const invalid of [
			{ agentId: "other" },
			{ id: "other" },
			{ path: "other" },
			{ cwd: `${root}-other` },
			{ bound: false },
		]) {
			current = { ...row, ...invalid };
			expect(await find("search me")).toEqual([]);
		}
		current = row;
		team = true;
		expect(await find("task")).toEqual([]);
		team = false;
		cancel = new AbortController();
		const cancelled: DesktopSessionSearchResult[] = [];
		await expect(find("search me", cancelled)).rejects.toMatchObject({ name: "AbortError" });
		expect(cancel.signal.aborted).toBe(true);
		expect(cancelled).toEqual([]);
		cancel = undefined;
		lease.abort();
		expect(await find("task")).toEqual([]);
		expect(reads).toEqual(Array(3).fill(`family:128:undefined:${path}`));
		expect([...allowedRoots]).toEqual([]);
		expect([...writers]).toEqual([]);
	});
	it("受管恢复校验已注册项目、原族身份、Team 所有权与访问权限，不以数据库字节冒充 JSONL 头", async () => {
		const cwd = await mkdtemp(join(import.meta.dirname, ".owned-desktop-"));
		temporaryRoots.push(cwd);
		const root = join(cwd, "sessions");
		const path = join(root, "owner.pi", "session.sqlite");
		await mkdir(join(root, "owner.pi"), { recursive: true });
		await writeFile(path, "not a JSONL header");
		vi.mocked(resolveDesktopRuntimeSessionRoots).mockReturnValue([{ cwd, sessionDir: root }]);
		let resume = false;
		const opened = new Map<string, string>();
		const modes: SessionConfig["executionMode"][] = [];
		const runtime = {
			async createSession(config: SessionConfig) {
				if (!config.sessionId || config.agent?.id !== "agent" || !config.sessionPath)
					throw new Error("Invalid bound session");
				modes.push(config.executionMode);
				opened.set(config.sessionId, config.sessionPath);
				return { sessionId: config.sessionId };
			},
			getSessionPath: (id: string) => opened.get(id),
			resolveSessionAccess: async () => ({ readHistory: true, resume, rename: false, delete: false }),
			resolveManagedSession: async (candidate: string) =>
				candidate === path
					? { id: "worker", agentId: "agent", cwd, path, familyId: "worker", familyPath: path }
					: undefined,
		} as unknown as RuntimeHost;
		let owned = true;
		const service = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => (owned ? [] : [...rows]),
		});
		await expect(service.openSession(path, "sandbox", "interactive")).rejects.toMatchObject({
			code: "INVALID_SESSION_PATH",
		});
		owned = false;
		await expect(service.openSession(path, "sandbox", "interactive")).rejects.toMatchObject({
			code: "SESSION_READ_ONLY",
		});
		resume = true;
		expect(await service.resolveSessionAccess(join(cwd, "other"), path)).toBeUndefined();
		expect(await service.resolveSessionAccess(cwd, path, "previous")).toBeUndefined();
		expect(await service.resolveSessionAccess(cwd, path, "worker")).toMatchObject({
			readHistory: true,
			resume: true,
		});
		expect(opened.size).toBe(0);
		expect(await service.openSession(path, "sandbox", "interactive")).toMatchObject({
			sessionId: "worker",
			sessionPath: path,
			cwd,
		});
		expect(opened.get("worker")).toBe(path);
		// Renderer 刷新和侧栏恢复都不指定模式，必须延续原写者的沙盒约束。
		await service.createSession(
			{ cwd, sessionPath: path, sessionId: "worker", agent: { id: "agent" } },
			"conversation",
			"interactive",
		);
		expect(modes).toEqual(["sandbox", "sandbox"]);
	});

	it("starts first-message auto-title when the turn is accepted without waiting for the assistant", async () => {
		const promptResult = deferred<{ status: "completed" }>();
		const autoTitleResult = deferred<string | null>();
		let sessionEventHandler: ((event: { type: "session.lifecycle"; phase: "agent_start" }) => void) | undefined;
		const unsubscribe = vi.fn();
		const runtime = {
			getMessages: vi.fn(() => []),
			getSessionPath: vi.fn(() => "C:/sessions/session-1.conversation.jsonl"),
			subscribe: vi.fn((_sessionId, handler) => {
				sessionEventHandler = handler;
				return unsubscribe;
			}),
			prompt: vi.fn(() => promptResult.promise),
			hasSessionExtension: () => true,
			invokeSessionExtension: vi.fn(() => autoTitleResult.promise),
			renameSessionById: vi.fn(async () => {}),
		} as unknown as RuntimeHost;
		const changedEvents: Array<{ cwd: string; sessionPath: string }> = [];
		const stopListening = onConversationListChanged((event) => changedEvents.push(event));
		const service = new DesktopConversationService(runtime);

		try {
			const turn = service.promptInteractiveSession(
				"session-1",
				{ text: "Explain the retry policy" },
				"C:/workspace",
			);
			expect(runtime.invokeSessionExtension).not.toHaveBeenCalled();

			sessionEventHandler?.({ type: "session.lifecycle", phase: "agent_start" });
			expect(runtime.invokeSessionExtension).toHaveBeenCalledWith(
				"session-1",
				expect.objectContaining({ extensionId: "coding-agent.session-assistance" }),
				{ userText: "Explain the retry policy", assistantText: "" },
			);

			autoTitleResult.resolve("Retry policy");
			await vi.waitFor(() => {
				expect(changedEvents).toEqual([
					{ cwd: "C:/workspace", sessionPath: "C:/sessions/session-1.conversation.jsonl" },
				]);
			});

			// The title task has completed while the agent turn is still unresolved.
			expect(unsubscribe).toHaveBeenCalledOnce();
			promptResult.resolve({ status: "completed" });
			await expect(turn).resolves.toEqual({ status: "completed" });
		} finally {
			stopListening();
		}
	});

	it("首轮无自动标题扩展时不订阅标题事件，正常提交原始提问", async () => {
		const runtime = {
			getMessages: () => [],
			getSessionPath: () => undefined,
			hasSessionExtension: () => false,
			subscribe() {
				throw Error("unexpected title subscription");
			},
			prompt: async (_id: string, request: { text: string }) => ({ status: "completed", text: request.text }),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);
		await expect(service.promptInteractiveSession("session-1", { text: "hello" })).resolves.toEqual({
			status: "completed",
			text: "hello",
		});
	});
	it("does not auto-title a session that already has messages", async () => {
		const runtime = {
			getMessages: vi.fn(() => [{ role: "user" }]),
			getSessionPath: vi.fn(() => "C:/sessions/session-1.conversation.jsonl"),
			subscribe: vi.fn(),
			prompt: vi.fn(async () => ({ status: "completed" as const })),
			invokeSessionExtension: vi.fn(),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		await expect(
			service.promptInteractiveSession("session-1", { text: "Second question" }, "C:/workspace"),
		).resolves.toEqual({ status: "completed" });
		expect(runtime.subscribe).not.toHaveBeenCalled();
		expect(runtime.invokeSessionExtension).not.toHaveBeenCalled();
	});

	it("已登记目录也不能让旧 JSONL 获得访问权或触发恢复", async () => {
		const root = await createTemporaryRoot();
		const cwd = join(root, "project");
		const sessionDir = join(root, "sessions");
		await mkdir(sessionDir);
		const files = ["normal.conversation.jsonl", "legacy.jsonl", "team.conversation.jsonl"].map((name) =>
			join(sessionDir, name),
		);
		for (const path of files) await writeFile(path, "{}\n");
		const [normal, legacy, team] = files;
		const remote = "ssh://host/srv/App";
		vi.mocked(resolveDesktopRuntimeSessionRoots).mockReturnValue([
			{ cwd, sessionDir },
			{ cwd: remote, sessionDir },
		]);
		const writable = { readHistory: true, resume: true, rename: true, delete: true };
		const readOnly = { ...writable, resume: false };
		const resolveSessionAccess = vi.fn(async (path: string) => (path === legacy ? readOnly : writable));
		const checked: string[] = [];
		const service = new DesktopConversationService({ resolveSessionAccess } as unknown as RuntimeHost, {
			async filterUserSessions(sessions) {
				checked.push(...sessions.map(({ path }) => path));
				return sessions.filter(({ path }) => path !== team);
			},
		});
		for (const target of [normal, legacy, team]) {
			expect(await service.resolveSessionAccess(cwd, target)).toBeUndefined();
			await expect(service.openSession(target, undefined, "interactive")).rejects.toMatchObject({
				code: "INVALID_SESSION_PATH",
			});
			await expect(
				service.createSession({ cwd, sessionPath: target }, "conversation", "interactive"),
			).rejects.toMatchObject({ code: "INVALID_SESSION_PATH" });
		}
		expect(await service.resolveSessionAccess(remote, normal)).toBeUndefined();
		expect(checked).toEqual([]);
		expect(await service.resolveSessionAccess(remote.toLowerCase(), normal)).toBeUndefined();
		expect(await service.resolveSessionAccess(cwd, team)).toBeUndefined();
		expect(await service.resolveSessionAccess(cwd, join(sessionDir, "missing.jsonl"))).toBeUndefined();
		expect(await service.resolveSessionAccess(join(root, "other"), normal)).toBeUndefined();
		const outside = join(root, "outside.jsonl");
		await writeFile(outside, "{}\n");
		expect(await service.resolveSessionAccess(cwd, outside)).toBeUndefined();
		const linkDir = join(root, "alias");
		await symlink(sessionDir, linkDir, "junction");
		vi.mocked(resolveDesktopRuntimeSessionRoots).mockReturnValue([
			{ cwd, sessionDir: linkDir },
			{ cwd, sessionDir },
		]);
		expect(await service.resolveSessionAccess(cwd, join(linkDir, "legacy.jsonl"))).toBeUndefined();
		if (process.platform !== "win32") {
			const link = join(sessionDir, "file.jsonl");
			await symlink(outside, link);
			expect(await service.resolveSessionAccess(cwd, link)).toBeUndefined();
		}
		expect(resolveSessionAccess.mock.calls).toEqual([]);
	});

	it("adds host capabilities to listed sessions", async () => {
		const cwd = await createTemporaryRoot();
		const sessionPath = join(cwd, "managed.pi", "session.sqlite");
		const listSessions = vi.fn(async () => [
			{ id: "legacy", cwd, path: join(cwd, "old.jsonl"), firstMessage: "private", modifiedAt: 99 },
			{
				id: "session-1",
				path: sessionPath,
				cwd,
				firstMessage: "hello",
				modifiedAt: 1,
			},
		]);
		const resolveSessionAccess = vi.fn(async () => ({
			readHistory: true,
			resume: false,
			rename: true,
			delete: true,
		}));
		const runtime = { listSessions, resolveSessionAccess } as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		expect(await service.listSessions(cwd)).toEqual([
			expect.objectContaining({
				id: "session-1",
				access: {
					readHistory: true,
					resume: false,
					rename: true,
					delete: true,
				},
			}),
		]);
		expect(resolveSessionAccess).toHaveBeenCalledWith(sessionPath);
	});

	it("removes product-owned Conversations before resolving ordinary-session capabilities", async () => {
		const cwd = await createTemporaryRoot();
		const teamPath = join(cwd, "team.pi", "session.sqlite");
		const ordinaryPath = join(cwd, "ordinary.pi", "session.sqlite");
		const listSessions = vi.fn(async () => [
			{ id: "team", path: teamPath, cwd, firstMessage: "team", modifiedAt: 2 },
			{ id: "ordinary", path: ordinaryPath, cwd, firstMessage: "hello", modifiedAt: 1 },
		]);
		const resolveSessionAccess = vi.fn(async () => ({
			readHistory: true,
			resume: true,
			rename: true,
			delete: true,
		}));
		const ownership: Pick<ConversationOwnershipCatalogPort, "filterUserSessions"> = {
			async filterUserSessions<T extends { readonly path: string }>(sessions: readonly T[]): Promise<T[]> {
				return sessions.filter((session) => session.path === ordinaryPath);
			},
		};
		const runtime = { listSessions, resolveSessionAccess } as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime, ownership);

		await expect(service.listSessions(cwd)).resolves.toEqual([expect.objectContaining({ id: "ordinary" })]);
		expect(resolveSessionAccess).toHaveBeenCalledOnce();
		expect(resolveSessionAccess).toHaveBeenCalledWith(ordinaryPath);
	});

	it("rejects direct ordinary-chat opens for Team-owned Conversations", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = join(root, "member.pi", "session.sqlite");
		const resolveManagedSession = async () => ({
			id: "member",
			agentId: "agent",
			cwd: root,
			path: sessionPath,
			familyId: "member",
			familyPath: sessionPath,
		});
		const runtime = {
			resolveManagedSession,
			resolveSessionAccess: vi.fn(),
			createSession: vi.fn(),
		} as unknown as RuntimeHost;
		const ownership = {
			filterUserSessions: async <T extends { readonly path: string }>(sessions: readonly T[]) => [...sessions],
			getOwner: vi.fn(async () => ({
				kind: "agent-team" as const,
				teamId: "team-1",
				teamSessionId: "team-session-1",
				role: "coordination" as const,
			})),
		};
		const service = new DesktopConversationService(runtime, ownership);

		const error = await service.openSession(sessionPath, "sandbox", "interactive").catch((reason: unknown) => reason);

		expect(error).toMatchObject<Partial<DesktopConversationError>>({
			code: "INVALID_SESSION_PATH",
			details: { teamId: "team-1", teamSessionId: "team-session-1" },
		});
		expect(runtime.resolveSessionAccess).not.toHaveBeenCalled();
		expect(runtime.createSession).not.toHaveBeenCalled();
	});

	it("rejects direct ordinary-session creation from a Team-owned path", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = join(root, "member.pi", "session.sqlite");
		const resolveManagedSession = async () => ({
			id: "member",
			agentId: "agent",
			cwd: root,
			path: sessionPath,
			familyId: "member",
			familyPath: sessionPath,
		});
		const runtime = { resolveManagedSession, createSession: vi.fn() } as unknown as RuntimeHost;
		const ownership = {
			filterUserSessions: async <T extends { readonly path: string }>(sessions: readonly T[]) => [...sessions],
			getOwner: vi.fn(async () => ({
				kind: "agent-team" as const,
				teamId: "team-1",
				teamSessionId: "team-session-1",
				role: "member" as const,
			})),
		};
		const service = new DesktopConversationService(runtime, ownership);

		const error = await service
			.createSession({ cwd: root, sessionPath }, "other", "interactive")
			.catch((reason: unknown) => reason);

		expect(error).toMatchObject<Partial<DesktopConversationError>>({
			code: "INVALID_SESSION_PATH",
			details: { teamId: "team-1", teamSessionId: "team-session-1" },
		});
		expect(runtime.createSession).not.toHaveBeenCalled();
	});

	it("rejects history-only sessions before handing them to the interactive backend", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = join(root, "member.pi", "session.sqlite");
		const resolveManagedSession = async () => ({
			id: "member",
			agentId: "agent",
			cwd: root,
			path: sessionPath,
			familyId: "member",
			familyPath: sessionPath,
		});
		await mkdir(join(root, "member.pi"));
		vi.mocked(resolveDesktopRuntimeSessionRoots).mockReturnValue([{ cwd: root, sessionDir: root }]);
		await writeFile(sessionPath, "{}\n", "utf8");
		const runtime = {
			resolveManagedSession,
			resolveSessionAccess: vi.fn(async () => ({
				readHistory: true,
				resume: false,
				rename: true,
				delete: true,
			})),
			createSession: vi.fn(),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const error = await service.openSession(sessionPath, "sandbox", "interactive").catch((reason: unknown) => reason);
		expect(error).toMatchObject<Partial<DesktopConversationError>>({ code: "SESSION_READ_ONLY" });
		expect(runtime.createSession).not.toHaveBeenCalled();
	});

	it("maps session ownership conflicts by runtime code instead of error name", async () => {
		const cwd = await createTemporaryRoot();
		const runtime = {
			createSession: vi.fn(async () => {
				throw runtimeError("SESSION_LOCKED", "this message may change", false);
			}),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const error = await service.createSession({ cwd }, "other", "interactive").catch((reason: unknown) => reason);
		expect(error).toMatchObject<Partial<DesktopConversationError>>({ code: "SESSION_LOCKED" });
	});

	it("maps concurrent turns by runtime code instead of error message", async () => {
		const runtime = {
			getState: vi.fn(() => ({ isStreaming: false })),
			getMessages: vi.fn(() => []),
			prompt: vi.fn(async () => {
				throw runtimeError("SESSION_BUSY", "unrelated wording", true);
			}),
			abort: vi.fn(async () => undefined),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const error = await service
			.runTurn({
				session: {
					sessionId: "session-1",
					sessionPath: "C:/sessions/session-1.conversation.jsonl",
					cwd: "C:/workspace",
					listCwd: "C:/workspace",
					source: "interactive",
				},
				prompt: { text: "hello" },
				timeoutMs: 1_000,
			})
			.catch((reason: unknown) => reason);
		expect(error).toMatchObject<Partial<DesktopConversationError>>({ code: "SESSION_BUSY" });
	});

	it("preserves structured provider diagnostics when a turn is rejected", async () => {
		const runtime = {
			getState: vi.fn(() => ({ isStreaming: false })),
			getMessages: vi.fn(() => []),
			prompt: vi.fn(async () => {
				throw runtimeError("INTERNAL_ERROR", "quota exhausted", false, "provider", {
					statusCode: 402,
					provider: "deepseek",
					modelId: "deepseek-chat",
					providerCode: "insufficient_quota",
				});
			}),
			abort: vi.fn(async () => undefined),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const error = await service
			.runTurn({
				session: {
					sessionId: "session-1",
					sessionPath: "C:/sessions/session-1.conversation.jsonl",
					cwd: "C:/workspace",
					listCwd: "C:/workspace",
					source: "interactive",
				},
				prompt: { text: "hello" },
				timeoutMs: 1_000,
			})
			.catch((reason: unknown) => reason);

		expect(error).toMatchObject({
			code: "TURN_FAILED",
			details: {
				code: "INTERNAL_ERROR",
				retryable: false,
				origin: "provider",
				details: { statusCode: 402, provider: "deepseek", modelId: "deepseek-chat" },
			},
		});
	});

	it("preserves structured failures returned as a prompt receipt", async () => {
		const runtime = {
			getState: vi.fn(() => ({ isStreaming: false })),
			getMessages: vi.fn(() => []),
			prompt: vi.fn(async () => ({
				status: "failed" as const,
				turnId: "turn-1",
				error: {
					code: "AI_AUTHENTICATION_FAILED",
					message: "provider authentication failed",
					retryable: false,
					origin: "provider" as const,
					details: { provider: "openai" },
				},
			})),
			abort: vi.fn(async () => undefined),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const error = await service
			.runTurn({
				session: {
					sessionId: "session-1",
					sessionPath: "C:/sessions/session-1.jsonl",
					cwd: "C:/workspace",
					listCwd: "C:/workspace",
					source: "interactive",
				},
				prompt: { text: "hello" },
				timeoutMs: 1_000,
			})
			.catch((reason: unknown) => reason);

		expect(error).toMatchObject({
			code: "TURN_FAILED",
			details: {
				code: "AI_AUTHENTICATION_FAILED",
				retryable: false,
				origin: "provider",
				details: { provider: "openai" },
			},
		});
	});

	it("runs manual context compaction through the RuntimeHost control port", async () => {
		const compactSessionContext = vi.fn(async () => ({
			summary: "summary",
			firstKeptEntryId: "entry-2",
			tokensBefore: 91_000,
		}));
		const runtime = {
			getState: vi.fn(() => ({ contextTokens: 91_000, contextWindow: 100_000 })),
			compactSessionContext,
			abortSessionContextCompaction: vi.fn(),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		const result = await service.compactSessionContext(
			{
				sessionId: "session-1",
				sessionPath: "C:/sessions/session-1.conversation.jsonl",
				cwd: "C:/workspace",
				listCwd: "C:/workspace",
				source: "debug",
			},
			"preserve decisions",
		);

		expect(result).toMatchObject({ tokensBefore: 91_000, firstKeptEntryId: "entry-2" });
		expect(compactSessionContext).toHaveBeenCalledWith("session-1", {
			customInstructions: "preserve decisions",
		});
	});
});

describe("DesktopConversationService agent binding", () => {
	function createProfile(): AgentProfile {
		return {
			id: "agent-1",
			revision: 1,
			name: "Reviewer",
			description: "reviews code",
			mentionHandle: "reviewer",
			blueprintId: "blueprint-1",
			systemPrompt: "You review code.",
			abilities: { selectionMode: "custom", skills: ["review"], mcpServers: [], plugins: [] },
			scope: { kind: "library" },
			createdAt: 0,
			updatedAt: 0,
		};
	}

	function createRuntime(sessionPath: string): RuntimeHost {
		return {
			createSession: vi.fn(async () => ({ sessionId: "session-1" })),
			getSessionPath: vi.fn(() => sessionPath),
			subscribe: vi.fn(() => () => undefined),
		} as unknown as RuntimeHost;
	}

	it("binds a new session to the selected Agent and reports it back", async () => {
		const cwd = await createTemporaryRoot();
		const sessionPath = join(cwd, "session.sqlite");
		const runtime = createRuntime(sessionPath);
		const service = new DesktopConversationService(runtime, undefined, async () =>
			createAgentTeamDocument([createProfile()]),
		);

		const session = await service.createSession({ cwd, agentProfileId: "agent-1" }, "other", "interactive");

		expect(session.profile).toEqual({ scenario: "project", agentMode: "work" });
		expect(session.agentProfileId).toBe("agent-1");
		expect(await readSessionAgentBinding(sessionPath)).toBe("agent-1");
	});

	it("rejects a new session whose Agent was deleted while the picker was stale", async () => {
		const cwd = await createTemporaryRoot();
		const runtime = createRuntime(join(cwd, "session.sqlite"));
		const service = new DesktopConversationService(runtime, undefined, async () => createAgentTeamDocument([]));

		const error = await service
			.createSession({ cwd, agentProfileId: "agent-1" }, "other", "interactive")
			.catch((reason: unknown) => reason);

		expect(error).toMatchObject<Partial<DesktopConversationError>>({ code: "AGENT_PROFILE_UNAVAILABLE" });
		expect(runtime.createSession).not.toHaveBeenCalled();
	});

	it("已绑定的 Agent 消失后不自动切换到普通执行身份", async () => {
		const cwd = await createTemporaryRoot();
		const sessionPath = join(cwd, "session.sqlite");
		await writeFile(sessionPath, "{}\n", "utf8");
		await recordSessionAgentBinding(sessionPath, "agent-1");
		const runtime = Object.assign(createRuntime(sessionPath), {
			resolveManagedSession: async () => ({
				id: "session-1",
				path: sessionPath,
				cwd,
				agentId: "agent",
				familyId: "session-1",
				familyPath: sessionPath,
				modifiedAt: 1,
				firstMessage: "",
			}),
		});
		const service = new DesktopConversationService(runtime, undefined, async () => createAgentTeamDocument([]));

		await expect(service.createSession({ cwd, sessionPath }, "other", "interactive")).rejects.toMatchObject({
			code: "AGENT_PROFILE_UNAVAILABLE",
		});
		expect(runtime.createSession).not.toHaveBeenCalled();
	});
});

describe("DesktopConversationService remote projects", () => {
	it("opens a remote project in full-access even when the user's default is sandbox", async () => {
		// 沙箱只约束本机进程。带着 sandbox 进入远程会话，读写与命令工具会整组消失且不报错。
		const root = await createTemporaryRoot();
		const createSession = vi.fn(async () => ({ sessionId: "session-1" }));
		const runtime = {
			createSession,
			getSessionPath: vi.fn(() => join(root, "session.sqlite")),
			subscribe: vi.fn(() => () => undefined),
		} as unknown as RuntimeHost;
		const service = new DesktopConversationService(runtime);

		await service.createSession({ cwd: "ssh://host-1/srv/app", executionMode: "sandbox" }, "other", "interactive");

		expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ executionMode: "full-access" }));
	});
});

async function createTemporaryRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-square-desktop-session-access-"));
	temporaryRoots.push(root);
	return root;
}
