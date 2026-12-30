import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CodingAgentSandboxAuthorizationDecision } from "@pi-square/coding-agent/function-extensions";
import { CODING_AGENT_PERMISSION_MODE_SET } from "@pi-square/coding-agent/session-extensions";
import {
	createDurableProcesses,
	createDurableSessionDirectory,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import type { WebContents } from "electron";
import { expect, it, onTestFinished } from "vitest";
import { DesktopGoalController } from "../conversations/desktop-goal-controller.js";
import { DesktopSessionViewer } from "../conversations/desktop-session-viewer.js";
import { HistoryPreview } from "../conversations/history-preview.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { bindSandboxAuthorizationPage } from "../conversations/sandbox-authorization-page.js";
import {
	createSessionSubscriptions,
	readDesktopPlanState,
	readDesktopSessionState,
} from "../conversations/session-hydration.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { collectDurableControlSummary } from "./durable-control-summary.js";
import { managedDirectoryReader } from "./managed-directory-reader.js";
import { entries } from "./managed-model.fixture.js";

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
		createSessionBackend() {
			throw new Error("Kernel must not be constructed");
		},
		resolveSessionPath: async () => {
			throw new Error("Legacy path must not be inspected");
		},
		getDefaultExecutionMode: () => {
			change?.("mode", () => {
				revoked = true;
			});
			return "sandbox";
		},
		decoratePromptRequest: async (_id, input) => input,
		durable: {
			historySignal: () => new AbortController().signal,
			cwd,
			directory,
			// 只撤销 Desktop 主控的认领，保持独立 Host 物理能力未变，验证旧页面无法依赖下游兜底。
			resolveScope: (id) => (revoked ? undefined : resolveScope(id)),
			createDirectory: createDurableSessionDirectory,
			async prepareDirectory(create) {
				const reader = managedDirectoryReader(entries, new AbortController().signal);
				const ready = await reader.read<boolean>({ kind: "prepare", create }, () => ({
					directory,
					binding: { cwd, agentId: scope.agentId, revision: scope.revision },
					families: [scope.family],
				}));
				expect(ready).toBe(true);
			},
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

it("无批量授权的共享宿主和普通项目均不分配批次目录", async () => {
	const { runtime, cwd, directory, processes } = await setup();
	const unbound = new DesktopRuntimeHost({ decoratePromptRequest: async (_, request) => request });
	onTestFinished(() => unbound.close());
	for (const host of [unbound, runtime]) {
		expect(() => host.resolveBatchDirectory("family", cwd, directory)).toThrow("Invalid batch session binding");
	}
	expect(processes.current("worker")).toBeUndefined();
});

it.each([".tengen", ".tengen2", "sessions"])("旧目录、同目录 JSONL 及其别名不可重开、列表或预览：%s", async (name) => {
	const { runtime, cwd, config, directory, processes } = await setup();
	const source = join(cwd, name);
	await mkdir(source, { recursive: true });
	const alias = join(cwd, "alias");
	await symlink(source, alias, "junction");
	for (const file of ["latest.jsonl", "native.conversation.jsonl"]) {
		const path = join(source, file);
		await writeFile(path, "not a session");
		for (const target of [path, join(alias, file)]) {
			await expect(runtime.resolveSessionAccess(target)).rejects.toThrow("Unowned");
			await expect(runtime.readDesktopHistory(target)).rejects.toThrow("Unowned");
			await expect(runtime.createSession({ ...config, sessionPath: target })).rejects.toThrow("Unowned");
		}
		expect(await readFile(path, "utf8")).toBe("not a session");
	}
	expect(await runtime.listSessions(cwd, directory)).toEqual([]);
	expect(processes.current("worker")).toBeUndefined();
});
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
	await expect(first).rejects.toThrow("Untrusted");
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
	const viewer = new DesktopSessionViewer(
		runtime,
		{
			async resolveSessionAccess(project, candidate, id) {
				if (project === cwd && candidate === path && id === session.sessionId)
					return runtime.resolveSessionAccess(path);
			},
			onTeamClaim: () => undefined,
		},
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

it("受管会话无需本地扩展也可订阅、附着、读取状态、发送并重载历史", async () => {
	const { runtime, config } = await setup();
	const id = "family";
	const session = await runtime.createConversation({ ...config, sessionId: id });
	const events: string[] = [];
	const replayed: string[] = [];
	const subscriptions = createSessionSubscriptions({
		runtime,
		preview: new HistoryPreview(),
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

it("两个受管会话共享 Desktop；未授权不转投 Kernel，重载拒绝旧审批，新文档只批准原目标一次", async () => {
	const { runtime, cwd, directory, config, processes } = await setup();
	const finish = collectDurableControlSummary();
	onTestFinished(() => {
		finish();
	});
	await expect(
		runtime.createConversation({ ...config, agentDir: join(cwd, "agent"), executionMode: "full-access" }),
	).rejects.toThrow("Untrusted");
	await expect(
		runtime.createSession({ ...config, sessionId: "family", executionMode: "full-access" }),
	).rejects.toThrow("Unsupported Durable execution mode");
	expect(processes.current("host")).toBeUndefined();
	const first = await runtime.createConversation({ ...config, sessionId: "family" });
	const worker = processes.current("worker")!.child.pid;
	const second = await runtime.createConversation({ ...config, sessionId: "shared-0" });
	expect(finish()).toMatchObject({ created: 2, resumed: 0 });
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
