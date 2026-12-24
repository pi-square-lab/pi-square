import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverMcp, type McpGrant } from "@tengen/cli-host/durable/text-binding";
import { codingAgentSessionShardPath } from "@tengen/coding-agent/bootstrap";
import { CONFIG_DIR_NAME } from "@tengen/coding-agent/config";
import * as knowledge from "@tengen/runtime-knowledge";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import { SshConnection, type SshHost, type SshProcessRunner, WslConnection } from "@tengen/ssh-transport";
import type { Cron } from "croner";
import type { BrowserWindow } from "electron";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { occupiedBatchProjects } from "../batch-tasks/batch-task-executor.js";
import { BatchTaskService } from "../batch-tasks/batch-task-service.js";
import { KB_PROCESSING_CWD, KB_PROCESSING_SESSION_DIR } from "../config/desktop-config-store.js";
import * as conversations from "../conversations/desktop-conversation-service.js";
import { DesktopConversationService } from "../conversations/desktop-conversation-service.js";
import { DesktopSessionViewer } from "../conversations/desktop-session-viewer.js";
import { parsePromptRequest } from "../conversations/prompt-request-schema.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { SessionHistoryViewer } from "../conversations/session-history-viewer.js";
import { readDesktopSessionState } from "../conversations/session-hydration.js";
import { writeModelsConfig } from "../models/model-settings-service.js";
import { initScheduler, shutdownScheduler, syncTaskSchedule, unscheduleTaskInCron } from "../scheduler/scheduler.js";
import { SchedulerService } from "../scheduler/scheduler-service.js";
import { executeTask } from "../scheduler/task-executor.js";
import { broadcastSshHostsChanged } from "../ssh/ssh-events.js";
import { coexistAutomation } from "./coexist-automation.js";
import { chooseCoexistProject } from "./coexist-project.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { refreshSharedModelRuntime } from "./host-services.js";
import { localMcp } from "./managed-mcp.fixture.js";
import { entries, provider, type ToolCall } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";

const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises"),
		path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "coexist-chat-"));
	vi.stubEnv("TENGEN_HOME", home);
	vi.stubEnv("TENGEN_CODING_AGENT_DIR", path.join(home, "agent"));
	return {
		home,
		settings: {
			workspacePath: home,
			projects: [] as { path: string }[],
			archivedProjects: [],
			sshHosts: [] as SshHost[],
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			experimental: { tengenCli: true },
			knowledgeBase: { enabled: true, processingModelKey: "local/offline", pollIntervalMinutes: 0 },
		},
	};
});
vi.mock("../ipc/fs.js", async () => {
	const { KB_PROCESSING_CWD, KB_PROCESSING_SESSION_DIR } = await import("../config/desktop-config-store.js");
	return {
		KB_PROCESSING_CWD,
		KB_PROCESSING_SESSION_DIR,
		allowProjectRoot() {},
		updateDesktopConfig: async (change: (previous: typeof state.settings) => typeof state.settings) =>
			Object.assign(state.settings, change(state.settings)),
		readDesktopConfig: async () => state.settings,
	};
});
vi.mock("../config/desktop-config-store.js", async (original) => ({
	...(await original<object>()),
	readConfigSync: () => state.settings,
	readDesktopConfig: async () => state.settings,
}));
const timers = vi.hoisted(() => new Set<Cron>());
// 只记录原 Cron 实例；由测试显式触发其真实回调，不等待下一次墙钟时刻。
vi.mock("croner", async (load) => {
	const original = await load<{ Cron: typeof Cron }>();
	return {
		Cron: class extends original.Cron {
			constructor(...args: ConstructorParameters<typeof Cron>) {
				super(...args);
				if (typeof args[2] === "function") timers.add(this);
			}
			override stop() {
				timers.delete(this);
				super.stop();
			}
		},
	};
});
const external = vi.hoisted(() => ({
	cwd: "",
	confirm: 1,
	mcp: false,
	content: false,
	repeat: false,
	prompts: [] as string[],
	appName: "tengen2",
	changed: new Set<() => void>(),
	secrets: 0,
}));
vi.mock("electron", () => ({
	app: {
		get isPackaged() {
			return !!process.resourcesPath;
		},
		get name() {
			return external.appName;
		},
		getPath: () => state.home,
		getAppPath: () => state.home,
		getVersion: () => "1.0.0",
	},
	BrowserWindow: { getAllWindows: () => [] },
	powerMonitor: { on() {} },
	dialog: {
		showOpenDialog: async () => ({ filePaths: [external.cwd] }),
		showMessageBox: async (_window: unknown, options: { message: string; detail: string }) => {
			const automation = options.message === "runtime.automationConfirm";
			if (automation) external.prompts.push(options.detail);
			return { response: external.confirm, checkboxChecked: automation ? external.repeat : external.mcp };
		},
	},
}));
const connections = vi.hoisted(() => new Map<string, SshConnection>());
vi.mock("../ssh/ssh-runtime.js", () => ({
	getSshConnection: (id: string) => connections.get(id),
	getSshHost: (id: string) => state.settings.sshHosts.find((h) => h.id === id),
}));
vi.mock("../models/model-credential-store.js", () => ({
	getDesktopModelCredentialStore: () => ({
		has: () => true,
		get: () => {
			external.secrets++;
			return "isolated";
		},
	}),
}));
vi.mock("../models/model-settings-host.js", () => ({
	onDesktopModelSettingsChanged: (listener: () => void) => {
		external.changed.add(listener);
		return () => external.changed.delete(listener);
	},
}));
vi.mock("../builtin-browser/index.js", () => ({
	getBuiltinBrowserHost: () => undefined,
	createBuiltinBrowserAgentToolSource: () => ({}),
}));
vi.mock("@tengen/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession() {},
	recordAutomationRunStarted() {},
	recordAutomationTaskCreated() {},
	recordBatchProjectCreated() {},
	recordBatchRunStarted() {},
	recordKnowledgeBaseManualScan() {},
	recordKnowledgeBaseProcessingRound() {},
	recordKnowledgeBaseProcessingResult() {},
	recordKnowledgeBaseSnapshot() {},
	recordKnowledgeBaseProcessingUsage() {},
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: async () => {},
	getAvailableMacosSandboxExecPath: () => undefined,
}));
vi.mock("../i18n/index.js", () => ({
	mainT: (key: string, fields?: object) => (fields ? `${key} ${JSON.stringify(fields)}` : key),
}));
vi.mock("../plugins/plugin-catalog.js", () => ({
	pluginAgentContributionService: {},
	listPlugins: () =>
		external.content
			? [
					{
						id: "content-creation",
						rootPath: state.home,
						activeVersion: "0.1.3",
						source: "archive",
						installedAt: "original",
						updatedAt: "first",
						enabled: true,
						grantedPermissions: ["agent.toolHandler.execute", "agent.tools.register"],
					},
				]
			: [],
}));
vi.mock("../notifications/index.js", () => ({ recordSessionAttention() {} }));
vi.mock("../webhook/index.js", () => ({
	getWebhookManager() {
		throw new Error("Unexpected webhook");
	},
}));
vi.mock("../im-host/index.js", () => ({
	getImHost() {
		throw new Error("Unexpected IM");
	},
}));
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(state.home, { recursive: true, force: true, maxRetries: 3 });
});

async function fixture(name: string) {
	const cwd = join(state.home, name),
		directory = codingAgentSessionShardPath(cwd);
	await mkdir(cwd);
	await mkdir(directory, { recursive: true });
	state.settings.projects.push({ path: cwd });
	const tools = new Map<number, ToolCall>();
	const server = await provider(tools, new Map());
	const lease = new AbortController();
	const kernel: string[] = [];
	const receipts: string[] = [];
	const recovery = { confirm: false };
	function open(mcp?: McpGrant, scheduling = false, batchRecords?: DesktopRuntimeHost["batchRecords"]) {
		const scheduler = scheduling
			? coexistAutomation(
					{ isDestroyed: () => false } as BrowserWindow,
					cwd,
					"local/offline",
					server.model.baseUrl,
					lease.signal,
					() => lease.signal.throwIfAborted(),
				)
			: undefined;
		const durable = createManagedDesktopProject({
			automation: scheduler?.authorize,
			entries,
			directory,
			model: server.model,
			scope: { family: "first", subject: "test", revision: "v1", cwd, agentId: "coding-agent" },
			leases: new Map([
				["first", lease.signal],
				["next", lease.signal],
			]),
			interactiveTextFamilies: new Set(["first", "next"]),
			desktopText: {
				verify: () => lease.signal.throwIfAborted(),
				mcp,
				async confirmCancellation(id) {
					receipts.push(id);
					return recovery.confirm;
				},
			},
			executionMode: "sandbox",
			useProxy: false,
			resolveCredential: async () => "isolated",
		});
		const runtime = new DesktopRuntimeHost({
			durable: { ...durable, batchRecords },
			decoratePromptRequest: async (_, input) => ({
				...input,
				context: [{ type: "space_sibling_projects", content: "another-project", modelVisible: true }],
			}),
			sessionBackend: {
				async createAssembly(request) {
					kernel.push(request.cwd!);
					throw new Error("Kernel route");
				},
			},
		});
		onTestFinished(() => runtime.close());
		return { runtime, service: new DesktopConversationService(runtime), scheduler };
	}
	const config = { cwd, scenario: "project" as const, executionMode: "sandbox" as const };
	return { ...server, config, kernel, directory, open, lease, tools, receipts, recovery };
}
const input = (text: string) =>
	parsePromptRequest({ messageId: `user-${text}`, text, modelKey: "local/offline", streamingBehavior: "followUp" });

it("桌面项目新建、发送、退出后从列表仅凭路径重开，原键重提不重复派发", async () => {
	const { config, open, calls, kernel, directory } = await fixture("日常项目");
	const first = open();
	const session = await first.service.createSession(config, "conversation", "interactive");
	expect(session.sessionPath).toMatch(/session\.sqlite$/);
	expect(readDesktopSessionState(first.runtime, session.sessionId, session.profile)).toMatchObject({
		agentMode: "work",
		scenario: "project",
		executionMode: "sandbox",
	});
	const outcome = await first.service.promptInteractiveSession(session.sessionId, input("hello"), config.cwd);
	expect(outcome.status).toBe("completed");
	expect(calls[0]).toContain("Work Mode");
	expect(calls[0]).not.toContain("another-project");
	await first.runtime.close();
	const second = open();
	const [row] = await second.service.listSessions(config.cwd);
	expect(row).toMatchObject({ path: session.sessionPath, access: { readHistory: true, resume: true } });
	const restored = await second.service.createSession(
		{ ...config, sessionPath: row.path },
		"conversation",
		"interactive",
	);
	expect(restored.sessionId).toBe(session.sessionId);
	expect(second.runtime.getMessages(restored.sessionId)).toHaveLength(2);
	expect((await second.service.promptInteractiveSession(restored.sessionId, input("hello"))).turnId).toBe(
		outcome.turnId,
	);
	expect((await second.service.promptInteractiveSession(restored.sessionId, input("again"))).status).toBe("completed");
	expect(calls[1]).toContain("result-1");
	const next = await second.service.createSession(config, "conversation", "interactive");
	expect(next.sessionId).not.toBe(restored.sessionId);
	expect(second.runtime.getMessages(next.sessionId)).toEqual([]);
	await expect(second.service.createSession(config, "conversation", "interactive")).rejects.toThrow();
	expect((await readdir(directory)).filter((f) => f.endsWith(".pi"))).toHaveLength(2);
	expect(kernel).toEqual([]);
	expect(calls).toHaveLength(2);
}, 30000);

it("拒绝窗口换身份、全访问和未授权模型，失败不占用名额也不回退", async () => {
	const { config, open, calls, kernel, lease } = await fixture("拒绝");
	const { service, runtime } = open();
	for (const override of [
		{ sessionId: "first" },
		{ executionMode: "full-access" as const },
		{ agentMode: "coding" },
		{ enableBackgroundTasks: true },
		{ scenario: "conversation" as const },
	]) {
		await expect(service.createSession({ ...config, ...override }, "conversation", "interactive")).rejects.toThrow(
			"managedProjectRejected",
		);
	}
	const s = await service.createSession(config, "conversation", "interactive");
	for (const extra of [{ modelKey: "local/other" }, { reasoning: "high" }, { metadata: { unattended: true } }])
		await expect(
			service.promptInteractiveSession(s.sessionId, { ...input("forbidden"), ...extra }),
		).rejects.toThrow();
	expect(runtime.getMessages(s.sessionId)).toEqual([]);
	lease.abort();
	await expect(service.promptInteractiveSession(s.sessionId, input("late"))).rejects.toThrow();
	await expect(service.createSession(config, "conversation", "interactive")).rejects.toThrow();
	expect(calls).toEqual([]);
	expect(kernel).toEqual([]);
}, 20000);

it("同项目并发新建分配独立身份，旧记录和其他项目仍走原后端", async () => {
	const { config, open, kernel, directory } = await fixture("并发新建");
	const { service } = open();
	const create = () => service.createSession(config, "conversation", "interactive");
	const sessions = await Promise.all([create(), create()]);
	expect(new Set(sessions.map((s) => s.sessionId)).size).toBe(2);
	expect(new Set(sessions.map((s) => s.sessionPath)).size).toBe(2);
	const native = new FileConversationRepository({ rootDir: directory });
	await native.create({ sessionId: "native", cwd: config.cwd, createdAt: 1 });
	const sessionPath = native.resolveConversationPath("native");
	await native.close();
	await expect(service.createSession({ ...config, sessionPath }, "conversation", "interactive")).rejects.toThrow(
		"Kernel route",
	);
	const other = join(state.home, "未选择");
	await expect(service.createSession({ ...config, cwd: other }, "conversation", "interactive")).rejects.toThrow(
		"Kernel route",
	);
	expect(kernel).toEqual([config.cwd, other]);
}, 20000);

it("窗口用相同固定模型排队，停止首轮后保留可继续的原队列", async () => {
	const { config, open, held, calls } = await fixture("排队");
	const { service, runtime } = open();
	const { sessionId } = await service.createSession(config, "conversation", "interactive");
	held.add(1);
	const running = service.promptInteractiveSession(sessionId, input("first"));
	try {
		await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
		const queued = await service.promptInteractiveSession(sessionId, input("next"));
		expect(queued.status).toBe("queued");
		expect(await service.promptInteractiveSession(sessionId, input("next"))).toMatchObject({
			queueItemId: queued.queueItemId,
		});
	} finally {
		await runtime.abort(sessionId);
	}
	expect((await running).status).toBe("cancelled");
	await runtime.resumeQueue(sessionId);
	await expect
		.poll(() => runtime.getMessages(sessionId).at(-1), { timeout: 5000 })
		.toMatchObject({ role: "assistant", content: [{ text: "result-2" }] });
	expect(calls).toHaveLength(2);
}, 20000);

it("共存版自动化首次确认、同会话续跑和取消不改变窗口权限，编辑后不再触发", async () => {
	const f = await fixture("定时报告");
	const { runtime, service, scheduler: policy } = f.open(undefined, true);
	const shared = await import("../runtime.js");
	const sharedGetter = vi.spyOn(shared, "getSharedRuntime").mockReturnValue(runtime);
	onTestFinished(async () => {
		await shutdownScheduler();
		sharedGetter.mockRestore();
		external.confirm = 1;
		external.repeat = false;
		external.prompts.length = 0;
	});
	await initScheduler(policy!.scheduled);
	const getter = vi.spyOn(conversations, "getDesktopConversationService").mockReturnValue(service);
	onTestFinished(() => getter.mockRestore());
	const scheduler = new SchedulerService({
		getRuntime: () => runtime,
		syncTask: syncTaskSchedule,
		unscheduleTask: unscheduleTaskInCron,
		isKnownProject: async () => true,
		sameProjectPath: (a, b) => a === b,
		conversationCwd: f.config.cwd,
	});
	const task = await scheduler.createTask({
		name: "日报",
		prompt: "authorized report",
		enabled: true,
		model: { key: "local/offline" },
		schedule: { kind: "interval", everyMinutes: 60, startAt: Date.now() + 3600000 },
		runTarget: { mode: "same-session", projectCwd: f.config.cwd, sessionPath: null },
	});
	const { id } = task;
	const latest = async () => (await scheduler.getHistory(id))[0];
	expect(timers.size).toBe(0);
	external.confirm = 1;
	await executeTask(task, runtime, { trigger: "manual" });
	expect(await latest()).toMatchObject({ status: "failed", error: "runtime.automationDenied" });
	expect(f.calls).toEqual([]);
	expect(await service.listSessions(f.config.cwd)).toEqual([]);
	expect(timers.size).toBe(0);
	external.confirm = 0;
	external.repeat = true;
	await scheduler.runNow(id);
	await expect.poll(() => timers.size, { timeout: 10000 }).toBe(1);
	expect(external.prompts).toHaveLength(2);
	expect(external.prompts[1]).toContain(task.prompt);
	expect((await latest()).error).toBeUndefined();
	expect(await latest()).toMatchObject({
		status: "success",
		responsePreview: "result-1",
		sessionPath: expect.stringMatching(/session\.sqlite$/),
	});
	const { sessionId, sessionPath } = await latest();
	expect(f.calls[0]).toContain("Work Mode");
	expect(f.calls[0]).not.toContain("another-project");
	expect(runtime.getState(sessionId!).executionMode).toBe("sandbox");
	await runtime.disposeSession(sessionId!);
	const tick = () => [...timers][0].trigger();
	await tick();
	await expect.poll(async () => (await latest()).responsePreview, { timeout: 10000 }).toBe("result-2");
	expect(await latest()).toMatchObject({ status: "success", sessionPath, responsePreview: "result-2" });
	expect(f.calls[1]).toContain("result-1");
	f.held.add(3);
	await tick();
	await expect.poll(() => f.calls.length, { timeout: 8000 }).toBe(3);
	await scheduler.abort(id);
	await expect.poll(async () => (await latest()).status, { timeout: 8000 }).toBe("aborted");
	expect(await latest()).toMatchObject({ status: "aborted", sessionPath });
	await expect(
		runtime.prompt(sessionId!, {
			text: task.prompt,
			modelKey: "local/offline",
			messageId: "stolen",
			metadata: { unattended: true, automationTaskId: id },
		}),
	).rejects.toThrow();
	expect((await service.promptInteractiveSession(sessionId!, input("follow"))).status).toBe("completed");
	expect(external.prompts).toHaveLength(2);
	const cold = coexistAutomation(
		{ isDestroyed: () => false } as BrowserWindow,
		f.config.cwd,
		"local/offline",
		f.model.baseUrl,
		new AbortController().signal,
		() => {},
	);
	expect(cold.scheduled(await scheduler.getTask(id))).toBe(false);
	await scheduler.updateTask(id, { prompt: "unapproved" });
	expect(timers.size).toBe(0);
	await executeTask(await scheduler.getTask(id), runtime, { trigger: "schedule" });
	expect(await latest()).toMatchObject({ status: "failed", error: "runtime.automationDenied" });
	external.repeat = false;
	const single = await scheduler.updateTask(id, {
		runTarget: { mode: "new-session", projectCwd: f.config.cwd },
		prompt: "one-shot",
		model: { key: "local/offline", reasoning: "off" },
	});
	await executeTask(single, runtime, { trigger: "manual", onTaskChanged: syncTaskSchedule });
	expect(await latest()).toMatchObject({ status: "success", responsePreview: "result-5" });
	expect((await latest()).sessionPath).not.toBe(sessionPath);
	expect(f.calls[4]).not.toContain("authorized report");
	expect(timers.size).toBe(0);
	const other = join(state.home, "other-schedule");
	state.settings.projects.push({ path: other });
	for (const patch of [
		{ notifyClaw: true },
		{ notifyClaw: false, runTarget: { mode: "new-session" as const, projectCwd: other } },
	]) {
		await executeTask(await scheduler.updateTask(id, patch), runtime, { trigger: "manual" });
		expect(await latest()).toMatchObject({ status: "failed", error: "runtime.automationUnsupported" });
		expect((await latest()).notifyError).toBeUndefined();
	}
	expect(external.prompts).toHaveLength(3);
	expect(f.calls).toHaveLength(5);
	expect(f.kernel).toEqual([]);
}, 30000);

async function mcpFixture(name: string) {
	const f = await fixture(name);
	const remote = await localMcp();
	const catalog = await discoverMcp({ server: "docs", url: remote.url });
	expect(catalog.map((tool) => tool.name)).toEqual(["lookup", "unselected"]);
	const [tool] = catalog;
	const open = async (provision: boolean, sessionPath?: string) => {
		const { runtime, service } = f.open({ server: "docs", url: remote.url, tool, provision });
		const { sessionId } = await service.createSession({ ...f.config, sessionPath }, "conversation", "interactive");
		return { runtime, sessionId, send: (text: string) => service.promptInteractiveSession(sessionId, input(text)) };
	};
	const approvals: string[] = [];
	const decision = { allow: true };
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
			approvals.push(req.message);
			return decision.allow ? "allow_once" : "deny";
		}),
	);
	f.tools.set(1, { name: "mcp_docs_lookup", input: { query: "样本" } });
	return { ...f, open, remote, approvals, decision };
}

it("受管 MCP 只展示所选工具，核对参数后真实调用；重开不重发，拒绝不能沿用批准", async () => {
	const { open, remote, approvals, calls, tools, decision } = await mcpFixture("MCP调用");
	const first = await open(true);
	const done = await first.send("lookup");
	expect(calls[0]).toContain("mcp_docs_lookup");
	expect(calls[0]).not.toContain("unselected");
	expect(calls[0]).not.toContain(remote.url);
	expect(approvals[0]).toContain("样本");
	expect(remote.requests).toEqual([{ name: "lookup", input: { query: "样本" } }]);
	expect(calls[1]).toContain("verified:样本");
	const path = first.runtime.getSessionPath(first.sessionId)!;
	await first.runtime.close();
	const next = await open(false, path);
	expect((await next.send("lookup")).turnId).toBe(done.turnId);
	decision.allow = false;
	tools.set(3, { name: "mcp_docs_lookup", input: { query: "拒绝" } });
	await next.send("deny");
	expect(approvals).toHaveLength(2);
	expect(approvals[1]).toContain("拒绝");
	expect(remote.requests).toHaveLength(1);
	expect(calls[3]).toContain("failed");
}, 30000);

it("受管 MCP 审批后重核定义，变化时不调用；同名隐藏工具也不能替换", async () => {
	const { open, remote, calls, approvals } = await mcpFixture("MCP换版");
	const session = await open(true);
	remote.state.description = "Different server tool";
	await session.send("change");
	expect(approvals).toHaveLength(1);
	expect(remote.discovery).toHaveLength(2);
	expect(remote.requests).toEqual([]);
	expect(calls[1]).toContain("failed");
	remote.state.duplicate = true;
	await expect(discoverMcp({ server: "docs", url: remote.url })).rejects.toThrow("Ambiguous MCP tool");
}, 20000);

it.each(["续问", "继续队列"])(
	"受管 MCP 等待审批时取消，迟到的允许不派发，确认后可%s",
	async (action) => {
		const { open, remote, calls, receipts, recovery } = await mcpFixture(`MCP待审${action}`);
		const session = await open(true);
		let notify!: () => void;
		const shown = new Promise<void>((resolve) => {
			notify = resolve;
		});
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (_req, signal) => {
				notify();
				if (!signal?.aborted)
					await new Promise<void>((done) => signal?.addEventListener("abort", () => done(), { once: true }));
				return "allow_once";
			}),
		);
		const pending = session.send("stop");
		await shown;
		await expect(session.runtime.abort(session.sessionId)).resolves.toBeUndefined();
		expect((await pending).status).toBe("cancelled");
		await expect(session.runtime.resumeQueue(session.sessionId)).rejects.toThrow("mcpBlocked");
		expect(receipts[0]).toMatch(/^[a-f0-9]{64}$/);
		recovery.confirm = true;
		if (action === "继续队列") await expect(session.runtime.resumeQueue(session.sessionId)).resolves.toBeUndefined();
		expect((await session.send("next")).status).toBe("completed");
		expect(receipts).toEqual([receipts[0], receipts[0]]);
		expect(remote.requests).toEqual([]);
		expect(calls).toHaveLength(2);
	},
	20000,
);

it("受管 MCP 取消已发请求中止网络，未知结果不补发", async () => {
	const { open, remote, receipts } = await mcpFixture("MCP取消");
	remote.state.hold = true;
	const first = await open(true);
	const path = first.runtime.getSessionPath(first.sessionId)!;
	const pending = Promise.allSettled([first.send("hold")]);
	await expect.poll(() => remote.requests.length, { timeout: 8000 }).toBe(1);
	const stopped = await Promise.allSettled([first.runtime.abort(first.sessionId)]);
	expect(await pending).toMatchObject([{ status: "rejected", reason: { code: "failed", source: "worker" } }]);
	expect(stopped).toMatchObject([{ status: "rejected", reason: { code: "failed", source: "worker" } }]);
	await expect.poll(() => remote.state.closed).toBe(true);
	await first.runtime.close();
	await expect(open(false, path)).rejects.toThrow();
	expect(receipts).toEqual([]);
	expect(remote.requests).toHaveLength(1);
}, 20000);

it("共存版批量项目从原服务逐项审批来源和产物，专属会话释放后仍可回看", async () => {
	const { model, tools, calls, config, open } = await fixture("批量来源");
	const folders = ["first", "second"].map((name) => join(config.cwd, name));
	for (const [i, path] of folders.entries()) {
		await mkdir(path);
		await writeFile(join(path, "ref.txt"), `source-${i}`);
		tools.set(1 + 3 * i, { name: "read_project_file", input: {} });
		tools.set(2 + 3 * i, { name: "create_project_file", input: { content: `report-${i}` } });
	}
	const setup = new BatchTaskService(() => {
		throw new Error("Unexpected Kernel");
	});
	const project = await setup.createProject({
		name: "批量验证",
		folders,
		prompt: "Read reference and write report",
		concurrency: 1,
		modelKey: "local/offline",
		executionMode: "sandbox",
		artifactPatterns: ["report.md"],
	});
	const { chooseCoexistBatch } = await import("./coexist-batch.js");
	const lease = new AbortController();
	const window = { isDestroyed: () => false } as BrowserWindow;
	const choose = () =>
		chooseCoexistBatch(window, project.id, {
			model,
			entries,
			resolveCredential: async () => "isolated",
			useProxy: false,
			subject: "test",
			signal: lease.signal,
			verify: () => lease.signal.throwIfAborted(),
		});
	external.confirm = 1;
	expect(await choose()).toBeUndefined();
	external.confirm = 0;
	onTestFinished(() => {
		external.confirm = 1;
		lease.abort();
	});
	const binding = (await choose())!;
	const service = new BatchTaskService(binding.route);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
			approvals.push(req.resolvedTarget!);
			return "allow_once";
		}),
	);
	await service.startProject(project.id);
	await expect.poll(() => occupiedBatchProjects(), { timeout: 18000 }).not.toContain(project.id);
	const tasks = (await service.getProject(project.id)).tasks;
	expect(tasks.map((t) => t.status)).toEqual(["completed", "completed"]);
	expect(approvals).toEqual(tasks.flatMap((t) => [join(t.sourcePath, "ref.txt"), join(t.cwd, "report.md")]));
	for (const [i, t] of tasks.entries()) {
		expect(await readFile(join(t.cwd, "report.md"), "utf8")).toBe(`report-${i}`);
		expect(calls[1 + 3 * i]).toContain(`source-${i}`);
		expect(calls[1 + 3 * i]).not.toContain(`source-${1 - i}`);
		expect(t.sessionPath).toMatch(/session\.sqlite$/);
		const row = await binding.lookup(t.sessionPath!);
		expect(row?.id).toBe(t.id);
		expect(JSON.stringify(await binding.read(t.sessionPath!, t.id, false))).toContain(`result-${3 + i * 3}`);
	}
	const cold = (await choose())!;
	const shared = open(undefined, false, cold);
	const updates: unknown[] = [];
	const fail = (error: unknown) => {
		throw error;
	};
	const viewer = new DesktopSessionViewer(shared.runtime, shared.service, new SessionHistoryViewer(fail), fail);
	onTestFinished(() => viewer.reset());
	const path = tasks[0].sessionPath!;
	expect(await shared.service.resolveSessionAccess(tasks[1].cwd, path)).toBeUndefined();
	expect(await shared.service.resolveSessionAccess(tasks[0].cwd, path, tasks[1].id)).toBeUndefined();
	await expect(shared.service.openSession(path, undefined, "interactive")).rejects.toMatchObject({
		code: "SESSION_READ_ONLY",
	});
	await viewer.subscribe(path, (_, snapshot) => updates.push(snapshot));
	expect(JSON.stringify((await viewer.open(path)).history)).toContain("report-0");
	expect(shared.runtime.getRunningSessionPaths()).toEqual([]);
	const changed = await service.updateProject(project.id, { prompt: "changed" });
	expect(() => cold.route(changed.tasks[0], changed)).toThrow("batchUnavailable");
	expect(calls).toHaveLength(6);
	lease.abort();
	expect(updates).toContainEqual({ history: [], unavailable: true });
	await expect(binding.lookup(tasks[0].sessionPath!)).rejects.toThrow();
}, 30000);

it("共存版停止批次保留原路径，另一项不启动，重新确认后仅继续选中任务", async () => {
	const { model, held, calls, config } = await fixture("停止来源");
	const folders = ["left", "right"].map((name) => join(config.cwd, name));
	for (const path of folders) await mkdir(path);
	const setup = new BatchTaskService(() => {
		throw new Error("Unexpected Kernel");
	});
	const project = await setup.createProject({
		name: "停止批次",
		folders,
		concurrency: 1,
		prompt: "process",
		modelKey: "local/offline",
		executionMode: "sandbox",
	});
	const { chooseCoexistBatch } = await import("./coexist-batch.js");
	const lease = new AbortController();
	external.confirm = 0;
	onTestFinished(() => {
		external.confirm = 1;
		lease.abort();
	});
	async function open() {
		const binding = await chooseCoexistBatch({ isDestroyed: () => false } as BrowserWindow, project.id, {
			entries,
			model,
			subject: "test",
			signal: lease.signal,
			verify: () => lease.signal.throwIfAborted(),
			resolveCredential: async () => "isolated",
			useProxy: false,
		});
		return new BatchTaskService(binding!.route);
	}
	const service = await open();
	held.add(1);
	await service.startProject(project.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	await service.stopProject(project.id);
	await expect.poll(() => occupiedBatchProjects(), { timeout: 8000 }).not.toContain(project.id);
	const [first, second] = (await service.getProject(project.id)).tasks;
	expect([first.status, second.status]).toEqual(["paused", "pending"]);
	expect(first.sessionPath).toMatch(/session\.sqlite$/);
	expect(second.sessionPath).toBeUndefined();
	const cold = await open();
	await cold.resumeTask(project.id, first.id, "explicit resume");
	await expect.poll(() => occupiedBatchProjects(), { timeout: 10000 }).not.toContain(project.id);
	const result = await cold.getProject(project.id);
	expect(result.tasks[0]).toMatchObject({ status: "completed", sessionPath: first.sessionPath });
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("explicit resume");
	await expect(cold.deleteTaskSession(project.id, first.id)).rejects.toMatchObject({
		code: "BATCH_PROJECT_SESSION_PROTECTED",
	});
}, 30000);

it("共存版原生选择经共享运行时真实创建窗口会话，配置变更撤权并在退出时注销", async () => {
	const { config, model, calls, directory, tools } = await fixture("共享装配");
	const remote = await localMcp();
	const file = join(config.cwd, CONFIG_DIR_NAME, "mcp.json");
	await mkdir(join(config.cwd, CONFIG_DIR_NAME), { recursive: true });
	await writeFile(
		file,
		JSON.stringify({ mcpServers: { docs: { type: "http", url: remote.url, autoApprove: ["lookup"] } } }),
	);
	tools.set(1, { name: "mcp_docs_lookup", input: { query: "共享" } });
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
			approvals.push(req.message);
			return "allow_once";
		}),
	);
	external.cwd = config.cwd;
	const native = new FileConversationRepository({ rootDir: directory });
	await native.create({ sessionId: "native", cwd: config.cwd, createdAt: 1 });
	const nativePath = native.resolveConversationPath("native");
	await native.close();
	await writeModelsConfig({
		defaultModel: "local/offline",
		providers: {
			local: {
				api: model.api,
				baseUrl: model.baseUrl,
				credentialRef: "fixture",
				useProxy: false,
				models: [{ id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
			},
		},
	});
	const resourcesPath = join(state.home, "resources");
	await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
	const batch = await new BatchTaskService(() => {
		throw new Error("Unexpected Kernel");
	}).createProject({
		name: "入口批量",
		folders: [config.cwd],
		concurrency: 1,
		prompt: "batch",
		modelKey: "local/offline",
		executionMode: "sandbox",
	});
	const window = { isDestroyed: () => false } as BrowserWindow;
	const host: NodeJS.Process = Object.create(process);
	Object.defineProperties(host, {
		platform: { value: "win32" },
		argv: { value: [...process.argv, "--tengen2-managed-knowledge"], configurable: true },
		execPath: { value: "C:\\test\\tengen2.exe" },
		resourcesPath: { value: resourcesPath },
	});
	vi.stubGlobal("process", host);
	const project = await (async () => {
		try {
			external.appName = "Tengen";
			await expect(chooseCoexistProject(window)).rejects.toThrow(/identity/);
			external.appName = "tengen2";
			expect(await chooseCoexistProject(window)).toBeUndefined();
			expect(external.secrets).toBe(0);
			external.confirm = 0;
			const saved = host.argv;
			Object.defineProperty(host, "argv", { value: ["--tengen2-managed-automation"], configurable: true });
			const scheduled = await chooseCoexistProject(window);
			expect(scheduled?.scheduler).toBeDefined();
			expect(scheduled?.automation).toBeDefined();
			await scheduled!.connect({}).close();
			external.cwd = batch.id;
			Object.defineProperty(host, "argv", { value: ["--tengen2-managed-batch"], configurable: true });
			const selectedBatch = await chooseCoexistProject(window);
			expect(selectedBatch!.batchRecords!.route(batch.tasks[0], batch)).toMatchObject({ preserveOnStop: true });
			await selectedBatch!.connect({}).close();
			external.cwd = config.cwd;
			Object.defineProperty(host, "argv", { value: ["--tengen2-managed-content"], configurable: true });
			await expect(chooseCoexistProject(window)).rejects.toThrow("Missing content plugin");
			external.content = true;
			const contentProject = await chooseCoexistProject(window);
			const contentGroup = contentProject!.connect({});
			contentProject!.desktopText!.verify();
			external.content = false;
			expect(() => contentProject!.desktopText!.verify()).toThrow("managedModelRejected");
			await contentGroup.close();
			Object.defineProperty(host, "argv", { value: saved, configurable: true });
			external.mcp = true;
			return await chooseCoexistProject(window);
		} finally {
			vi.unstubAllGlobals();
		}
	})();
	const shared = await import("../runtime.js");
	shared.bindSharedRuntimeProject(project!);
	const runtime = shared.getSharedRuntime();
	try {
		expect(shared.getSharedRuntime()).toBe(runtime);
		expect(() => shared.bindSharedRuntimeProject(project!)).toThrow();
		const service = new DesktopConversationService(runtime);
		const session = await service.createSession(config, "conversation", "interactive");
		expect((await service.promptInteractiveSession(session.sessionId, input("hello"))).status).toBe("completed");
		expect(approvals).toHaveLength(1);
		expect(approvals[0]).toContain("共享");
		expect(calls[1]).toContain("verified:共享");
		expect(remote.requests).toEqual([{ name: "lookup", input: { query: "共享" } }]);
		const rows = await service.listSessions(config.cwd);
		expect(rows.map((row) => row.path)).toEqual(expect.arrayContaining([nativePath, session.sessionPath]));
		expect(await service.resolveSessionAccess(config.cwd, nativePath)).toMatchObject({
			readHistory: true,
			resume: true,
		});
		const { getKnowledgeService } = await import("../knowledge/knowledge-service.js");
		const root = join(state.home, "knowledges");
		const raw = join(knowledge.rawsDir(root), "manual", "intro.md");
		await mkdir(join(knowledge.rawsDir(root), "manual"), { recursive: true });
		await writeFile(raw, "knowledge sample");
		tools.set(3, { name: "kb_read_source", input: { path: raw } });
		await getKnowledgeService().scanNow();
		const previous = new FileConversationRepository({ rootDir: KB_PROCESSING_SESSION_DIR });
		await previous.create({ sessionId: "previous", cwd: KB_PROCESSING_CWD, createdAt: 1 });
		await previous.close();
		const historyRows = await service.listSessions(KB_PROCESSING_CWD);
		expect(historyRows.some((item) => item.id === "previous")).toBe(true);
		const record = historyRows.find((item) => item.path.endsWith("session.sqlite"))!;
		expect(record).toMatchObject({
			cwd: KB_PROCESSING_CWD,
			access: { readHistory: true, resume: false, rename: false, delete: false },
		});
		expect(record.path.startsWith(KB_PROCESSING_SESSION_DIR)).toBe(true);
		const updates: unknown[] = [];
		const viewer = new DesktopSessionViewer(
			runtime,
			service,
			new SessionHistoryViewer((error) => {
				throw error;
			}),
			(error) => {
				throw error;
			},
		);
		onTestFinished(() => viewer.reset());
		await viewer.subscribe(record.path, (_, item) => updates.push(item));
		const snapshot = await viewer.open(record.path);
		expect(JSON.stringify(snapshot.history)).toContain("knowledge sample");
		await expect(service.openSession(record.path, undefined, "interactive")).rejects.toMatchObject({
			code: "SESSION_READ_ONLY",
		});
		expect(await service.resolveSessionAccess(config.cwd, record.path)).toBeUndefined();
		expect(await service.resolveSessionAccess(KB_PROCESSING_CWD, record.path, "other")).toBeUndefined();
		const claimed = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => rows.filter((row) => row.path !== record.path),
		});
		expect(await claimed.resolveSessionAccess(KB_PROCESSING_CWD, record.path)).toBeUndefined();
		expect((await claimed.listSessions(KB_PROCESSING_CWD)).map((item) => item.id)).toEqual(["previous"]);
		await expect(runtime.createSession({ cwd: KB_PROCESSING_CWD, sessionPath: record.path })).rejects.toThrow(
			"knowledgeReadOnly",
		);
		expect(runtime.getRunningSessionPaths()).not.toContain(record.path);
		for (const changed of external.changed) changed();
		expect(updates).toContainEqual({ history: [], unavailable: true });
		await expect(viewer.open(record.path)).rejects.toThrow();
		await expect(service.promptInteractiveSession(session.sessionId, input("retired"))).rejects.toThrow();
		expect(calls).toHaveLength(4);
	} finally {
		shared.beginSharedRuntimeShutdown();
		await shared.disposeSharedRuntime();
	}
	expect(external.changed.size).toBe(0);
}, 30000);

it.each(["ssh", "wsl"] as const)(
	"受管远程 %s：断线不重发，重开原路径重新批准，换主机后撤权",
	async (kind) => {
		const { tools, model, calls } = await fixture(`remote-${kind}`);
		const host: SshHost = {
			id: `test-${kind}`,
			kind,
			label: "test",
			target: kind === "wsl" ? "Linux-Test" : "test.invalid",
			source: "manual",
		};
		const cwd = `ssh://${host.id}/srv/App`;
		state.settings.projects.push({ path: cwd });
		state.settings.sshHosts = [host];
		const sent: string[][] = [];
		let online = false;
		const runner: SshProcessRunner = {
			async run({ argv }) {
				const probe = argv.at(-1)?.includes("uname");
				if (!probe) sent.push([...argv]);
				return {
					aborted: false,
					exitCode: probe || online ? 0 : 255,
					stderr: "",
					stdout: Buffer.from(
						probe
							? "Linux\nx86_64\n"
							: "regular file\t8\t1\t./notes.txt\ndirectory\t1\t1\t./src\nregular file\t1\t1\t./.private\n",
					),
				};
			},
		};
		const connect = () =>
			connections.set(
				host.id,
				kind === "wsl"
					? new WslConnection({ ...host, distro: host.target }, { runner })
					: new SshConnection(host, { runner }),
			);
		connect();
		await writeModelsConfig({
			defaultModel: "local/offline",
			providers: {
				local: {
					api: model.api,
					baseUrl: model.baseUrl,
					credentialRef: "fixture",
					useProxy: false,
					models: [{ id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
				},
			},
		});
		refreshSharedModelRuntime();
		const resourcesPath = join(state.home, `resources-${kind}`);
		await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
		const isolated: NodeJS.Process = Object.create(process);
		Object.defineProperties(isolated, {
			platform: { value: "win32" },
			argv: { value: ["--tengen2-managed-remote"] },
			execPath: { value: "C:\\test\\tengen2.exe" },
			resourcesPath: { value: resourcesPath },
		});
		const approvals: string[] = [];
		let allow = true;
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
				approvals.push(req.resolvedTarget);
				if (approvals.length === 4) {
					connect();
					return "allow_once";
				}
				return allow ? "allow_once" : "deny";
			}),
		);
		onTestFinished(() => {
			state.settings.projects = state.settings.projects.filter((p) => p.path !== cwd);
			state.settings.sshHosts = [];
			connections.clear();
		});
		const config = { cwd, scenario: "project" as const };
		async function open(provision: boolean, path?: string) {
			external.confirm = 0;
			external.mcp = provision;
			external.cwd = state.home;
			vi.stubGlobal("process", isolated);
			const durable = await chooseCoexistProject({ isDestroyed: () => false } as BrowserWindow).finally(() =>
				vi.unstubAllGlobals(),
			);
			expect(durable?.cwd).toBe(cwd);
			const { createDesktopRuntimeComposition } = await import("./composition.js");
			const { runtime } = createDesktopRuntimeComposition(durable);
			onTestFinished(() => runtime.close());
			const service = new DesktopConversationService(runtime);
			if (path)
				expect(await service.listSessions(cwd)).toContainEqual(
					expect.objectContaining({ cwd, path, access: expect.objectContaining({ resume: true }) }),
				);
			const session = await service.createSession(
				{ ...config, sessionPath: path, executionMode: "full-access" },
				"conversation",
				"interactive",
			);
			expect(session.cwd).toBe(cwd);
			expect(runtime.getState(session.sessionId).executionMode).toBe("sandbox");
			return {
				...session,
				service,
				runtime,
				send: (text: string) => service.promptInteractiveSession(session.sessionId, input(text)),
			};
		}
		const tool = { name: "list_remote_project", input: {} };
		tools.set(1, tool);
		const first = await open(true);
		const previous = await first.send("offline");
		expect(JSON.parse(calls[1]).input.at(-1).output).toBe("failed");
		expect(sent).toHaveLength(1);
		expect(sent[0].at(-1)).toContain("/srv/App");
		expect(sent[0]).toContain(host.target);
		expect(first.sessionPath.startsWith(codingAgentSessionShardPath(cwd))).toBe(true);
		expect(first.runtime.readSessionWorkingDirectory(first.sessionId)).toBe(cwd);
		expect(await first.service.resolveSessionAccess(cwd.toLowerCase(), first.sessionPath)).toBeUndefined();
		await first.runtime.close();
		online = true;
		connect();
		const next = await open(false, first.sessionPath);
		expect(next.sessionId).toBe(first.sessionId);
		expect((await next.send("offline")).turnId).toBe(previous.turnId);
		expect(calls).toHaveLength(2);
		expect(sent).toHaveLength(1);
		tools.set(3, tool);
		await next.send("online");
		expect(calls[3]).toContain("notes.txt");
		expect(calls[3]).not.toContain(".private");
		expect(sent).toHaveLength(2);
		allow = false;
		tools.set(5, tool);
		await next.send("deny");
		expect(approvals).toEqual([cwd, cwd, cwd]);
		expect(sent).toHaveLength(2);
		if (kind === "wsl") {
			tools.set(7, tool);
			await expect(next.send("changed")).rejects.toThrow();
			expect(approvals).toHaveLength(4);
			expect(sent).toHaveLength(2);
		} else {
			state.settings.sshHosts = [{ ...host, target: "replacement" }];
			broadcastSshHostsChanged();
		}
		expect(() => next.runtime.getMessages(next.sessionId)).toThrow();
		await expect(next.send("retired")).rejects.toThrow();
		expect(calls).toHaveLength(kind === "wsl" ? 7 : 6);
	},
	40000,
);
