import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Api, createAssistantMessage, createAssistantMessageEventStream, type Model } from "@tengen/ai";
import type { CodingAgentSandboxAuthorizationDecision } from "@tengen/coding-agent/function-extensions";
import { CODING_AGENT_PERMISSION_MODE_SET } from "@tengen/coding-agent/session-extensions";
import {
	createDesktopHistoricalSessionFormat,
	createDesktopHistoricalSessionPathResolver,
	DesktopRuntimeBackendPool,
} from "@tengen/runtime-desktop";
import { FileConversationRepository, resolveConversationFilePath } from "@tengen/runtime-node/conversation";
import { createDurableProcesses, createMixedSessionDirectory, operationDigest } from "@tengen/runtime-node/durable";
import { createNodeLegacySessionHost } from "@tengen/runtime-node/host";
import type { WebContents } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { DesktopGoalController } from "../conversations/desktop-goal-controller.js";
import { DesktopSessionViewer } from "../conversations/desktop-session-viewer.js";
import { HistoryPreview } from "../conversations/history-preview.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { bindSandboxAuthorizationPage } from "../conversations/sandbox-authorization-page.js";
import { SessionHistoryViewer } from "../conversations/session-history-viewer.js";
import {
	createSessionSubscriptions,
	readDesktopPlanState,
	readDesktopSessionState,
} from "../conversations/session-hydration.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { collectDurableControlSummary } from "./durable-control-summary.js";

function kernel() {
	const model: Model<Api> = {
		id: "recorded",
		provider: "test",
		api: "openai-responses",
		name: "Recorded",
		baseUrl: "https://example.invalid",
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 1024,
		contextWindow: 32000,
	};
	return new DesktopRuntimeBackendPool({
		compositionDefaults: {
			activation: { mode: "explicit", toolNames: [] },
			initialModel: model,
			modelRegistry: {
				refresh() {},
				getAvailable: () => [model],
				find: () => model,
				getApiKey: async () => "test",
				setServerToken() {},
				loadRemoteModels: async () => undefined,
			},
			resolveSystemPromptOptions: () => ({ customPrompt: "Test", scenario: "conversation" }),
			streamFn() {
				const stream = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				message.content = [{ type: "text", text: "old route" }];
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		},
	});
}

function page() {
	const contents = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isLoadingMainFrame: () => false,
		mainFrame: {},
	});
	const sender = contents as unknown as WebContents;
	const pending = new Map<string, (decision: CodingAgentSandboxAuthorizationDecision) => void>();
	const requests = new Map<string, string>();
	const ui = bindSandboxAuthorizationPage(
		sender,
		getDesktopSandboxAuthorizationBroker(),
		(request, signal) =>
			new Promise((resolve) => {
				requests.set(request.sessionId, request.requestId);
				const finish = (decision: CodingAgentSandboxAuthorizationDecision) => {
					pending.delete(request.requestId);
					resolve(decision);
				};
				signal?.addEventListener("abort", () => finish("deny"), { once: true });
				pending.set(request.requestId, finish);
			}),
		pending,
	);
	onTestFinished(() => ui.dispose());
	return { pending, contents, requests, ui, sender };
}

async function setup(change?: (phase: "mode" | "reservation", revoke: () => void) => void, initiallyRevoked = false) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".desktop-durable-"));
	const directory = join(cwd, "sessions");
	await mkdir(directory);
	await mkdir(join(cwd, ".git"));
	let revoked = initiallyRevoked;
	let damaged = false;
	const reserved = new Set<string>();
	const scope = { family: "family", subject: "sandbox", revision: "v1", agentId: "agent", cwd };
	const resolveScope = (family: string) =>
		["family", "shared-0", "shared-1"].includes(family) ? { ...scope, family } : undefined;
	const entry = {
		entry: resolve(import.meta.dirname, "../../../../../packages/coding-agent/test/durable-backend/process-entry.ts"),
		args: () => [cwd],
	};
	let processes!: ReturnType<typeof createDurableProcesses>;
	const runtime = new DesktopRuntimeHost({
		createSessionBackend: kernel,
		resolveSessionPath: createDesktopHistoricalSessionPathResolver(
			createDesktopHistoricalSessionFormat().sessionCatalog,
		),
		sessionAccessResolver: {
			async resolve(path) {
				if (path.endsWith(".jsonl")) return { readHistory: true, resume: true, rename: true, delete: true };
			},
		},
		getDefaultExecutionMode: () => {
			change?.("mode", () => {
				revoked = true;
			});
			return "sandbox";
		},
		decoratePromptRequest: async (_id, input) => input,
		durable: {
			cwd,
			directory,
			// 只撤销 Desktop 主控的认领，保持独立 Host 物理能力未变，验证旧页面无法依赖下游兜底。
			resolveScope: (id) => (revoked ? undefined : resolveScope(id)),
			createDirectory: createMixedSessionDirectory,
			connect(interactions) {
				processes = createDurableProcesses({ host: entry, worker: entry, scope, resolveScope, interactions });
				return processes;
			},
			// 测试只访问活跃 Worker，不加载其它包的存储内部实现。
			onUnavailable: (issue) => expect(issue.reason).toBe("invalid"),
			listDurable: async (_, options) => {
				if (damaged)
					options.onUnavailable?.({ familyPath: join(directory, "bad.pi", "session.sqlite"), reason: "invalid" });
				return [];
			},
			isDurableFamilyReserved: async (_, id) => {
				change?.("reservation", () => {
					revoked = true;
				});
				return reserved.has(id);
			},
			readDurable: async () => {
				throw new Error("Unexpected offline read");
			},
			describeApproval(item) {
				if (item.target !== "file:fixed:v1" || item.digest !== operationDigest({})) return undefined;
				return {
					toolName: "publish_sample",
					capability: "file.write",
					target: "published",
					resolvedTarget: join(cwd, "published"),
					title: "Publish",
					message: "Write sample",
				};
			},
		},
	});
	onTestFinished(async () => {
		try {
			await runtime.close();
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
	const config = { cwd, sessionDir: directory, executionMode: "sandbox" as const };
	return {
		runtime,
		cwd,
		directory,
		config,
		reserved,
		processes,
		revoke() {
			revoked = true;
		},
		restore() {
			revoked = false;
		},
		damage() {
			damaged = true;
		},
	};
}

it("混合目录不完整时保留原生及旧版 JSONL 读取，完整时沿用原导入权限", async () => {
	const { runtime, cwd, directory, damage } = await setup();
	const native = new FileConversationRepository({ rootDir: directory });
	await native.create({ sessionId: "native", createdAt: 1, cwd });
	const path = native.resolveConversationPath("native");
	await native.close();
	const legacy = join(directory, "legacy.jsonl");
	await writeFile(
		legacy,
		JSON.stringify({ type: "session", version: 3, id: "legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
	);
	for (const target of [path, legacy])
		expect(await runtime.resolveSessionAccess(target)).toEqual({
			readHistory: true,
			resume: true,
			rename: true,
			delete: true,
		});
	damage();
	for (const target of [path, legacy])
		expect(await runtime.resolveSessionAccess(target)).toEqual({
			readHistory: true,
			resume: false,
			rename: false,
			delete: false,
		});
});

it.each(["source", "target"])("受管历史拒绝目录别名绕过预留：%s", async (alias) => {
	const { runtime, cwd, directory, reserved } = await setup();
	const link = join(cwd, "alias");
	await symlink(directory, link, "junction");
	const sessionPath = join(alias === "source" ? link : cwd, "old.jsonl");
	const source = JSON.stringify({ type: "session", version: 3, id: "old", timestamp: new Date(1).toISOString(), cwd });
	await writeFile(sessionPath, source);
	const host = createNodeLegacySessionHost({ defaultCwd: cwd, sessionsDirectory: directory });
	reserved.add(
		`legacy-import-${host.digest([await host.canonicalize(sessionPath), await host.readBytes(sessionPath)])}`,
	);
	const files = await readdir(directory);
	await expect(
		runtime.createSession({
			cwd,
			sessionPath,
			sessionDir: alias === "target" ? link : undefined,
			agentDir: join(cwd, "agent"),
		}),
	).rejects.toThrow("Invalid Desktop session directory");
	expect(await readdir(directory)).toEqual(files);
	expect(await readFile(sessionPath, "utf8")).toBe(source);
});

it("旧记录的恢复目标也要核对预留，释放后可复用、续问并按原格式分叉", async () => {
	const { runtime, directory, cwd, config, reserved, processes } = await setup();
	vi.stubEnv("TENGEN_HOME", cwd);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const sessionPath = join(directory, "history.jsonl");
	const timestamp = new Date(1).toISOString();
	const source = [
		{ type: "session", version: 3, id: "legacy", timestamp, cwd: "$TENGEN_HOME" },
		{
			type: "message",
			id: "first",
			parentId: null,
			timestamp,
			message: { role: "user", content: "previous", timestamp: 1 },
		},
	]
		.map((item) => JSON.stringify(item))
		.join("\n");
	await writeFile(sessionPath, source);
	const host = createNodeLegacySessionHost({ defaultCwd: cwd, sessionsDirectory: directory });
	const primary = `legacy-import-${host.digest([await host.canonicalize(sessionPath), await host.readBytes(sessionPath)])}`;
	const repo = new FileConversationRepository({ rootDir: directory });
	await repo.create({ sessionId: primary, createdAt: 2, cwd });
	await repo.close();
	const finish = collectDurableControlSummary();
	onTestFinished(() => {
		finish();
	});
	const primaryPath = resolveConversationFilePath(directory, primary);
	const before = await readFile(primaryPath, "utf8");
	const recovery = `${primary}-recovery`;
	const target = resolveConversationFilePath(directory, recovery);
	const open = () => runtime.createConversation({ ...config, sessionPath, agentDir: join(cwd, "agent") });
	reserved.add(recovery);
	await expect(open()).rejects.toThrow("identity unavailable");
	await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
	reserved.clear();
	const old = await open();
	expect(old.sessionPath).toBe(target);
	await old.prompt("follow-up");
	expect((await open()).sessionId).toBe(old.sessionId);
	const { path } = await old.forkSession("first");
	expect(path).toMatch(/\.conversation\.jsonl$/);
	const [header, seed] = (await readFile(path, "utf8")).split("\n");
	expect(JSON.parse(seed).sourceSessionPath).toBe(JSON.parse(header).parentSessionPath);
	expect(JSON.parse(seed).sourceSessionPath).toMatch(/^\$TENGEN_HOME\/sessions\//);
	const fork = await runtime.createConversation({ ...config, sessionPath: path, agentDir: join(cwd, "agent") });
	expect(JSON.stringify(fork.readHistory())).toContain("previous");
	expect(JSON.stringify(fork.readHistory())).not.toContain("follow-up");
	expect(JSON.stringify(old.readHistory())).toContain("old route");
	expect(finish()).toMatchObject({
		kernelCreated: 0,
		kernelResumed: 2,
		legacyImported: 1,
		legacyReused: 1,
		legacyIncompatible: 0,
		created: 0,
		resumed: 0,
	});
	expect(await readFile(primaryPath, "utf8")).toBe(before);
	expect(await readFile(sessionPath, "utf8")).toBe(source);
	expect(processes.current("worker")).toBeUndefined();
}, 15000);

it("普通请求与同名受管重入不可换路或跳过 Agent 校验", async () => {
	const { runtime, config, restore, processes } = await setup(undefined, true);
	const untrusted = {
		...config,
		sessionId: "family",
		agent: { id: "agent", sessionConfiguration: { policy: "unverified" } },
	};
	const first = runtime.createSession(untrusted);
	restore();
	await expect(runtime.createSession({ ...config, sessionId: "family" })).rejects.toThrow("pending");
	await expect(first).rejects.toThrow("changed");
	expect(processes.current("worker")).toBeUndefined();
	await expect(runtime.createSession(untrusted)).rejects.toThrow("Unsupported Desktop session binding");
	expect((await runtime.createSession({ ...config, sessionId: "family" })).sessionId).toBe("family");
}, 30000);

it.each(["mode", "reservation"] as const)("新建受管会话在 %s 撤销认领，不得切回 Kernel", async (phase) => {
	const { runtime, config, processes } = await setup((current, revoke) => {
		if (current === phase) revoke();
	});
	const input = { ...config, sessionId: "family", executionMode: undefined };
	const result = await runtime.createSession(input).then(
		() => "created",
		() => "rejected",
	);
	expect(result).toBe("rejected");
	expect(processes.current("worker")).toBeUndefined();
	expect(await runtime.listSessions(config.cwd, config.sessionDir)).toEqual([]);
});

it("审批显示后撤销 Desktop 认领，用户迟到的单次允许不能启动写入", async () => {
	const { runtime, cwd, config, revoke } = await setup();
	const { ui, sender, requests, pending } = page();
	const session = await runtime.createConversation({ ...config, sessionId: "shared-0" });
	const turn = session.prompt("publish_sample");
	await expect.poll(() => pending.size, { timeout: 5000 }).toBe(1);
	revoke();
	ui.respond({ sender, senderFrame: sender.mainFrame }, requests.get(session.sessionId)!, "allow_once");
	await turn;
	await expect(readFile(join(cwd, "published"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(session.readHistory()).toContainEqual(
		expect.objectContaining({ message: expect.objectContaining({ role: "toolResult", isError: true }) }),
	);
}, 30000);

it("另一族损坏时按精确路径仍可访问已确认历史，但不能重开或新建", async () => {
	const { runtime, cwd, directory, config, damage } = await setup();
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	await session.prompt("hello");
	damage();
	const rows = await runtime.listSessions(cwd, directory);
	expect(rows.map((row) => row.id)).toEqual(["family"]);
	expect(await runtime.resolveSessionAccess(rows[0].path)).toEqual({
		readHistory: true,
		resume: false,
		delete: false,
		rename: false,
	});
	expect(await runtime.resolveManagedSession(rows[0].path)).toMatchObject({ id: "family" });
	expect(await runtime.readDesktopHistory(rows[0].path)).toEqual(session.readHistory());
	await expect(runtime.createSession({ ...config, sessionPath: rows[0].path })).rejects.toThrow(
		"Incomplete session ownership",
	);
	await expect(runtime.createSession({ ...config, sessionId: "shared-1" })).rejects.toThrow(
		"Incomplete session ownership",
	);
}, 30000);

it("目录只读时查看器先订阅再打开受管历史，原写者继续时推送完整快照", async () => {
	const { runtime, cwd, config, damage, processes } = await setup();
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	await session.prompt("first");
	damage();
	const path = session.sessionPath!;
	expect(await runtime.resolveSessionAccess(path)).toMatchObject({ readHistory: true, resume: false });
	const expected = session.readHistory();
	expect(await runtime.readDesktopHistory(path)).toEqual(expected);
	const errors: unknown[] = [];
	const files = new SessionHistoryViewer(
		(error) => errors.push(error),
		() => {
			throw new Error("Unexpected JSONL reader");
		},
		() => {
			throw new Error("Unexpected file watcher");
		},
	);
	const viewer = new DesktopSessionViewer(
		runtime,
		{
			async resolveSessionAccess(project, candidate, id) {
				if (project === cwd && candidate === path && id === session.sessionId)
					return runtime.resolveSessionAccess(path);
			},
			onTeamClaim: () => undefined,
			async isUserSession() {
				throw new Error("Unexpected JSONL access");
			},
		},
		files,
		(error) => errors.push(error),
	);
	await expect.soft(viewer.open(path)).resolves.toEqual({ history: expected });
	onTestFinished(() => viewer.reset());
	const updates: unknown[] = [];
	const subscription = await viewer.subscribe(path, (_, snapshot) => updates.push(snapshot));
	expect(await viewer.open(path)).toEqual({ history: expected });
	await session.prompt("next");
	await expect.poll(() => updates.at(-1), { timeout: 5000 }).toEqual({ history: session.readHistory() });
	viewer.unsubscribe(subscription);
	expect(processes.activeFamilies()).toHaveLength(1);
	expect(errors).toEqual([]);
}, 30000);

it("本地会话通过异步扩展入口开启和关闭计划模式", async () => {
	const { runtime, cwd, config } = await setup();
	const { sessionId } = await runtime.createConversation({ ...config, agentDir: join(cwd, "agent") });
	for (const permissionMode of ["plan", "default"] as const) {
		await expect(
			runtime.invokeSessionExtension(sessionId, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode }),
		).resolves.toEqual({ permissionMode });
		await expect(readDesktopPlanState(runtime, sessionId)).resolves.toEqual({ permissionMode });
	}
});

it("受管会话无需本地扩展也可订阅、附着、读取状态、发送并重载历史", async () => {
	const { runtime, config } = await setup();
	const id = "family";
	const session = await runtime.createConversation({ ...config, sessionId: id });
	const events: string[] = [];
	const replayed: string[] = [];
	const subscriptions = createSessionSubscriptions({
		runtime,
		preview: new HistoryPreview(),
		viewer: { windowVersion: () => undefined },
		forwardSessionEvents: () => ({ listener: (event) => events.push(event.type), dispose() {} }),
		send: (target, event) => {
			if (event.type === "active_tools_update") replayed.push(target);
		},
	});
	const plugin = await subscriptions.subscribe(id);
	const initial = await subscriptions.attach(id);
	expect(initial.snapshot.history).toEqual([]);
	expect(replayed).toEqual([plugin.subscriptionId, initial.subscriptionId]);
	expect(readDesktopSessionState(runtime, id, { scenario: "project", agentMode: "coding" })).toMatchObject({
		scenario: "project",
		agentMode: "coding",
		executionMode: "sandbox",
	});
	await expect(readDesktopPlanState(runtime, id)).resolves.toEqual({ permissionMode: "default" });
	await expect(
		runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" }),
	).rejects.toThrow("Session extension host is unavailable");
	const goals = new DesktopGoalController(runtime);
	await expect(goals.read(id)).resolves.toBeNull();
	await expect(goals.start(id, "test")).rejects.toThrow("Session extension host is unavailable");
	await session.prompt("hello");
	expect(events).toContain("conversation.message.appended");
	subscriptions.unsubscribe(plugin.subscriptionId);
	subscriptions.unsubscribe(initial.subscriptionId);
	const again = await subscriptions.attach(id);
	expect(again.snapshot.history).toEqual(session.readHistory());
	expect(JSON.stringify(again.snapshot.history.at(-1))).toContain("ok");
	subscriptions.unsubscribe(again.subscriptionId);
}, 30000);

it("原 Kernel 与两个受管会话共享 Desktop；重载拒绝旧审批，新文档只批准原目标一次", async () => {
	const { runtime, cwd, directory, config, processes } = await setup();
	const finish = collectDurableControlSummary();
	onTestFinished(() => {
		finish();
	});
	const old = await runtime.createConversation({
		...config,
		agentDir: join(cwd, "agent"),
		executionMode: "full-access",
	});
	expect(old.sessionPath).toMatch(/\.conversation\.jsonl$/);
	await old.prompt("kernel");
	expect(JSON.stringify(old.readHistory())).toContain("old route");
	await expect(
		runtime.createSession({ ...config, sessionId: "family", executionMode: "full-access" }),
	).rejects.toThrow("Unsupported Durable execution mode");
	expect(processes.current("host")).toBeUndefined();
	const first = await runtime.createConversation({ ...config, sessionId: "family" });
	const worker = processes.current("worker")!.child.pid;
	const second = await runtime.createConversation({ ...config, sessionId: "shared-0" });
	expect(finish()).toMatchObject({ kernelCreated: 1, kernelResumed: 0, created: 2, resumed: 0 });
	expect(first.sessionPath).toMatch(/session\.sqlite$/);
	expect(processes.current("worker")?.child.pid).toBe(worker);
	await expect(
		runtime.createSession({ ...config, sessionPath: join(directory, "unsupported.sqlite") }),
	).rejects.toThrow("Unowned");
	const headless = await runtime.createConversation({ ...config, sessionId: "shared-1" });
	await headless.prompt("publish_sample");
	await expect(readFile(join(cwd, "published"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(headless.readHistory()).toContainEqual(
		expect.objectContaining({ message: expect.objectContaining({ role: "toolResult", isError: true }) }),
	);
	await headless.dispose();
	expect((await runtime.listSessions(cwd, directory)).map((row) => row.id)).toEqual(
		expect.arrayContaining(["family", "shared-0"]),
	);
	await expect(runtime.setGlobalExecutionMode("full-access")).rejects.toThrow("Unsupported");
	await expect(
		runtime.createSession({ ...config, sessionPath: second.sessionPath, sessionId: first.sessionId }),
	).rejects.toThrow("Unsupported");
	await expect(
		runtime.createSession({ ...config, sessionPath: first.sessionPath, executionMode: "full-access" }),
	).rejects.toThrow("Unsupported");
	expect(await runtime.resolveSessionAccess(first.sessionPath!)).toEqual({
		resume: true,
		readHistory: true,
		delete: false,
		rename: false,
	});
	const { contents, pending, requests, ui, sender } = page();
	const previous = sender.mainFrame;
	const denial = first.prompt("publish_sample");
	await expect.poll(() => pending.size, { timeout: 5000 }).toBe(1);
	const original = requests.get(first.sessionId)!;
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	ui.respond({ sender, senderFrame: previous }, original, "allow_once");
	await denial;
	await expect(readFile(join(cwd, "published"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(await runtime.readDesktopHistory(first.sessionPath!)).toContainEqual(
		expect.objectContaining({ message: expect.objectContaining({ role: "toolResult", isError: true }) }),
	);
	contents.mainFrame = {};
	contents.emit("did-finish-load");
	const granted = second.prompt("publish_sample");
	await expect.poll(() => pending.size, { timeout: 5000 }).toBe(1);
	const next = requests.get(second.sessionId)!;
	ui.respond({ sender, senderFrame: previous }, next, "allow_once");
	expect(pending.has(next)).toBe(true);
	ui.respond({ sender, senderFrame: sender.mainFrame }, next, "allow_once");
	await granted;
	expect(await readFile(join(cwd, "published"), "utf8")).toBe("committed");
	expect((await readFile(join(cwd, "effects"), "utf8")).trim().split("\n")).toHaveLength(1);
	await second.dispose();
	await first.prompt("hello");
	expect(JSON.stringify(first.readHistory().at(-1))).toContain("ok");
}, 30000);
