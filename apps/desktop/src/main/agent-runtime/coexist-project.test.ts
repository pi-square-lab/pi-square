import { channel } from "node:diagnostics_channel";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { discoverMcp, type McpGrant } from "@pi-square/cli-host/durable/text-binding";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import {
	CODING_AGENT_BACKGROUND_TASK_KILL,
	CODING_AGENT_BACKGROUND_TASK_OUTPUT,
	CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED,
	CODING_AGENT_BACKGROUND_TASKS_READ,
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_PERMISSION_MODE_SET,
	CODING_AGENT_SUBAGENT_INTERRUPT,
	CODING_AGENT_SUBAGENT_RESULT,
	CODING_AGENT_SUBAGENTS_READ,
	CODING_AGENT_TODO_CLEAR,
	CODING_AGENT_TODO_READ,
	readCodingAgentBackgroundTasksObservation,
	readCodingAgentPlanModeObservation,
	readCodingAgentSubagentsObservation,
	readCodingAgentTodoObservation,
} from "@pi-square/coding-agent/session-extensions";
import * as knowledge from "@pi-square/runtime-knowledge";
import type { DurableSupervisor } from "@pi-square/runtime-node/durable";
import { SshConnection, type SshHost, type SshProcessRunner, WslConnection } from "@pi-square/ssh-transport";
import type { Cron } from "croner";
import type { BrowserWindow } from "electron";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import type { AdmissionStep } from "../../shared/admission-dialog.js";
import type { DesktopSessionSearchResult } from "../../shared/session-search.js";
import { getModePrompt } from "../agent-modes/index.js";
import { updateAgentSettingsDocument } from "../agent-settings/settings-document-store.js";
import { occupiedBatchProjects } from "../batch-tasks/batch-task-executor.js";
import { BatchTaskService } from "../batch-tasks/batch-task-service.js";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_CONVERSATION_SESSION_DIR,
	KB_PROCESSING_CWD,
	KB_PROCESSING_SESSION_DIR,
} from "../config/desktop-config-store.js";
import * as conversations from "../conversations/desktop-conversation-service.js";
import { DesktopConversationService } from "../conversations/desktop-conversation-service.js";
import { DesktopGoalController } from "../conversations/desktop-goal-controller.js";
import { DesktopSessionViewer } from "../conversations/desktop-session-viewer.js";
import { HistoryPreview } from "../conversations/history-preview.js";
import { searchManagedSessions } from "../conversations/managed-session-search.js";
import { getDesktopPlanReviewBroker } from "../conversations/plan-review-broker.js";
import { parsePromptRequest } from "../conversations/prompt-request-schema.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { readSessionAgentMode, resolveAgentModeStorePath } from "../conversations/session-agent-mode-store.js";
import { readDesktopPlanState, readDesktopSessionState } from "../conversations/session-hydration.js";
import { listDesktopSessionSearchSources } from "../conversations/session-search-sources.js";
import { getDesktopUserQuestionBroker } from "../conversations/user-question-broker.js";
import { persistImageCache } from "../image-cache/image-cache-service.js";
import { readModelsConfigSync, writeModelsConfig } from "../models/model-settings-service.js";
import { initScheduler, shutdownScheduler, syncTaskSchedule, unscheduleTaskInCron } from "../scheduler/scheduler.js";
import { SchedulerService } from "../scheduler/scheduler-service.js";
import { executeTask } from "../scheduler/task-executor.js";
import { getDesktopSkillService } from "../skills/skill-service.js";
import { broadcastSshHostsChanged } from "../ssh/ssh-events.js";
import { coexistAutomation } from "./coexist-automation.js";
import { chooseCoexistProject, chooseInteractiveProject } from "./coexist-project.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { refreshSharedModelRuntime } from "./host-services.js";
import { localMcp } from "./managed-mcp.fixture.js";
import { completionsProvider, entries, provider, type ToolCall } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";
import { SessionStopController } from "./stop-session-work.js";

const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises"),
		path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp/pi-square/capacity");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "coexist-chat-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", path.join(home, "agent"));
	return {
		home,
		settings: {
			workspacePath: home,
			projects: [] as { path: string }[],
			archivedProjects: [],
			sshHosts: [] as SshHost[],
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			experimental: { piSquareCli: true, agentSkills: false },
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
	interactivePrompts: undefined as AdmissionStep[] | undefined,
	durableSummaries: [] as unknown[],
	secondInstance: new Set<(event: unknown, argv: string[]) => Promise<void>>(),
	pauseRequests: [] as { detail: string; defaultId?: number; cancelId?: number }[],
	pauseChoice: 1,
	pendingOperations: [] as string[],
	plainAlternates: false,
	service: undefined as { allow: boolean; prompts: string[]; reads: number } | undefined,
	cwd: "",
	confirm: 1,
	productContext: 1,
	pluginEffects: false,
	compaction: undefined as boolean | undefined,
	children: undefined as { approve: boolean; prompts: string[] } | undefined,
	mcp: false,
	workspace: undefined as { provision: boolean; edit: boolean } | undefined,
	connected: undefined as
		| { source: "plugin" | "mcp"; provision: boolean; approvals: string[]; approve?: boolean }
		| undefined,
	content: false,
	repeat: false,
	prompts: [] as string[],
	skillPrompts: [] as string[],
	beforeSkillConfirmation: undefined as (() => Promise<void>) | undefined,
	beforeOperation: undefined as ((signal?: AbortSignal) => Promise<void>) | undefined,
	command: undefined as
		| { consent: boolean; events: string[]; helper?: string; background?: boolean; approve?: boolean }
		| undefined,
	pluginPaths: [] as string[],
	appName: "pi-square",
	teamChoice: undefined as boolean | undefined,
	changed: new Set<() => void>(),
	secrets: 0,
	missingPrimary: false,
}));
vi.mock("electron", () => ({
	app: {
		on(event: string, handler: (event: unknown, argv: string[]) => Promise<void>) {
			if (event === "second-instance") external.secondInstance.add(handler);
		},
		off(event: string, handler: (event: unknown, argv: string[]) => Promise<void>) {
			if (event === "second-instance") external.secondInstance.delete(handler);
		},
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
		showOpenDialog: async () => {
			if (external.interactivePrompts) throw new Error("Unexpected interactive project picker");
			return { filePaths: [external.cwd] };
		},
		showMessageBox: async (
			_window: unknown,
			options: {
				message: string;
				detail: string;
				signal?: AbortSignal;
				defaultId?: number;
				cancelId?: number;
				checkboxLabel?: string;
				checkboxChecked?: boolean;
			},
		) => {
			if (external.interactivePrompts) throw new Error(`Unexpected native prompt: ${options.message}`);
			if (options.message === "runtime.confirmManagedProject" && external.teamChoice !== undefined)
				return { response: 4 };
			if (options.message === "runtime.teamTextConfirm") {
				expect([options.defaultId, options.cancelId]).toEqual([0, 0]);
				return { response: external.teamChoice ? 1 : 0 };
			}
			if (options.message === "runtime.projectServiceConfirm") {
				expect(options.defaultId).toBe(0);
				expect(options.cancelId).toBe(0);
				external.service?.prompts.push(options.detail);
				return { response: external.service?.allow ? 1 : 0 };
			}
			if (options.message === "runtime.pauseCreationConfirm") {
				external.pauseRequests.push(options);
				return { response: external.pauseChoice };
			}
			if (options.message === "runtime.managedPendingOperations") {
				external.pendingOperations.push(options.detail);
				return { response: 0 };
			}
			if (options.checkboxLabel === "runtime.projectCompression") {
				expect(options.checkboxChecked).toBe(true);
				expect(options.detail).toContain("runtime.projectCompressionScope");
				if (external.plainAlternates) {
					expect(options.detail).toContain("runtime.projectReasoningOptions");
					return { response: 1, checkboxChecked: true };
				}
				return { response: external.confirm, checkboxChecked: external.compaction ?? options.checkboxChecked };
			}
			if (options.message === "runtime.projectEffectsConfirm") {
				expect(options.checkboxChecked).toBe(false);
				return { response: 0, checkboxChecked: external.pluginEffects };
			}
			if (options.message === "runtime.projectContextConfirm")
				return { response: external.productContext, checkboxChecked: !!external.children };
			if (external.children && options.message === "runtime.projectOperation") {
				external.children.prompts.push(options.detail);
				await external.beforeOperation?.(options.signal);
				return { response: external.children.approve ? 0 : 1 };
			}
			if (external.connected) {
				if (options.message === "runtime.confirmManagedProject") return { response: 3 };
				if (options.message === "runtime.connectedProjectTools")
					return {
						response: external.connected.source === "plugin" ? 0 : 2,
						checkboxChecked: external.connected.provision,
					};
				if (options.message === "runtime.projectOperation") {
					external.connected.approvals.push(options.detail);
					await external.beforeOperation?.(options.signal);
					return { response: external.connected.approve || external.connected.approvals.length === 1 ? 0 : 1 };
				}
			}
			if (external.command && options.message === "runtime.workspaceCommands") {
				expect(options.checkboxLabel).toBe("runtime.workspaceBackgroundOptIn");
				expect(options.checkboxChecked).toBe(false);
				external.command.events.push("confirm");
				return { response: external.command.consent ? 0 : 1, checkboxChecked: external.command.background };
			}
			if (
				external.command &&
				["runtime.workspaceInterruptedSuccess", "runtime.workspaceInterruptedFailure"].includes(options.message)
			) {
				external.command.events.push(
					JSON.stringify({
						message: options.message,
						detail: options.detail,
						defaultId: options.defaultId,
						cancelId: options.cancelId,
					}),
				);
				return { response: external.confirm };
			}
			if (external.command && options.message === "runtime.workspaceBackgroundCompleted") {
				external.command.events.push(options.detail);
				return { response: external.confirm };
			}
			if (external.command && options.message === "runtime.projectOperation") {
				external.command.events.push(options.detail);
				return { response: external.command.approve ? 0 : 1 };
			}
			if (external.workspace !== undefined) {
				if (external.command && options.message === "runtime.workspaceTools")
					return { response: 3, checkboxChecked: external.workspace.provision };
				if (options.message === "runtime.confirmManagedProject") return { response: 2, checkboxChecked: false };
				if (options.message === "runtime.workspaceTools")
					return { response: external.workspace.edit ? 2 : 0, checkboxChecked: external.workspace.provision };
			}
			const automation = options.message === "runtime.automationConfirm";
			if (automation) external.prompts.push(options.detail);
			if (options.message === "runtime.managedSkillConfirm") {
				external.skillPrompts.push(options.detail);
				await external.beforeSkillConfirmation?.();
			}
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
		has: (ref: string) => ref !== "fixture" || !external.missingPrimary,
		get: (ref: string) => {
			if (ref === "other-fixture" && external.service) {
				external.service.reads++;
				return "second-isolated";
			}
			external.secrets++;
			return external.missingPrimary ? undefined : "isolated";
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
	createBuiltinBrowserAgentToolSource: () => ({ tools: new Map() }),
}));
vi.mock("@pi-square/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession() {},
	stopMonitoringRuntimeSession() {},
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
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({
		debug() {},
		info(message: string, fields: unknown) {
			if (message === "Durable control summary") external.durableSummaries.push(fields);
		},
		warn() {},
		error() {},
	}),
}));
vi.mock("../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: async () => {
		if (external.interactivePrompts) throw new Error("Native command sandbox unavailable");
		external.command?.events.push("probe");
	},
	getSandboxCapability: () =>
		external.command?.helper
			? {
					status: "available",
					backend: "windows-host",
					binaryPath: external.command.helper,
					features: { processTreeKill: true },
				}
			: { status: external.command?.events.includes("probe") ? "unavailable" : "unknown" },
	getAvailableMacosSandboxExecPath: () => undefined,
}));
vi.mock("../i18n/index.js", () => ({
	getAppLanguage: () => "zh",
	mainT: (key: string, fields?: object) => (fields ? `${key} ${JSON.stringify(fields)}` : key),
}));
vi.mock("../plugins/plugin-catalog.js", () => ({
	pluginSystemCatalog: {
		has: (id: string) => id === "fixture",
		rootPath: (id: string) => join(state.home, "system-plugins", id),
	},
	capturePluginEffectPermissions: (id: string) => {
		const permissions = ["agent.systemPrompt.write", "agent.tools.control"];
		return { plugin: { id, permissions, grantedPermissions: permissions }, release() {} };
	},
	pluginAgentContributionService: {
		readAvailablePluginIds: () => (external.connected?.source === "plugin" ? ["sample"] : []),
		bindAgentHandlersForTurn: () => ({ release() {} }),
		readHandlerInvocationRejection: () => undefined,
		buildRuntimeConfig: () => ({ skillPathContributions: [{ pluginId: "fixture", paths: external.pluginPaths }] }),
	},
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

type CompletionsApi = Parameters<typeof completionsProvider>[2];
// 仅布置旧产品的合成拒绝样本，不装配读写该格式的仓储。
async function foreignSession(directory: string, cwd: string, sessionId: string) {
	const path = join(directory, `${Buffer.from(sessionId).toString("base64url")}.conversation.jsonl`);
	await mkdir(directory, { recursive: true });
	await writeFile(
		path,
		`${JSON.stringify({ recordType: "conversation.header", schemaVersion: 2, sessionId, createdAt: 1, cwd })}
`,
		{ flag: "wx" },
	);
	return path;
}

async function fixture(name: string, replies = new Map<number, string>(), api?: CompletionsApi) {
	const cwd = join(state.home, name),
		directory = codingAgentSessionShardPath(cwd);
	await mkdir(cwd);
	await mkdir(directory, { recursive: true });
	state.settings.projects.push({ path: cwd });
	const tools = new Map<number, ToolCall>();
	const server = api ? await completionsProvider(tools, replies, api) : await provider(tools, replies);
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
		return { runtime, service: new DesktopConversationService(runtime), scheduler, durable };
	}
	const config = { cwd, scenario: "project" as const, executionMode: "sandbox" as const };
	return { ...server, config, kernel, directory, open, lease, tools, replies, receipts, recovery };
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

it("普通项目的历史不占用活动名额，冷重开原固定族和第 33 次新建的会话仍受原授权约束", async () => {
	const { config, model, calls } = await fixture("capacity");
	const { cwd } = config;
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
	const resourcesPath = join(state.home, "resources-capacity");
	await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
	external.cwd = cwd;
	external.confirm = 0;
	external.mcp = false;
	onTestFinished(() => {
		external.confirm = 1;
	});
	async function start(fixed = false) {
		const isolated = Object.create(process);
		Object.defineProperties(isolated, {
			platform: { value: "win32" },
			argv: { value: [fixed ? "--pi-square-managed-automation" : "--pi-square-managed-project"] },
			execPath: { value: "C:\\test\\pi-square.exe" },
			resourcesPath: { value: resourcesPath },
		});
		vi.stubGlobal("process", isolated);
		const project = await chooseCoexistProject({ isDestroyed: () => false } as BrowserWindow).finally(() =>
			vi.unstubAllGlobals(),
		);
		if (!project) throw new Error("Missing test project");
		const runtime = new DesktopRuntimeHost({
			durable: project,
			decoratePromptRequest: async (_, request) => request,
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel route");
				},
			},
		});
		onTestFinished(() => runtime.close());
		const service = new DesktopConversationService(runtime);
		const open = (sessionPath?: string) =>
			service.createSession({ ...config, sessionPath }, "conversation", "interactive");
		const send = (id: string, text: string) => service.promptInteractiveSession(id, input(text), cwd);
		return { runtime, project, open, send };
	}
	// 自动化沿用旧的固定清单。已有窗口会话必须能由新分配器按原 ID 继续。
	const old = await start(true);
	const first = await old.open();
	await old.send(first.sessionId, "original");
	await old.runtime.close();
	const current = await start();
	const sessions = [first];
	for (let index = 1; index < 33; index++) {
		const created = await current.open();
		sessions.push(created);
		if (index === 32) await current.send(created.sessionId, "latest");
	}
	expect(new Set(sessions.map((s) => s.sessionId)).size).toBe(33);
	const last = sessions[32];
	// 历史条数已经超过旧名额，但活动槽仍受原上限约束。退出一个后可再次新建。
	await expect(current.open()).rejects.toThrow("Session slot unavailable");
	await current.runtime.disposeSession(sessions[1].sessionId);
	const resumed = await current.open();
	expect(sessions.some((s) => s.sessionId === resumed.sessionId)).toBe(false);
	await current.runtime.close();
	const fixed = await start(true);
	expect(fixed.project.resolveScope(last.sessionId)).toBeUndefined();
	await expect(fixed.runtime.readManagedPreview(last.sessionPath)).rejects.toThrow();
	await expect(fixed.open(last.sessionPath)).rejects.toThrow();
	await fixed.runtime.close();
	const next = await start();
	const forged = `${last.sessionId.slice(0, -1)}${last.sessionId.endsWith("0") ? "1" : "0"}`;
	expect(next.project.resolveScope(forged)).toBeUndefined();
	expect(next.project.canAccessDurable?.(forged)).toBe(false);
	const previews = await next.runtime.listManagedSearchSessions(cwd);
	expect(previews.find((row) => row.id === last.sessionId)?.firstMessage).toContain("latest");
	for (const [entry, text] of [
		[first, "original"],
		[last, "latest"],
	] as const) {
		expect(JSON.stringify(await next.runtime.readManagedPreview(entry.sessionPath))).toContain(text);
		const restored = await next.open(entry.sessionPath);
		expect(restored.sessionId).toBe(entry.sessionId);
		expect(restored.forkDisabled).toBe(entry === first ? true : undefined);
		expect((await next.send(entry.sessionId, `continue-${text}`)).status).toBe("completed");
	}
	expect(calls).toHaveLength(4);
	const grant = next.runtime.managedHistorySignal(last.sessionId);
	for (const changed of external.changed) changed();
	expect(grant?.aborted).toBe(true);
	expect(next.runtime.allowsManagedTextInteraction(last.sessionId)).toBe(false);
	await expect(next.open()).rejects.toThrow();
	await expect(next.send(last.sessionId, "retired")).rejects.toThrow();
	expect(calls).toHaveLength(4);
}, 120000);

it("普通受管项目窗口仅持久化手动压缩结果，按路径冷重开后续问不携带临时摘要", async () => {
	const note = "transient-window-material";
	const transient = "Transient notes cover the isolated review only and are not part of the project conversation.";
	const summary =
		"The project uses a local service. Continue from the approved design and retain the deployment constraints.";
	const { config, open, calls, kernel } = await fixture(
		"项目压缩",
		new Map([
			[3, transient],
			[4, summary],
		]),
	);
	const first = open();
	const { sessionId, sessionPath } = await first.service.createSession(config, "conversation", "interactive");
	for (const text of ["project-design", "deployment-constraints"]) {
		await expect(first.service.promptInteractiveSession(sessionId, input(text), config.cwd)).resolves.toMatchObject({
			status: "completed",
		});
	}
	const preview = await first.runtime.summarizeSessionContext(sessionId, {
		records: [{ type: "note", content: note, modelVisible: true }],
	});
	expect(preview.summary).toBe(transient);
	expect(calls[2]).toContain(note);
	expect(calls[2]).not.toContain("project-design");
	const afterPreview = first.runtime.getFullHistory(sessionId);
	expect(afterPreview.some((entry) => entry.type === "compaction")).toBe(false);
	const compacted = await first.runtime.compactSessionContext(sessionId, { customInstructions: "retain deadlines" });
	expect(compacted.summary).toContain(summary);
	expect(calls[3]).toContain("project-design");
	expect(calls[3]).toContain("retain deadlines");
	await first.runtime.close();

	const second = open();
	const restored = await second.service.createSession({ ...config, sessionPath }, "conversation", "interactive");
	expect(restored.sessionId).toBe(sessionId);
	const history = second.runtime.getFullHistory(restored.sessionId);
	expect(history).toContainEqual(expect.objectContaining({ type: "compaction", summary: compacted.summary }));
	await expect(
		second.service.promptInteractiveSession(restored.sessionId, input("next-step"), config.cwd),
	).resolves.toMatchObject({ status: "completed" });
	expect(calls[4]).toContain("next-step");
	expect(calls[4]).toContain(summary);
	for (const content of [JSON.stringify(afterPreview), JSON.stringify(history), calls[3], calls[4]]) {
		expect(content).not.toContain(note);
		expect(content).not.toContain(transient);
	}
	expect(kernel).toEqual([]);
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

it("同项目并发新建分配独立身份，旧记录和其他项目不进入任何执行器", async () => {
	const { config, open, kernel, directory } = await fixture("并发新建");
	const { service } = open();
	const create = () => service.createSession(config, "conversation", "interactive");
	const sessions = await Promise.all([create(), create()]);
	expect(new Set(sessions.map((s) => s.sessionId)).size).toBe(2);
	expect(new Set(sessions.map((s) => s.sessionPath)).size).toBe(2);
	const sessionPath = await foreignSession(directory, config.cwd, "native");
	await expect(service.createSession({ ...config, sessionPath }, "conversation", "interactive")).rejects.toThrow();
	const other = join(state.home, "未选择");
	await expect(service.createSession({ ...config, cwd: other }, "conversation", "interactive")).rejects.toThrow();
	expect(kernel).toEqual([]);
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
	const { runtime, service, scheduler: policy, durable } = f.open(undefined, true);
	await durable.prepareDirectory(true);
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
		const records = recoveryDiagnostics();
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
		const cancelled = { version: 1, index: 0, epoch: 1, status: "cancelled" };
		expect(records.slice(-3)).toEqual([
			{ ...cancelled, event: "receipt_pending" },
			{ ...cancelled, event: "receipt_pending" },
			{ ...cancelled, event: "receipt_confirmed" },
		]);
		expect(JSON.stringify(records)).not.toContain(receipts[0]);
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

async function searchRecords(
	runtime: DesktopRuntimeHost,
	service: DesktopConversationService,
	projectCwd: string,
	query: string,
) {
	const results: DesktopSessionSearchResult[] = [];
	const sources = await listDesktopSessionSearchSources(runtime);
	const skipped = await searchManagedSessions(
		runtime,
		service,
		{ projectCwd, query },
		sources,
		new AbortController().signal,
		(result) => results.push(result),
	);
	expect(skipped).toBe(0);
	return results;
}

it("已登记的旧项目和被换成旧目录的批次来源均不得进入授权", async () => {
	const { model, config, calls } = await fixture("旧项目隔离");
	const legacy = join(state.home, "TengenData", "nested");
	await mkdir(legacy, { recursive: true });
	await writeFile(join(legacy, "ref.txt"), "not a project source");
	const service = new BatchTaskService(() => {
		throw new Error("Unexpected execution");
	});
	const project = await service.createProject({
		name: "来源替换",
		folders: [config.cwd],
		prompt: "read",
		concurrency: 1,
		executionMode: "sandbox",
	});
	const path = join(project.id, ".pi-square", "meta.json");
	const meta = JSON.parse(await readFile(path, "utf8"));
	meta.items[0].sourcePath = legacy;
	await writeFile(path, JSON.stringify(meta));
	const window = { isDestroyed: () => false } as BrowserWindow;
	const { chooseCoexistBatch } = await import("./coexist-batch.js");
	const prior = external.cwd;
	const priorConfirmation = external.confirm;
	external.confirm = 1;
	external.cwd = legacy;
	state.settings.projects.push({ path: legacy });
	onTestFinished(() => {
		state.settings.projects = state.settings.projects.filter((entry) => entry.path !== legacy);
		external.cwd = prior;
		external.confirm = priorConfirmation;
	});
	await expect
		.soft(
			chooseCoexistBatch(window, project.id, {
				model,
				entries,
				resolveCredential: async () => "isolated",
				subject: "test",
				signal: new AbortController().signal,
				verify() {},
			}),
		)
		.rejects.toThrow("runtime.batchUnavailable");
	vi.stubGlobal("process", Object.create(process, { argv: { value: ["--pi-square-managed-project"] } }));
	try {
		await expect(chooseCoexistProject(window)).rejects.toThrow("Invalid local project");
	} finally {
		vi.unstubAllGlobals();
	}
	expect(calls).toHaveLength(0);
});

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
		const tail = await binding.readPage(t.sessionPath!, t.id, { limit: 2 });
		expect(tail.entries).toHaveLength(2);
		expect(JSON.stringify(tail.entries)).toContain(`result-${3 + i * 3}`);
		expect(tail.before).toBeTruthy();
		const head = await binding.readPage(t.sessionPath!, t.id, { limit: 40, before: tail.before });
		expect(head.before).toBeUndefined();
		expect(head.entries.length + tail.entries.length).toBe(tail.total);
		expect(head.revision).toBe(tail.revision);
		expect(head.entries[0]).toMatchObject({ message: { role: "user" } });
	}
	const cold = (await choose())!;
	expect(cold.root).toBe(project.id);
	expect((await cold.list()).map(({ id, cwd }) => ({ id, cwd }))).toEqual(tasks.map(({ id, cwd }) => ({ id, cwd })));
	const shared = open(undefined, false, cold);
	const updates: unknown[] = [];
	const fail = (error: unknown) => {
		throw error;
	};
	const viewer = new DesktopSessionViewer(shared.runtime, shared.service, fail);
	onTestFinished(() => viewer.reset());
	const path = tasks[0].sessionPath!;
	const { before } = await cold.readPage(path, tasks[0].id, { limit: 1 });
	expect(before).toBeTruthy();
	const earlier = { limit: 128, before };
	await expect(cold.readPage(path, tasks[1].id, { limit: 1 })).rejects.toThrow();
	await expect(cold.readPage(tasks[1].sessionPath!, tasks[1].id, earlier)).rejects.toThrow(/cursor/);
	await expect(binding.readPage(path, tasks[0].id, earlier)).rejects.toThrow(/cursor/);
	await expect(cold.readPage(path, tasks[0].id, { limit: 0 })).rejects.toThrow(/limit/);
	expect(await shared.service.resolveSessionAccess(tasks[1].cwd, path)).toBeUndefined();
	expect(await shared.service.resolveSessionAccess(tasks[0].cwd, path, tasks[1].id)).toBeUndefined();
	await expect(shared.service.openSession(path, undefined, "interactive")).rejects.toMatchObject({
		code: "SESSION_READ_ONLY",
	});
	await viewer.subscribe(path, (_, snapshot) => updates.push(snapshot));
	expect(JSON.stringify((await viewer.open(path)).history)).toContain("report-0");
	expect(await searchRecords(shared.runtime, shared.service, project.id, "result-3")).toMatchObject([
		{
			sourceKind: "batch",
			sourceCwd: project.id,
			match: { field: "assistantMessage" },
			session: {
				path,
				cwd: tasks[0].cwd,
				access: { readHistory: true, resume: false, rename: false, delete: false },
			},
		},
	]);
	expect(shared.runtime.getRunningSessionPaths()).toEqual([]);
	const changed = await service.updateProject(project.id, { prompt: "changed" });
	expect(() => cold.route(changed.tasks[0], changed)).toThrow("batchUnavailable");
	await expect(cold.list()).rejects.toThrow("batchUnavailable");
	await expect(cold.lookup(path)).rejects.toThrow("batchUnavailable");
	await expect(cold.readPage(path, tasks[0].id, earlier)).rejects.toThrow("batchUnavailable");
	expect(calls).toHaveLength(6);
	lease.abort();
	expect(updates).toContainEqual({ history: [], unavailable: true });
	await expect(binding.lookup(tasks[0].sessionPath!)).rejects.toThrow();
	await expect(cold.readPage(path, tasks[0].id, earlier)).rejects.toThrow();
	await expect(binding.list()).rejects.toThrow();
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
		argv: { value: [...process.argv, "--pi-square-managed-knowledge"], configurable: true },
		execPath: { value: "C:\\test\\pi-square.exe" },
		resourcesPath: { value: resourcesPath },
	});
	vi.stubGlobal("process", host);
	const project = await (async () => {
		try {
			const credentialReads = external.secrets;
			external.appName = "Tengen";
			await expect(chooseCoexistProject(window)).rejects.toThrow(/identity/);
			external.appName = "pi-square";
			expect(await chooseCoexistProject(window)).toBeUndefined();
			expect(external.secrets).toBe(credentialReads);
			external.confirm = 0;
			const saved = host.argv;
			Object.defineProperty(host, "argv", {
				value: ["--pi-square-managed-resume", "--pi-square-managed-project"],
				configurable: true,
			});
			await expect(chooseCoexistProject(window)).rejects.toThrow(/Separate recovery/);
			Object.defineProperty(host, "argv", { value: ["--pi-square-managed-automation"], configurable: true });
			const scheduled = await chooseCoexistProject(window);
			expect(scheduled?.scheduler).toBeDefined();
			expect(scheduled?.automation).toBeDefined();
			await scheduled!.connect({}).close();
			external.cwd = batch.id;
			Object.defineProperty(host, "argv", { value: ["--pi-square-managed-batch"], configurable: true });
			const selectedBatch = await chooseCoexistProject(window);
			expect(selectedBatch!.batchRecords!.route(batch.tasks[0], batch)).toMatchObject({ preserveOnStop: true });
			await selectedBatch!.connect({}).close();
			external.cwd = config.cwd;
			Object.defineProperty(host, "argv", { value: ["--pi-square-managed-content"], configurable: true });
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
	const audit = channel("pi-square.runtime-node.durable");
	expect(audit.hasSubscribers).toBe(false);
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
		const nativePath = await foreignSession(directory, config.cwd, "native");
		const rows = await service.listSessions(config.cwd);
		expect(rows.map((row) => row.path)).toEqual([session.sessionPath]);
		expect(await service.resolveSessionAccess(config.cwd, nativePath)).toBeUndefined();
		const { getKnowledgeService } = await import("../knowledge/knowledge-service.js");
		const root = join(state.home, "knowledges");
		const raw = join(knowledge.rawsDir(root), "manual", "intro.md");
		await mkdir(join(knowledge.rawsDir(root), "manual"), { recursive: true });
		await writeFile(raw, "knowledge sample");
		tools.set(3, { name: "kb_read_source", input: { path: raw } });
		await getKnowledgeService().scanNow();
		await foreignSession(KB_PROCESSING_SESSION_DIR, KB_PROCESSING_CWD, "previous");
		const historyRows = await service.listSessions(KB_PROCESSING_CWD);
		expect(historyRows.some((item) => item.id === "previous")).toBe(false);
		const record = historyRows.find((item) => item.path.endsWith("session.sqlite"))!;
		expect(record).toMatchObject({
			cwd: KB_PROCESSING_CWD,
			access: { readHistory: true, resume: false, rename: false, delete: false },
		});
		expect(record.path.startsWith(KB_PROCESSING_SESSION_DIR)).toBe(true);
		const updates: unknown[] = [];
		const viewer = new DesktopSessionViewer(runtime, service, (error) => {
			throw error;
		});
		onTestFinished(() => viewer.reset());
		await viewer.subscribe(record.path, (_, item) => updates.push(item));
		const snapshot = await viewer.open(record.path);
		expect(JSON.stringify(snapshot.history)).toContain("knowledge sample");
		if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing Desktop host");
		expect(await searchRecords(runtime, service, KB_PROCESSING_CWD, "result-4")).toMatchObject([
			{
				sourceKind: "project",
				sourceCwd: KB_PROCESSING_CWD,
				match: { field: "assistantMessage" },
				session: { path: record.path, access: { readHistory: true, resume: false, rename: false, delete: false } },
			},
		]);
		expect(await searchRecords(runtime, service, KB_PROCESSING_CWD, "knowledge sample")).toEqual([]);
		await expect(service.openSession(record.path, undefined, "interactive")).rejects.toMatchObject({
			code: "SESSION_READ_ONLY",
		});
		expect(await service.resolveSessionAccess(config.cwd, record.path)).toBeUndefined();
		expect(await service.resolveSessionAccess(KB_PROCESSING_CWD, record.path, "other")).toBeUndefined();
		const claimed = new DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => rows.filter((row) => row.path !== record.path),
		});
		expect(await claimed.resolveSessionAccess(KB_PROCESSING_CWD, record.path)).toBeUndefined();
		expect(await claimed.listSessions(KB_PROCESSING_CWD)).toEqual([]);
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
		await Promise.all([shared.disposeSharedRuntime(), shared.disposeSharedRuntime()]);
	}
	expect(audit.hasSubscribers).toBe(false);
	expect(external.durableSummaries).toEqual([
		expect.objectContaining({
			backend: "durable",
			appVersion: "1.0.0",
			version: 1,
			created: expect.toSatisfy((n: number) => n >= 1),
			inventory: expect.objectContaining({ durableRoots: 1, durableBranches: 0 }),
			lost: 0,
		}),
	]);
	expect(JSON.stringify(external.durableSummaries)).not.toMatch(/共享|knowledge sample|lookup|session.sqlite|hello/);
	expect(external.changed.size).toBe(0);
}, 30000);

async function projectWindow(
	mode: "files" | "edit" | "text" | "plugin" | "mcp",
	label: string = mode,
	api?: CompletionsApi,
	reasoning: boolean | "alternate" = false,
) {
	const connected = mode === "plugin" || mode === "mcp";
	const edit = mode === "edit";
	const { config, model, calls, clients, tools, held, partial, reviews, replies, disconnected } = await fixture(
		`project-${label}`,
		reasoning
			? new Map([
					[2, "reasoning-tool"],
					[
						6,
						"Keep the project scope. The input has been verified. Continue using the approved project notes and the original API.",
					],
				])
			: connected
				? new Map([
						[
							6,
							"The user selected a verified lookup. Retain the confirmed result and ask for approval before any further operation.",
						],
					])
				: undefined,
		api,
	);
	const { cwd } = config;
	await mkdir(join(cwd, "notes"));
	const source = join(cwd, "notes", "input.txt");
	const output = join(cwd, "notes", "result.txt");
	await writeFile(source, "source-material");
	await writeModelsConfig({
		defaultModel: "local/offline",
		providers: {
			local: {
				api: model.api,
				baseUrl: model.baseUrl,
				credentialRef: "fixture",
				useProxy: false,
				models: [
					{
						id: model.id,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						...(reasoning === true && {
							reasoning: true,
							reasoningLevels: api === "openai-completions-deepseek" ? ["high", "max"] : ["low", "high"],
							defaultReasoningLevel: "high",
						}),
					},
					...(reasoning === "alternate"
						? [
								{
									id: "think",
									reasoning: true,
									reasoningLevels: api === "openai-completions-deepseek" ? ["high", "max"] : ["low", "medium"],
									defaultReasoningLevel: api === "openai-completions-deepseek" ? "high" : "medium",
									contextWindow: 16000,
									maxTokens: 512,
								},
							]
						: []),
					...(edit || connected
						? [
								{
									id: "alternate",
									contextWindow: 16000,
									maxTokens: 128,
									...(api
										? { compat: { maxTokensField: "max_tokens" as const, requiresToolResultName: true } }
										: {}),
								},
							]
						: []),
				],
			},
		},
	});
	refreshSharedModelRuntime();
	const resourcesPath = join(state.home, `resources-${mode}`);
	await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
	const isolated: NodeJS.Process = Object.create(process);
	Object.defineProperties(isolated, {
		platform: { value: "win32" },
		argv: { value: ["--pi-square-managed-project"] },
		execPath: { value: "C:\\test\\pi-square.exe" },
		resourcesPath: { value: resourcesPath },
	});
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
			approvals.push(req.message);
			if (edit && approvals.length === 4) await writeFile(source, "outside-change");
			return edit || approvals.length <= 2 ? "allow_once" : "deny";
		}),
	);
	onTestFinished(() => {
		external.workspace = undefined;
		external.connected = undefined;
		external.beforeOperation = undefined;
		external.command = undefined;
		external.pendingOperations.length = 0;
		external.pauseRequests.length = 0;
		external.pauseChoice = 1;
		external.plainAlternates = false;
		external.confirm = 1;
	});
	let connectedProvision = true;
	async function choose(sessionPath?: string, resumeOnly = false) {
		isolated.argv.splice(
			0,
			isolated.argv.length,
			...(label === "team-consent" && !resumeOnly
				? []
				: [resumeOnly ? "--pi-square-managed-resume" : "--pi-square-managed-project"]),
		);
		external.cwd = cwd;
		external.confirm = 0;
		external.mcp = false;
		external.connected = connected
			? { source: mode, provision: !sessionPath && connectedProvision, approvals }
			: undefined;
		external.workspace =
			mode === "text" || connected ? undefined : { provision: !sessionPath && !external.plainAlternates, edit };
		vi.stubGlobal("process", isolated);
		return chooseCoexistProject({ isDestroyed: () => false } as BrowserWindow).finally(() => vi.unstubAllGlobals());
	}
	async function open(sessionPath?: string, agentMode?: string) {
		const project = await choose(sessionPath);
		const { createDesktopRuntimeComposition } = await import("./composition.js");
		const { runtime } = createDesktopRuntimeComposition(project);
		onTestFinished(() => runtime.close());
		const service = new DesktopConversationService(runtime);
		const session = await service.createSession({ ...config, sessionPath, agentMode }, "conversation", "interactive");
		connectedProvision = false;
		return {
			...session,
			runtime,
			service,
			config,
			send: (request: ReturnType<typeof input>) => service.promptInteractiveSession(session.sessionId, request, cwd),
		};
	}
	return {
		open,
		choose,
		source,
		output,
		tools,
		calls,
		clients,
		approvals,
		held,
		partial,
		cwd,
		reviews,
		replies,
		disconnected,
		resourcesPath,
	};
}

async function interactiveWindow(label: string, reasoning = true) {
	const { resourcesPath, cwd, calls, clients } = await projectWindow("text", label, undefined, reasoning);
	const isolated: NodeJS.Process = Object.create(process);
	Object.defineProperties(isolated, {
		argv: { value: [] },
		execPath: { value: "C:\\test\\pi-square.exe" },
		resourcesPath: { value: resourcesPath },
	});
	const prompts: AdmissionStep[] = [];
	external.interactivePrompts = prompts;
	external.mcp = false;
	const projects = state.settings.projects;
	external.confirm = 0;
	onTestFinished(() => {
		state.settings.projects = projects;
		external.missingPrimary = false;
		external.interactivePrompts = undefined;
	});
	async function choose(path: string, modelKey?: string) {
		vi.stubGlobal("process", isolated);
		try {
			let closed = false;
			const ask = Object.assign(
				async (step: AdmissionStep) => {
					prompts.push(step);
					closed = external.confirm === 1;
					const choice = external.workspace
						? step.kind === "project"
							? "files"
							: "create"
						: step.title === "runtime.projectServiceConfirm" && external.service?.allow
							? "allow"
							: step.initial;
					expect(step.options.map((item) => item.id)).toContain(choice);
					return {
						requestId: label,
						stepId: String(prompts.length),
						choice,
						checked: choice === "create" || !!step.checkbox?.checked,
						advanced: !!external.service && !!step.advanced,
					};
				},
				{
					finish: () => {
						if (closed) throw new Error("Authorization closed");
					},
				},
			);
			return await chooseInteractiveProject({ isDestroyed: () => closed } as BrowserWindow, path, ask, modelKey);
		} finally {
			vi.unstubAllGlobals();
		}
	}
	return { choose, prompts, cwd, calls, clients, isolated };
}

it("输入框模型在无默认值时携带客户端请求头新建推理会话、续问和冷重开，修改头后旧授权失效", async () => {
	const { choose, calls, clients, prompts } = await interactiveWindow("interactive-headers");
	const cwd = DEFAULT_CONVERSATION_CWD;
	await mkdir(DEFAULT_CONVERSATION_SESSION_DIR, { recursive: true });
	const { providers } = readModelsConfigSync();
	const local = providers.local;
	const models = [...local.models!, { ...local.models![0], id: "other" }];
	async function configure(client: string) {
		await writeModelsConfig({ providers: { local: { ...local, models, headers: { "User-Agent": client } } } });
		refreshSharedModelRuntime();
	}
	await configure("fixture-client-v1");
	await expect(choose(cwd)).rejects.toMatchObject({ reason: "missing-model" });
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	async function open() {
		const { runtime } = createDesktopRuntimeComposition(undefined, true);
		onTestFinished(() => runtime.close());
		if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
		const key = "local/offline";
		const result = await runtime.prepareInteractiveProject(cwd, () => choose(cwd, key), undefined, key);
		expect(result).toEqual({ status: "ready", executionMode: "sandbox" });
		return { runtime, service: new DesktopConversationService(runtime) };
	}
	const first = await open();
	expect(JSON.stringify(prompts)).not.toContain("fixture-client-v1");
	const session = await first.service.createSession(
		{ cwd, scenario: "conversation", executionMode: "sandbox" },
		"conversation",
		"interactive",
	);
	for (const text of ["hello", "continue"]) {
		const result = await first.service.promptInteractiveSession(
			session.sessionId,
			{ ...input(text), reasoning: "high" },
			cwd,
		);
		expect(result.status).toBe("completed");
	}
	await first.runtime.close();
	const second = await open();
	const restored = await second.service.openSession(session.sessionPath, undefined, "interactive");
	expect((await second.service.promptInteractiveSession(restored.sessionId, input("again"))).status).toBe("completed");
	expect(clients).toEqual(Array(3).fill("fixture-client-v1"));
	expect(calls[2]).toContain("result-1");
	expect(calls.join("")).not.toContain("fixture-client-v1");
	await configure("fixture-client-v2");
	await expect(second.service.promptInteractiveSession(restored.sessionId, input("revoked"))).rejects.toThrow();
	expect(calls).toHaveLength(3);
}, 60000);

it("普通对话选择覆盖默认值，换模型不合并授权，取消保留原会话，确认后按新模型派发", async () => {
	const { choose, calls, clients, prompts } = await interactiveWindow("interactive-model-switch");
	const cwd = DEFAULT_CONVERSATION_CWD;
	await mkdir(DEFAULT_CONVERSATION_SESSION_DIR, { recursive: true });
	const config = readModelsConfigSync();
	const local = config.providers.local;
	await writeModelsConfig({
		...config,
		providers: {
			local: {
				...local,
				headers: { "User-Agent": "fixture-selected" },
				models: [...local.models!, { ...local.models![0], id: "alternate" }],
			},
		},
	});
	refreshSharedModelRuntime();
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(undefined, true);
	onTestFinished(() => runtime.close());
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
	const prepare = (key?: string) => runtime.prepareInteractiveProject(cwd, () => choose(cwd, key), undefined, key);
	const service = new DesktopConversationService(runtime);
	const create = () =>
		service.createSession({ cwd, scenario: "conversation", executionMode: "sandbox" }, "conversation", "interactive");
	const initial = prepare();
	await expect(prepare("local/alternate")).resolves.toEqual({ status: "blocked", reason: "busy" });
	await expect(initial).resolves.toMatchObject({ status: "ready" });
	const first = await create();
	external.confirm = 1;
	await expect(prepare("local/alternate")).resolves.toEqual({ status: "cancelled" });
	expect((await service.promptInteractiveSession(first.sessionId, input("kept"))).status).toBe("completed");
	external.confirm = 0;
	await expect(prepare("local/alternate")).resolves.toMatchObject({ status: "ready" });
	const second = await create();
	expect(
		(await service.promptInteractiveSession(second.sessionId, { ...input("switched"), modelKey: "local/alternate" }))
			.status,
	).toBe("completed");
	expect(calls.map((call) => JSON.parse(call).model)).toEqual(["offline", "alternate"]);
	expect(calls[1]).not.toContain("kept");
	expect(clients).toEqual(["fixture-selected", "fixture-selected"]);
	expect(prompts.at(-1)?.target?.model).toBe("local/alternate");
	expect(readModelsConfigSync().defaultModel).toBe("local/offline");
}, 60000);

it("按需授权普通对话：无项目时只确认默认模型，纯文本推理、撤权、重新授权后重开续问", async () => {
	const { choose, calls, prompts } = await interactiveWindow("interactive-conversation");
	const cwd = DEFAULT_CONVERSATION_CWD;
	await mkdir(DEFAULT_CONVERSATION_SESSION_DIR, { recursive: true });
	await writeFile(join(cwd, "AGENTS.md"), "not-conversation-context");
	state.settings.projects = [];
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const config = { cwd, scenario: "conversation" as const, executionMode: "sandbox" as const };
	async function open() {
		const { runtime } = createDesktopRuntimeComposition(undefined, true);
		onTestFinished(() => runtime.close());
		if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
		let project: Awaited<ReturnType<typeof choose>>;
		const admission = await runtime.prepareInteractiveProject(cwd, async () => {
			project = await choose(cwd);
			return project;
		});
		expect(admission).toEqual({ status: "ready", executionMode: "sandbox" });
		if (!project?.desktopText) throw new Error("Missing conversation grant");
		expect(project.directory).toBe(DEFAULT_CONVERSATION_SESSION_DIR);
		expect(project.desktopText.skillReferences).toBe(false);
		expect(project.desktopText.annotation).toBeUndefined();
		return { runtime, service: new DesktopConversationService(runtime), text: project.desktopText, project };
	}
	const first = await open();
	expect(prompts).toMatchObject([
		{
			kind: "conversation",
			title: "runtime.conversationConfirm",
			target: { model: "local/offline" },
			options: [{ id: "text" }],
			initial: "text",
		},
	]);
	expect(prompts[0].target?.cwd).toBeUndefined();
	expect(prompts[0].advanced).toBeUndefined();
	expect(prompts[0].checkbox).toBeUndefined();
	await expect(
		first.service.createSession({ ...config, scenario: "project" }, "conversation", "interactive"),
	).rejects.toThrow("managedProjectRejected");
	await expect(
		first.service.createSession({ ...config, executionMode: "full-access" }, "conversation", "interactive"),
	).rejects.toThrow("managedProjectRejected");
	const session = await first.service.createSession(config, "conversation", "interactive");
	expect(session.cwd).toBe(cwd);
	expect(readDesktopSessionState(first.runtime, session.sessionId, session.profile)).toMatchObject({
		scenario: "conversation",
		executionMode: "sandbox",
	});
	const scope = first.project.resolveScope(session.sessionId);
	if (!scope || !session.profile) throw new Error("Missing conversation scope");
	const selection = {
		sessionId: session.sessionId,
		agentMode: session.profile.agentMode,
		enableBackgroundTasks: false,
		includeAgentSkills: false,
	};
	const accepts = (scenario: string) =>
		first.project.acceptsAgent?.({ id: scope.agentId, sessionConfiguration: { ...selection, scenario } }, scope);
	expect(accepts("conversation")).toBe(true);
	expect(accepts("project")).toBe(false);
	const prompt = { ...input("first-conversation"), reasoning: "high" };
	expect((await first.service.promptInteractiveSession(session.sessionId, prompt, cwd)).status).toBe("completed");
	expect(JSON.parse(calls[0])).toMatchObject({ reasoning: { effort: "high" } });
	expect(JSON.parse(calls[0]).tools ?? []).toEqual([]);
	expect(calls[0]).not.toContain("not-conversation-context");
	for (const changed of external.changed) changed();
	expect(first.text.verify).toThrow();
	await expect(first.service.promptInteractiveSession(session.sessionId, input("retired"))).rejects.toThrow();
	external.confirm = 1;
	expect(await first.runtime.prepareInteractiveProject(cwd, () => choose(cwd))).toEqual({ status: "cancelled" });
	external.confirm = 0;
	expect(await first.runtime.prepareInteractiveProject(cwd, () => choose(cwd))).toMatchObject({ status: "ready" });
	const reopened = await first.service.openSession(session.sessionPath, undefined, "interactive");
	expect(reopened.sessionId).toBe(session.sessionId);
	await first.runtime.close();
	const next = await open();
	expect(await next.service.listSessions(cwd)).toContainEqual(
		expect.objectContaining({ path: session.sessionPath, access: expect.objectContaining({ resume: true }) }),
	);
	expect(await searchRecords(next.runtime, next.service, cwd, "first-conversation")).toMatchObject([
		{ sourceKind: "conversation", session: { path: session.sessionPath } },
	]);
	const restored = await next.service.openSession(session.sessionPath, undefined, "interactive");
	expect(restored.sessionId).toBe(session.sessionId);
	expect((await next.service.promptInteractiveSession(restored.sessionId, input("follow-up"))).status).toBe(
		"completed",
	);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("result-1");
}, 30000);

it("按需授权仅接受普通启动的已登记本机项目，取消不读凭据，确认后不再选择目录", async () => {
	const { choose, cwd, calls, prompts, isolated } = await interactiveWindow("interactive-local");
	const reads = external.secrets;
	for (const path of ["", state.home, join(DEFAULT_CONVERSATION_CWD, "child"), "ssh://host/project"]) {
		await expect(choose(path)).rejects.toMatchObject({ reason: "invalid-project" });
	}
	isolated.argv.push("--pi-square-managed-resume");
	await expect(choose(cwd)).rejects.toMatchObject({ reason: "invalid-project" });
	isolated.argv.pop();
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(undefined, true);
	onTestFinished(() => runtime.close());
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
	external.confirm = 1;
	expect(await runtime.prepareInteractiveProject(cwd, () => choose(cwd))).toEqual({ status: "cancelled" });
	expect(external.secrets).toBe(reads);
	external.confirm = 0;
	expect(await runtime.prepareInteractiveProject(cwd, () => choose(cwd))).toMatchObject({ status: "ready" });
	expect(prompts).toHaveLength(2);
	expect(prompts[1]).toMatchObject({
		kind: "project",
		initial: "text",
		target: { cwd, model: "local/offline" },
		advanced: { detail: "admission.defaults" },
	});
	expect(calls).toEqual([]);
	const service = new DesktopConversationService(runtime);
	const session = await service.createSession(
		{ cwd, scenario: "project", executionMode: "sandbox" },
		"conversation",
		"interactive",
	);
	expect(session.cwd).toBe(cwd);
	expect((await service.promptInteractiveSession(session.sessionId, input("project-message"))).status).toBe(
		"completed",
	);
	expect(calls[0]).toContain("project-message");
}, 30000);

it("按需授权项目选择文件工具后仍要求原生命令沙盒，缺失时不创建会话或调用模型", async () => {
	const { choose, cwd, calls } = await interactiveWindow("interactive-files");
	external.workspace = { provision: true, edit: false };
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(undefined, true);
	onTestFinished(() => runtime.close());
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
	expect(await runtime.prepareInteractiveProject(cwd, () => choose(cwd))).toMatchObject({ status: "ready" });
	const service = new DesktopConversationService(runtime);
	await expect(
		service.createSession({ cwd, scenario: "project", executionMode: "sandbox" }, "conversation", "interactive"),
	).rejects.toThrow("Native command sandbox unavailable");
	expect(await service.listSessions(cwd)).toEqual([]);
	expect(calls).toEqual([]);
});

it("按需授权区分缺少凭据、协议不支持与未选默认模型，不派发请求", async () => {
	const { choose, cwd, calls, prompts } = await interactiveWindow("interactive-errors");
	const originalName = external.appName;
	external.appName = "unexpected";
	try {
		await expect(choose(cwd)).rejects.toMatchObject({ reason: "initialization-failed" });
	} finally {
		external.appName = originalName;
	}
	external.missingPrimary = true;
	await expect(choose(cwd)).rejects.toMatchObject({ reason: "missing-credential" });
	external.missingPrimary = false;
	const config = readModelsConfigSync();
	await writeModelsConfig({ ...config, providers: { local: { ...config.providers.local, api: "unsupported" } } });
	await expect(choose(cwd)).rejects.toMatchObject({ reason: "unsupported-model" });
	for (const [patch, reason] of [
		[{ headers: { Authorization: "unsafe" } }, "invalid-headers"],
		[{ transportPreference: "prefer-websocket" }, "unsupported-transport"],
		[{ baseUrl: "http://example.invalid" }, "invalid-endpoint"],
		[{ disabled: true }, "model-unavailable"],
	] as const) {
		await writeModelsConfig({ ...config, providers: { local: { ...config.providers.local, ...patch } } });
		await expect(choose(cwd)).rejects.toMatchObject({ reason });
	}
	await writeModelsConfig({ providers: config.providers });
	await expect(choose(cwd, "local/missing")).rejects.toMatchObject({ reason: "model-unavailable" });
	expect(prompts).toEqual([]);
	expect((await choose(cwd))?.desktopText?.modelKey).toBe("local/offline");
	expect(calls).toEqual([]);
});

it("主凭据删除后旧项目立即失权，恢复同名凭据不能复活原租约", async () => {
	const { open, calls } = await projectWindow("text", "credential-withdrawal");
	const session = await open();
	await session.send(input("authorized"));
	const reads = external.secrets;
	onTestFinished(() => {
		external.missingPrimary = false;
	});
	external.missingPrimary = true;
	await expect(session.send(input("withdrawn"))).rejects.toThrow();
	external.missingPrimary = false;
	await expect(session.send(input("restored"))).rejects.toThrow();
	expect(external.secrets).toBe(reads);
	expect(calls).toHaveLength(1);
}, 30000);

it.each(["text", "files", "plugin"] as const)(
	"本机 %s 项目沿用编程默认值，工作模式并存，冷重开按原模式执行",
	async (mode) => {
		const { open, calls } = await projectWindow(mode, `coding-${mode}`);
		const previous = state.settings.defaultAgentMode;
		onTestFinished(() => {
			state.settings.defaultAgentMode = previous;
		});
		state.settings.defaultAgentMode = "coding";
		const first = await open();
		expect(first.profile?.agentMode).toBe("coding");
		await first.send(input("coding-first"));
		if (mode !== "text") {
			const row = first.runtime.getFullHistory(first.sessionId)[0];
			if (row.type !== "message" || !row.entryId) throw new Error("Missing parent entry");
			expect((await first.runtime.forkSession(first.sessionId, row.entryId)).text).toBe("coding-first");
		}
		const work = await first.service.createSession(
			{ ...first.config, agentMode: "work" },
			"conversation",
			"interactive",
		);
		await first.service.promptInteractiveSession(work.sessionId, input("work-first"), first.config.cwd);
		const modePrompt = (frame: string) =>
			JSON.parse(frame)
				.input.filter((item: { role?: string }) => item.role === "system")
				.map((item: { content: string }) => item.content);
		expect(modePrompt(calls[0])).toEqual([getModePrompt("coding")]);
		expect(modePrompt(calls[1])).toEqual([getModePrompt("work")]);
		expect(calls[1]).not.toContain("coding-first");
		if (mode !== "files") expect(calls[0]).not.toContain("read_project_file");
		expect(calls[0]).not.toContain("run_project_command");
		await first.runtime.close();
		state.settings.defaultAgentMode = "work";
		const next = await open(first.sessionPath);
		expect(next.profile?.agentMode).toBe("coding");
		await next.send(input("again"));
		expect(modePrompt(calls[2])).toEqual([getModePrompt("coding")]);
		expect(calls[2]).toContain("coding-first");
		expect(calls[2]).not.toContain("work-first");
	},
	30000,
);

it("本机项目默认勾选自动压缩，按当轮模型和桌面设置触发，取消勾选重开仍可手动压缩", async () => {
	const { open, calls, replies } = await projectWindow("edit", "auto-summary");
	for (const n of [3, 7])
		replies.set(
			n,
			`Project summary ${n}: retain the approved requirements and use the current model for the next response.`,
		);
	const configure = (enabled: boolean) =>
		updateAgentSettingsDocument((settings) => {
			settings.compaction = { enabled, reserveTokens: 36000, minFreePercent: 99, keepRecentTokens: 0 };
		});
	onTestFinished(() => {
		external.compaction = undefined;
		updateAgentSettingsDocument((settings) => {
			delete settings.compaction;
		});
	});
	configure(false);
	const first = await open();
	await first.send(input("early-design"));
	const long = (key: string) => ({ ...input(key), modelKey: "local/alternate", text: `${key} ${"x".repeat(1800)}` });
	await first.send(long("disabled"));
	expect(calls).toHaveLength(2);
	configure(true);
	await first.send(long("current-question"));
	expect(calls).toHaveLength(4);
	expect(JSON.parse(calls[2]).model).toBe("alternate");
	expect(calls[2]).toContain("early-design");
	expect(calls[2]).not.toContain("current-question");
	expect(calls[3]).toContain("Project summary 3");
	expect(calls[3]).toContain("current-question");
	expect(calls[3]).not.toContain("early-design");
	configure(false);
	await first.send(long("disabled-again"));
	expect(calls).toHaveLength(5);
	configure(true);
	await first.runtime.close();
	external.compaction = false;
	const next = await open(first.sessionPath);
	await next.send(long("no-grant"));
	expect(calls).toHaveLength(6);
	expect(calls[5]).toContain("Project summary 3");
	expect(next.runtime.getFullHistory(next.sessionId).filter((row) => row.type === "compaction")).toHaveLength(1);
	const manual = await next.runtime.compactSessionContext(next.sessionId);
	expect(manual.summary).toContain("Project summary 7");
	expect(calls).toHaveLength(7);
}, 45000);

it("项目上下文须另行批准；目标从空会话启动、自动续跑、暂停、重开、恢复和完成", async () => {
	const { open, choose, cwd, calls, held, tools } = await projectWindow("text", "goal");
	onTestFinished(() => {
		external.productContext = 1;
	});
	await writeFile(join(cwd, "AGENTS.md"), "approved-project-instructions");
	external.productContext = 2;
	await expect(choose()).resolves.toBeUndefined();
	external.productContext = 1;
	const limited = await open();
	await expect(new DesktopGoalController(limited.runtime).start(limited.sessionId, "no")).rejects.toThrow();
	await limited.runtime.close();
	external.productContext = 0;
	await expect(open(limited.sessionPath)).rejects.toThrow();
	const first = await open(undefined, "coding");
	const id = first.sessionId;
	const goals = new DesktopGoalController(first.runtime);
	held.add(2);
	const created = await goals.start(id, "inspect synthetic project");
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(2);
	const system = JSON.parse(calls[0]).input[0];
	expect(system.role).toBe("system");
	const startupCount = (frame: string) =>
		JSON.parse(frame).input.filter((item: { role: string }) => item.role === "user").length;
	expect(startupCount(calls[0])).toBe(1);
	expect(startupCount(calls[1])).toBe(2);
	for (const expected of [cwd, "approved-project-instructions", getModePrompt("coding"), "inspect synthetic project"])
		expect(system.content).toContain(expected);
	expect(calls[0]).not.toContain("run_project_command");
	expect(calls[1]).toContain("[ephemeral:goal]");
	await goals.pause(id, created.goalId);
	await first.runtime.close();
	const second = await open(first.sessionPath);
	const restored = new DesktopGoalController(second.runtime);
	expect(await restored.read(id)).toMatchObject({ goalId: created.goalId, status: "paused", continuationCount: 1 });
	expect(calls).toHaveLength(2);
	tools.set(3, { name: "update_goal", input: { goal_id: created.goalId, status: "complete" } });
	await restored.resume(id, created.goalId);
	await expect.poll(async () => (await restored.read(id))?.status, { timeout: 10000 }).toBe("complete");
	await expect.poll(() => second.runtime.getState(id).isStreaming).toBe(false);
	expect(calls).toHaveLength(4);
	expect(second.runtime.getMessages(id).some((message) => message.role === "user")).toBe(false);
	await restored.clear(id, created.goalId);
	const fail = (error: unknown) => {
		throw error;
	};
	const viewer = new DesktopSessionViewer(second.runtime, second.service, fail);
	onTestFinished(() => viewer.reset());
	const preview = () => viewer.open(first.sessionPath, new HistoryPreview());
	const online = await preview();
	expect(JSON.stringify(online.history)).toContain("result-4");
	expect(online.history).toEqual(second.runtime.getFullHistory(id));
	expect(JSON.stringify(online.history)).not.toMatch(/ephemeral:goal|approved-project-instructions/);
	expect(online.history).toContainEqual(
		expect.objectContaining({
			message: expect.objectContaining({
				role: "toolResult",
				toolName: "update_goal",
				details: expect.objectContaining({ objective: "inspect synthetic project" }),
			}),
		}),
	);
	expect(online.history.some((row) => row.type === "message" && row.message.role === "user")).toBe(false);
	expect(await restored.read(id)).toBeNull();
	await second.runtime.disposeSession(id);
	expect(await preview()).toEqual(online);
	expect(second.runtime.getSessionPath(id)).toBeUndefined();
	expect(calls).toHaveLength(4);
	await second.runtime.close();
	external.productContext = 1;
	await expect(open(first.sessionPath)).rejects.toThrow();
}, 45000);

it("新目标按已确认的模型档位启动和续跑，临时消息不改写该选择", async () => {
	const { open, calls, held } = await projectWindow("edit", "goal-reasoning", undefined, true);
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	const { runtime, sessionId: id, send } = await open();
	await runtime.updateSettings(id, { modelKey: "local/offline", thinkingLevel: "low" });
	await expect(runtime.updateSettings(id, { modelKey: "local/alternate", thinkingLevel: "high" })).rejects.toThrow();
	expect(runtime.getState(id)).toMatchObject({ model: { id: "offline" }, thinkingLevel: "low" });
	const goals = new DesktopGoalController(runtime);
	held.add(2);
	const goal = await goals.start(id, "inspect project");
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(2);
	await goals.pause(id, goal.goalId);
	for (const frame of calls)
		expect(JSON.parse(frame)).toMatchObject({ model: "offline", reasoning: { effort: "low" } });
	await send({ ...input("temporary"), reasoning: "high" });
	expect(JSON.parse(calls[2])).toMatchObject({ reasoning: { effort: "high" } });
	expect(runtime.getState(id).thinkingLevel).toBe("low");
	await runtime.updateSettings(id, { thinkingLevel: "high" });
	expect(runtime.getState(id).thinkingLevel).toBe("high");
	await runtime.updateSettings(id, { modelKey: "local/alternate", thinkingLevel: "off" });
	expect(runtime.getState(id)).toMatchObject({ model: { id: "alternate" }, thinkingLevel: "off" });
	await runtime.updateSettings(id, { modelKey: "local/offline" });
	expect(runtime.getState(id)).toMatchObject({ model: { id: "offline" }, thinkingLevel: "high" });
}, 30000);

it("按需工具族仍有会话时不能把缺失的操作收据当作首次开通", async () => {
	const { open, cwd, calls } = await projectWindow("files", "receipts");
	const first = await open(undefined, "coding");
	await first.send(input("history"));
	await first.runtime.close();
	const root = codingAgentSessionShardPath(cwd);
	for (const name of ["physical-operations", "physical-operations.identity"])
		await rename(join(root, name), join(root, `saved-${name}`));
	await expect(open()).rejects.toThrow();
	expect(await readdir(root)).not.toContain("physical-operations");
	expect(calls).toHaveLength(1);
}, 30000);

async function commandWindow(label: string, background: boolean) {
	const project = await projectWindow("files", label);
	const { resourcesPath } = project;
	// 同一测试套件共用 resources-files；不能把上一场景的标记当成本次回执。
	const heldTicket = `held-ticket-${label}`;
	const helper = join(resourcesPath, "pi-square-windows-sandbox-host.exe");
	for (const file of [
		helper,
		join(resourcesPath, "pi-square-windows-sandbox-setup.exe"),
		join(resourcesPath, "pi-square-command-runner.exe"),
	])
		await writeFile(file, "mock");
	// 只在本次复制的 Host 入口替代平台 spawn；不能把测试命令传给用户 Shell。
	const dir = join(resourcesPath, "coding-agent", "dist");
	await rename(join(dir, "text-host.mjs"), join(dir, "original-host.mjs"));
	await writeFile(
		join(dir, "text-host.mjs"),
		`
		import cp from 'node:child_process';
		import {syncBuiltinESMExports} from 'node:module';
		import {EventEmitter} from 'node:events';
		import {writeFileSync} from 'node:fs';
		// 真实 Host 已写票据，暂停这一次回执，收到 Worker 中止意图后才交付。
		const send = process.send.bind(process);
		const payload=frame=>frame.startsWith('@') && frame.includes(':{') ? JSON.parse(frame.slice(frame.indexOf(':')+1)) : undefined;
		let pending, held;
		process.send=(frame,...rest)=>{
			const reply=pending && payload(frame);
			if(reply?.type==='response' && reply.exchange===pending.exchange){
				pending=undefined;
				held=()=>send(frame,...rest);
				writeFileSync(${JSON.stringify(join(resourcesPath, heldTicket))},'held');
				return true;
			}
			return send(frame,...rest);
		};
		cp.spawn=(file,args)=>{
			if(file!==${JSON.stringify(helper)} || args[args.indexOf('--network')+1]!=='none') throw new Error('Wrong command scope');
			const proc=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),kill(){queueMicrotask(()=>proc.emit('close',null));return true;}});
			if(['synthetic','interrupt','interrupt-failed'].includes(args.at(-1))) queueMicrotask(()=>{proc.stdout.emit('data',Buffer.from('private-stdout'));proc.emit('close',args.at(-1)==='interrupt-failed'?7:0);});
			return proc;
		};
		syncBuiltinESMExports();
		await import('./original-host.mjs');
		process.prependListener('message',frame=>{
			const request=payload(frame);
			if(request?.method==='operation.start' && ['interrupt','interrupt-failed','interrupt-once'].includes(request.params.input.command ?? request.params.input.content)) pending=request;
			if(request?.method==='operation.cancel' && held){const deliver=held;held=undefined;deliver();}
		});
	`,
	);
	const events: string[] = [];
	external.command = { consent: true, helper, events, background, approve: false };
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	return { ...project, events, heldTicket, command: external.command };
}

it.runIf(process.platform === "win32").each(["file", "command", "failed"] as const)(
	"本机 %s 终态早于中止，先拒绝再重开核实，不补写结果或重复派发",
	async (kind) => {
		const { open, tools, events, command, approvals, calls, resourcesPath, output, heldTicket } = await commandWindow(
			`receipt-${kind}`,
			true,
		);
		command.approve = true;
		const first = await open();
		const id = first.sessionId;
		const tool = kind === "file" ? "create_project_file" : "run_project_command";
		tools.set(1, {
			name: tool,
			input:
				kind === "file"
					? { path: "notes/result.txt", content: "interrupt-once" }
					: { command: kind === "failed" ? "interrupt-failed" : "interrupt", timeout: 12 },
		});
		const request = input("check interrupted operation");
		const waiting = first.send(request);
		await expect.poll(() => readdir(resourcesPath), { timeout: 5000 }).toContain(heldTicket);
		if (kind === "file") expect(await readFile(output, "utf8")).toBe("interrupt-once");
		await first.runtime.abort(id);
		expect((await waiting).status).toBe("cancelled");
		const history = first.runtime.getFullHistory(id);
		expect(JSON.stringify(history)).not.toContain("private-stdout");
		external.confirm = 1;
		await expect(first.runtime.resumeQueue(id)).rejects.toThrow("mcpBlocked");
		const confirmation = events.at(-1)!;
		expect(confirmation).toContain(
			kind === "failed" ? "runtime.workspaceInterruptedFailure" : "runtime.workspaceInterruptedSuccess",
		);
		expect(confirmation).toContain(tool);
		expect(confirmation).not.toMatch(/private-stdout|interrupt-once|interrupt-failed/);
		expect(JSON.parse(confirmation)).toMatchObject({ defaultId: 1, cancelId: 1 });
		expect(calls).toHaveLength(1);
		await first.runtime.close();
		const reopened = await open(first.sessionPath);
		if (kind === "failed") await reopened.send(request);
		else await reopened.runtime.resumeQueue(id);
		expect(events.filter((event) => event === confirmation)).toHaveLength(2);
		expect(reopened.runtime.getFullHistory(id)).toEqual(history);
		await reopened.send(request);
		expect(calls).toHaveLength(1);
		await reopened.send(input("new question"));
		expect(calls).toHaveLength(2);
		expect(calls[1]).not.toContain("private-stdout");
		expect(events.filter((e) => e.includes("runtime.workspaceCommandApproval")).length + approvals.length).toBe(1);
	},
	40000,
);

it.runIf(process.platform === "win32").each([false, true])(
	"命令会话分叉按原范围逐次审批，后台选项 %s 不继承任务",
	async (background) => {
		const { open, tools, calls, command, events, cwd } = await commandWindow(
			`command-fork-${background}`,
			background,
		);
		const first = await open();
		const { runtime, sessionId: id, service } = first;
		const name = background ? "start_project_command" : "run_project_command";
		const dispatch = () => tools.set(calls.length + 1, { name, input: { command: "synthetic", timeout: 12 } });
		command.approve = true;
		dispatch();
		await first.send(input("parent-command"));
		const row = runtime.getFullHistory(id)[0];
		if (row.type !== "message" || !row.entryId) throw new Error("Missing parent command");
		const jobs = (owner: string) =>
			runtime.invokeSessionExtension(owner, CODING_AGENT_BACKGROUND_TASKS_READ, undefined);
		if (background) await expect.poll(async () => (await jobs(id))[0]?.status).toBe("completed");
		const parentTask = background ? (await jobs(id))[0] : undefined;
		expect(first.forkDisabled).toBeUndefined();
		const { path } = await runtime.forkSession(id, row.entryId);
		const switchTo = (sessionPath: string) =>
			service.createSession({ ...first.config, sessionPath }, "conversation", "interactive", undefined, (owner) =>
				runtime.disposeSession(owner),
			);
		const child = await switchTo(path);
		expect(child.forkDisabled).toBe(true);
		if (parentTask) {
			expect(await jobs(child.sessionId)).toEqual([]);
			expect(
				await runtime.invokeSessionExtension(child.sessionId, CODING_AGENT_BACKGROUND_TASK_OUTPUT, {
					taskId: parentTask.id,
				}),
			).toBeUndefined();
		}
		const send = (text: string) => service.promptInteractiveSession(child.sessionId, input(text), cwd);
		command.approve = false;
		dispatch();
		await send("child-deny");
		expect(calls.at(-1)).toContain("failed");
		command.approve = true;
		dispatch();
		await send("child-allow");
		if (background) {
			await expect.poll(async () => (await jobs(child.sessionId))[0]?.status).toBe("completed");
			expect(await jobs(child.sessionId)).toHaveLength(1);
			expect((await jobs(child.sessionId))[0].id).not.toBe(parentTask?.id);
			expect(JSON.stringify(calls)).not.toContain("private-stdout");
		} else expect(calls.at(-1)).toContain("private-stdout");
		await switchTo(first.sessionPath);
		if (parentTask) expect(await jobs(id)).toMatchObject([{ id: parentTask.id }]);
		await runtime.close();
		const cold = await open(path);
		await cold.send(input("child-allow"));
		expect(calls).toHaveLength(6);
		if (background)
			expect(
				await cold.runtime.invokeSessionExtension(child.sessionId, CODING_AGENT_BACKGROUND_TASKS_READ, undefined),
			).toMatchObject([{ status: "completed" }]);
		expect(
			events.filter((e) =>
				e.includes(background ? "runtime.workspaceBackgroundApproval" : "runtime.workspaceCommandApproval"),
			),
		).toHaveLength(3);
	},
	45000,
);

it.runIf(process.platform === "win32")(
	"后台命令经原窗口逐次审批，仅原分支手动查看，切支与冷重开不泄露或重发",
	async () => {
		const { open, tools, calls, resourcesPath, events, command, heldTicket } = await commandWindow(
			"background-command",
			true,
		);
		const first = await open();
		const { runtime, sessionId: id } = first;
		const read = () => runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_READ, undefined);
		const output = (taskId: string) =>
			runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASK_OUTPUT, { taskId });
		const observed: unknown[] = [];
		const off = runtime.subscribe(id, (event) => {
			const tasks = readCodingAgentBackgroundTasksObservation(event);
			if (tasks) observed.push(tasks);
		});
		const dispatch = (command = "synthetic") =>
			tools.set(calls.length + 1, { name: "start_project_command", input: { command, timeout: 12 } });
		dispatch();
		await first.send(input("deny"));
		expect(await read()).toEqual([]);
		expect(events.at(-1)).toContain("runtime.workspaceBackgroundApproval");
		command.approve = true;
		dispatch();
		const request = input("approve");
		await first.send(request);
		await expect.poll(async () => (await read())[0]?.status).toBe("completed");
		const [task] = await read();
		expect(task).toMatchObject({ tail: "", outputFile: "", manualOutput: true });
		expect(await output(task.id)).toBe("private-stdout");
		expect(await output("unrelated")).toBeUndefined();
		expect(calls.at(-1)).toContain("Background command accepted");
		expect(JSON.stringify([observed, calls, runtime.getFullHistory(id)])).not.toContain("private-stdout");
		const row = runtime
			.getFullHistory(id)
			.find((item) => item.type === "message" && item.messageId === request.messageId);
		if (row?.type !== "message" || !row.entryId) throw new Error("Missing command origin");
		await runtime.navigateForEdit(id, row.entryId);
		expect(await read()).toEqual([]);
		expect(await output(task.id)).toBeUndefined();
		await runtime.switchBranch(id, row.entryId);
		expect(await output(task.id)).toBe("private-stdout");
		const existing = await runtime.forkSession(id, row.entryId);
		expect(await runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED, undefined)).toBe(1);
		expect(await output(task.id)).toBeUndefined();
		expect(calls).toHaveLength(4);
		dispatch("hold");
		await first.send(input("hold"));
		const [running] = await read();
		expect(running.status).toBe("running");
		await expect(runtime.forkSession(id, row.entryId)).rejects.toThrow();
		const switchTo = (sessionPath: string) =>
			first.service.createSession(
				{ ...first.config, sessionPath },
				"conversation",
				"interactive",
				undefined,
				(owner) => runtime.disposeSession(owner),
			);
		await expect(switchTo(existing.path)).rejects.toMatchObject({ code: "SESSION_BUSY" });
		expect((await read())[0].status).toBe("running");
		expect(await runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASK_KILL, { taskId: running.id })).toBe(
			true,
		);
		expect((await read())[0]).toMatchObject({ status: "unconfirmed", command: "hold" });
		await expect(runtime.forkSession(id, row.entryId)).rejects.toThrow();
		const child = await switchTo(existing.path);
		expect(
			await runtime.invokeSessionExtension(child.sessionId, CODING_AGENT_BACKGROUND_TASKS_READ, undefined),
		).toEqual([]);
		await switchTo(first.sessionPath);
		expect(await read()).toMatchObject([{ id: running.id, status: "unconfirmed", command: "hold" }]);
		expect(calls).toHaveLength(6);
		await expect(runtime.forkSession(id, row.entryId)).rejects.toThrow();
		dispatch();
		await first.send(input("keep"));
		await expect.poll(async () => (await read())[1]?.status).toBe("completed");
		const kept = (await read())[1];
		expect(await output(kept.id)).toBe("private-stdout");
		off();
		await runtime.close();
		const next = await open(first.sessionPath);
		const restored = await next.runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_READ, undefined);
		expect(restored).toMatchObject([
			{ id: running.id, command: "hold", status: "unconfirmed", tail: "", outputFile: "" },
			{ id: kept.id, status: "completed", command: "synthetic" },
		]);
		expect(restored.some((r) => r.manualOutput)).toBe(false);
		expect(
			await next.runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASK_OUTPUT, { taskId: kept.id }),
		).toBeUndefined();
		expect(
			await next.runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASK_OUTPUT, { taskId: running.id }),
		).toBeUndefined();
		await next.send(request);
		expect(calls).toHaveLength(8);
		expect(events.filter((event) => event.includes("runtime.workspaceBackgroundApproval"))).toHaveLength(4);
		dispatch("interrupt");
		const waiting = next.send(input("interrupted"));
		await expect.poll(() => readdir(resourcesPath), { timeout: 5000 }).toContain(heldTicket);
		await next.runtime.abort(id);
		expect((await waiting).status).toBe("cancelled");
		const history = next.runtime.getFullHistory(id);
		external.confirm = 1;
		await expect(next.runtime.resumeQueue(id)).rejects.toThrow("mcpBlocked");
		expect(events.at(-1)).toContain("runtime.workspaceBackgroundReceipt");
		external.confirm = 0;
		await next.runtime.resumeQueue(id);
		expect(next.runtime.getFullHistory(id)).toEqual(history);
		expect((await next.send(input("continue-after-receipt"))).status).toBe("completed");
		expect(calls).toHaveLength(10);
		expect(events.filter((event) => event.includes("runtime.workspaceBackgroundApproval"))).toHaveLength(5);
		await next.runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED, undefined);
		expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_READ, undefined)).toEqual([]);
		await expect(next.runtime.forkSession(id, row.entryId)).rejects.toThrow();
		expect(JSON.stringify(calls)).not.toContain("private-stdout");
	},
	40000,
);

it("首次选择命令前先独立确认，拒绝不探测，平台不可用不启动项目", async () => {
	const { choose, calls } = await projectWindow("files", "command");
	const events: string[] = [];
	external.command = { consent: false, events };
	await expect(choose()).resolves.toBeUndefined();
	expect(events).toEqual(["confirm"]);
	external.command.consent = true;
	await expect(choose()).rejects.toThrow("commandUnavailable");
	expect(events).toEqual(["confirm", "confirm", "probe"]);
	expect(calls).toEqual([]);
});

async function connectProjectMcp(cwd: string) {
	const remote = await localMcp();
	await mkdir(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	await writeFile(
		join(cwd, CONFIG_DIR_NAME, "mcp.json"),
		JSON.stringify({ mcpServers: { docs: { type: "http", url: remote.url, autoApprove: ["lookup"] } } }),
	);
	return remote;
}

function useFullToolCatalog() {
	updateAgentSettingsDocument((settings) => {
		settings.tools = { loadOnDemand: false };
	});
	onTestFinished(() => {
		updateAgentSettingsDocument((settings) => {
			delete settings.tools;
		});
	});
}

it("逐轮 MCP 搜索后才加载参数，设置下一轮生效，重开不沿用搜索和审批", async () => {
	const { open, calls, tools, approvals, cwd } = await projectWindow("mcp", "deferred-mcp");
	const remote = await connectProjectMcp(cwd);
	const name = "mcp_docs_lookup";
	const lookup = { name, input: { query: "approved" } };
	const search = { name: "tool_search", input: { query: `select:${name}` } };
	const names = (i: number) => JSON.parse(calls[i]).tools.map((tool: { name: string }) => tool.name);
	const first = await open();
	tools.set(1, lookup);
	await first.send(input("not loaded"));
	expect(names(0)).toEqual(["tool_search"]);
	expect(calls[0]).toContain("## MCP\\n");
	expect(calls[0]).not.toContain("## MCP docs");
	expect(calls[1]).toContain("tool_not_loaded");
	expect(approvals).toEqual([]);
	expect(remote.requests).toEqual([]);
	tools.set(3, search).set(4, lookup);
	onTestFinished(() => {
		updateAgentSettingsDocument((settings) => {
			delete settings.tools;
		});
	});
	external.beforeOperation = async () => {
		updateAgentSettingsDocument((settings) => {
			settings.tools = { loadOnDemand: false };
		});
	};
	const request = input("lookup");
	await first.send(request);
	external.beforeOperation = undefined;
	expect(names(2)).toEqual(["tool_search"]);
	expect(names(3)).toContain(name);
	expect(names(3)).not.toContain("mcp_docs_unselected");
	expect(names(4)).toContain("tool_search");
	expect(calls[4]).toContain("verified:approved");
	expect(approvals).toHaveLength(1);
	expect(approvals[0]).toContain("docs");
	await first.send(input("full"));
	expect(names(5).sort()).toEqual([name, "mcp_docs_unselected"]);
	await first.runtime.close();
	updateAgentSettingsDocument((settings) => {
		settings.tools = { loadOnDemand: true };
	});
	const second = await open(first.sessionPath);
	await second.send(request);
	expect(calls).toHaveLength(6);
	tools.set(7, search).set(8, lookup);
	await second.send(input("deny"));
	expect(names(6)).toEqual(["tool_search"]);
	expect(names(7)).toContain(name);
	expect(approvals).toHaveLength(2);
	expect(remote.requests).toHaveLength(1);
}, 45000);

it.each(["审批中", "已派发"])(
	"逐轮 MCP %s停止，不把迟到批准或网络取消当作执行成功",
	async (stage) => {
		useFullToolCatalog();
		const { open, tools, calls, cwd } = await projectWindow("mcp", stage);
		const remote = await connectProjectMcp(cwd);
		const pendingApproval = stage === "审批中";
		remote.state.hold = true;
		let shown = false;
		if (pendingApproval)
			external.beforeOperation = async (signal) => {
				shown = true;
				if (!signal?.aborted)
					await new Promise<void>((done) => signal?.addEventListener("abort", () => done(), { once: true }));
			};
		tools.set(1, { name: "mcp_docs_lookup", input: { query: "sample" } });
		const session = await open();
		const pending = Promise.allSettled([session.send(input("stop"))]);
		await expect.poll(() => (pendingApproval ? shown : remote.requests.length === 1), { timeout: 8000 }).toBe(true);
		const stop = Promise.allSettled([session.runtime.abort(session.sessionId)]);
		if (!pendingApproval) {
			try {
				await expect.poll(() => remote.state.cancelled, { timeout: 4000 }).toBe(true);
				await expect.poll(() => remote.state.closed).toBe(true);
			} finally {
				if (!remote.state.cancelled) remote.disconnect();
			}
		}
		if (pendingApproval) {
			expect(await stop).toMatchObject([{ status: "fulfilled" }]);
			expect(await pending).toMatchObject([{ status: "fulfilled", value: { status: "cancelled" } }]);
			external.confirm = 1;
			await expect(session.runtime.resumeQueue(session.sessionId)).rejects.toThrow("mcpBlocked");
			external.confirm = 0;
			await session.send(input("next"));
			expect(calls).toHaveLength(2);
			expect(remote.requests).toHaveLength(0);
		} else {
			expect(await stop).toMatchObject([{ status: "rejected" }]);
			expect(await pending).toMatchObject([{ status: "rejected" }]);
			await session.runtime.close();
			await expect(open(session.sessionPath)).rejects.toThrow("managedRecoveryBlocked");
			expect(external.pendingOperations).toHaveLength(1);
			expect(external.pendingOperations[0]).toMatch(
				/runtime.managedPendingDetail .*"count":1.*"references":"[a-f0-9]{12}"/,
			);
			expect(external.pendingOperations[0]).not.toMatch(/sample|mcp_docs_lookup|[a-f0-9]{64}|user-stop/);
			expect(remote.requests).toHaveLength(1);
			expect(calls).toHaveLength(1);
		}
	},
	30000,
);

it.each(["openai-completions", "openai-completions-deepseek"] as const)(
	"本机项目经 %s 多轮选模、确认读取并按路径恢复",
	async (api) => {
		const { open, calls, tools, approvals } = await projectWindow("edit", api, api);
		const first = await open();
		await first.send(input("initial"));
		tools.set(2, { name: "read_project_file", input: { path: "notes/input.txt" } });
		const request = { ...input("lookup"), modelKey: "local/alternate" };
		await first.send(request);
		expect(approvals).toHaveLength(1);
		expect(JSON.parse(calls[1])).toMatchObject({ model: "alternate", max_tokens: 128 });
		if (api === "openai-completions-deepseek") expect(JSON.parse(calls[1]).thinking).toEqual({ type: "disabled" });
		expect(JSON.parse(calls[2]).messages).toContainEqual(
			expect.objectContaining({
				role: "tool",
				name: "read_project_file",
				tool_call_id: "call_2",
				content: expect.stringContaining("source-material"),
			}),
		);
		expect(first.runtime.getMessages(first.sessionId).at(-1)).toMatchObject({
			model: "alternate",
			usage: { input: 8, output: 3 },
		});
		await first.runtime.close();
		const next = await open(first.sessionPath);
		await next.send(request);
		expect(calls).toHaveLength(3);
		await next.send(input("back to default"));
		expect(JSON.parse(calls[3]).model).toBe("offline");
		expect(calls[3]).toContain("result-3");
		expect(approvals).toHaveLength(1);
	},
	30000,
);

it.each(["openai-responses", "openai-completions", "openai-completions-deepseek"] as const)(
	"推理模型 %s 排队重开后沿用档位，工具回放不泄露到另一模型",
	async (api) => {
		const { open, calls, tools, held, approvals } = await projectWindow(
			"edit",
			`reasoning-${api}`,
			api === "openai-responses" ? undefined : api,
			true,
		);
		const first = await open();
		const id = first.sessionId;
		const level = api === "openai-completions-deepseek" ? "max" : "low";
		const request = { ...input("reason"), reasoning: level };
		await expect(first.send({ ...request, reasoning: "unregistered" })).rejects.toThrow("managedModelRejected");
		expect(calls).toEqual([]);
		held.add(1);
		const running = first.send(input("hold"));
		try {
			await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
			expect((await first.send(request)).status).toBe("queued");
		} finally {
			await first.runtime.abort(id);
		}
		expect((await running).status).toBe("cancelled");
		await first.runtime.close();
		tools.set(2, { name: "read_project_file", input: { path: "notes/input.txt" } });
		const reopened = await open(first.sessionPath);
		await reopened.runtime.resumeQueue(id);
		await expect
			.poll(() => reopened.runtime.getMessages(id).at(-1), { timeout: 8000 })
			.toMatchObject({ role: "assistant", content: [{ text: "result-3" }] });
		const frames = calls.map((c) => JSON.parse(c));
		const effort = (value: string) =>
			api === "openai-responses"
				? { reasoning: { effort: value } }
				: api === "openai-completions-deepseek"
					? { thinking: { type: "enabled", reasoning_effort: value } }
					: { reasoning_effort: value };
		expect(frames[0]).toMatchObject(effort("high"));
		for (const frame of frames.slice(1)) expect(frame).toMatchObject(effort(level));
		expect(approvals).toHaveLength(1);
		if (api === "openai-responses")
			expect(frames[2].input).toContainEqual(
				expect.objectContaining({ type: "reasoning", id: "rs_2", encrypted_content: "opaque-fixture" }),
			);
		else
			expect(frames[2].messages).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					reasoning_content: "private-reasoning",
					reasoning_details: [{ id: "call_2", type: "reasoning.encrypted", data: "opaque-fixture" }],
				}),
			);
		await reopened.send(request);
		expect(calls).toHaveLength(3);
		await reopened.send({ ...input("switch"), modelKey: "local/alternate" });
		expect(calls[3]).not.toMatch(/private-reasoning|opaque-fixture/);
		expect(calls[3]).toContain("result-3");
		await reopened.send(input("default again"));
		expect(JSON.parse(calls[4])).toMatchObject(effort("high"));
		await reopened.runtime.compactSessionContext(id, { customInstructions: "retain the project notes" });
		expect(calls[5]).toContain("source-material");
		expect(calls[5]).not.toMatch(/opaque-fixture|private-reasoning/);
		expect(JSON.parse(calls[5])).toMatchObject(effort(api === "openai-completions-deepseek" ? "high" : "low"));
	},
	35000,
);

it.each(["openai-responses", "openai-completions", "openai-completions-deepseek"] as const)(
	"同服务推理备选 %s 按自己的档位排队、重开和回放，不改变默认模型或旧范围",
	async (api) => {
		const { open, held, tools, calls, approvals } = await projectWindow(
			"edit",
			`alternate-${api}`,
			api === "openai-responses" ? undefined : api,
			"alternate",
		);
		const first = await open();
		const id = first.sessionId;
		const deep = api === "openai-completions-deepseek";
		const reasoning = deep ? "max" : "low";
		const modelKey = "local/think";
		const request = { ...input("alternate-reasoning"), modelKey, reasoning };
		await expect(first.send({ ...request, reasoning: deep ? "low" : "high" })).rejects.toThrow(
			"managedModelRejected",
		);
		await expect(first.send({ ...request, modelKey: "local/offline" })).rejects.toThrow("managedModelRejected");
		held.add(1);
		const active = first.send(input("plain-first"));
		try {
			await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
			expect((await first.send(request)).status).toBe("queued");
		} finally {
			await first.runtime.abort(id);
		}
		expect((await active).status).toBe("cancelled");
		await first.runtime.close();
		tools.set(2, { name: "read_project_file", input: { path: "notes/input.txt" } });
		const next = await open(first.sessionPath);
		await next.runtime.resumeQueue(id);
		await expect
			.poll(() => next.runtime.getMessages(id).at(-1), { timeout: 8000 })
			.toMatchObject({ role: "assistant", model: "think", content: [{ text: "result-3" }] });
		const check = (i: number, level: string) =>
			expect(JSON.parse(calls[i])).toMatchObject({
				model: "think",
				...(deep
					? { thinking: { type: "enabled", reasoning_effort: level } }
					: api === "openai-responses"
						? { reasoning: { effort: level } }
						: { reasoning_effort: level }),
			});
		check(1, reasoning);
		check(2, reasoning);
		expect(calls[2]).toContain("opaque-fixture");
		await next.send(request);
		expect(calls).toHaveLength(3);
		await next.send(input("plain-again"));
		expect(JSON.parse(calls[3]).model).toBe("offline");
		expect(calls[3]).not.toMatch(/opaque-fixture|private-reasoning/);
		await next.send({ ...input("model-default"), modelKey });
		check(4, deep ? "high" : "medium");
		expect(approvals).toHaveLength(1);
		await next.runtime.close();
		if (api === "openai-responses") {
			external.plainAlternates = true;
			await expect(open(first.sessionPath)).rejects.toThrow();
			const plain = await open();
			await expect(plain.send(request)).rejects.toThrow("managedModelRejected");
			await plain.send({ ...input("plain-alternate"), modelKey: "local/alternate" });
			expect(JSON.parse(calls[5]).model).toBe("alternate");
			await plain.runtime.close();
			const cold = await open(plain.sessionPath);
			await cold.send(input("continue"));
			expect(calls[6]).toContain("plain-alternate");
		}
	},
	45000,
);

async function reviewWindow(label: string, mode: "text" | "plugin" = "text") {
	const fixture = await projectWindow(mode, label);
	external.productContext = 0;
	const children = { approve: true, prompts: [] as string[] };
	external.children = children;
	onTestFinished(() => {
		external.children = undefined;
		external.productContext = 1;
	});
	const task = { type: "reviewer", summary: "review summary", prompt: "only approved words" };
	const tool = (args: Record<string, unknown>) =>
		fixture.tools.set(fixture.calls.length + 1, { name: "subagent_master", input: args });
	const dispatch = () => tool({ action: "dispatch", tasks: [task] });
	return { ...fixture, children, tool, dispatch, task };
}

it("插件项目按角色批准独立分析，拒绝规划后重开不补发或串用许可", async () => {
	const { open, calls, children, tool, reviews } = await reviewWindow("manual-team", "plugin");
	const first = await open();
	const ask = (type: string) => tool({ action: "dispatch", tasks: [{ type, summary: type, prompt: `${type}-only` }] });
	const request = input("private-parent");
	ask("analyst");
	await first.send(request);
	const read = () => first.runtime.invokeSessionExtension(first.sessionId, CODING_AGENT_SUBAGENTS_READ, undefined);
	await expect.poll(read, { timeout: 5000 }).toMatchObject([{ agentType: "analyst", status: "completed" }]);
	expect(children.prompts[0]).toContain('"role":"analyst"');
	const child = calls[reviews.requests[0] - 1];
	expect(child).toContain("Analyze only the supplied task.");
	expect(child).toContain("analyst-only");
	expect(child).not.toMatch(/private-parent|subagent_master|tool_search/);
	children.approve = false;
	ask("planner");
	const denied = input("try-plan");
	await first.send(denied);
	expect(children.prompts[1]).toContain('"role":"planner"');
	const rows = await read();
	await first.runtime.close();
	const next = await open(first.sessionPath);
	await next.send(request);
	await next.send(denied);
	expect(await next.runtime.invokeSessionExtension(next.sessionId, CODING_AGENT_SUBAGENTS_READ, undefined)).toEqual(
		rows,
	);
	expect(children.prompts).toHaveLength(2);
	expect(reviews.requests).toHaveLength(1);
}, 35000);

it("同一子任务冷重开后逐项批准追加，拒绝不外发，后续失败仍保留原成功结果", async () => {
	const { open, children, calls, tool, dispatch, task, reviews } = await reviewWindow("manual-append");
	const first = await open();
	dispatch();
	await first.send(input("parent-only"));
	const read = (s: typeof first) =>
		s.runtime.invokeSessionExtension(s.sessionId, CODING_AGENT_SUBAGENTS_READ, undefined);
	await expect.poll(() => read(first)).toMatchObject([{ status: "completed", resultCount: 1 }]);
	const [{ id }] = await read(first);
	await first.runtime.close();
	const next = await open(first.sessionPath);
	children.approve = false;
	const append = (prompt: string) => tool({ action: "append", id, prompt });
	append("denied follow-up");
	await next.send(input("decline"));
	expect(reviews.requests).toHaveLength(1);
	expect(children.prompts[1]).toContain("runtime.projectChildFollowUp");
	expect(children.prompts[1]).toContain("private-review-output");
	children.approve = true;
	append("accepted follow-up");
	const follow = input("approved");
	await next.send(follow);
	await expect
		.poll(() => read(next), { timeout: 5000 })
		.toMatchObject([{ id, status: "completed", resultCount: 2, usage: { input: 16, output: 6 } }]);
	const sent = calls[reviews.requests[1] - 1];
	expect(sent).toContain(task.prompt);
	expect(sent).toContain("private-review-output");
	expect(sent).toContain("accepted follow-up");
	expect(sent).not.toMatch(/parent-only|denied follow-up|subagent_master/);
	reviews.invalid = true;
	append("failure");
	await next.send(input("fail"));
	await expect
		.poll(() => read(next), { timeout: 5000 })
		.toMatchObject([{ id, status: "failed", resultCount: 2, manualResult: true }]);
	await next.runtime.close();
	const cold = await open(first.sessionPath);
	await cold.send(follow);
	expect(reviews.requests).toHaveLength(3);
	expect(children.prompts).toHaveLength(4);
	expect(await cold.runtime.invokeSessionExtension(cold.sessionId, CODING_AGENT_SUBAGENT_RESULT, { target: id })).toBe(
		"private-review-output",
	);
	expect(JSON.stringify(cold.runtime.getFullHistory(cold.sessionId))).not.toContain("private-review-output");
}, 45000);

it("后台审阅独立批准、冷重开只读状态，显式查询结果并按活动支线隔离", async () => {
	const { open, calls, children, tool, task, dispatch, reviews, cwd } = await reviewWindow("manual-child");
	const first = await open();
	const id = first.sessionId;
	const updates: unknown[] = [];
	first.runtime.subscribe(id, (event) => {
		const rows = readCodingAgentSubagentsObservation(event);
		if (rows) updates.push(rows);
	});
	dispatch();
	const request = input("parent-only-input");
	await first.send(request);
	expect(calls[0]).toContain("subagent_master");
	expect(children.prompts).toHaveLength(1);
	expect(children.prompts[0]).toContain(task.prompt);
	expect(children.prompts[0]).toContain("local/offline");
	expect(children.prompts[0]).toContain("256");
	const read = () => first.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined);
	await expect
		.poll(read, { timeout: 5000 })
		.toMatchObject([{ status: "completed", title: task.summary, resultCount: 1, usage: { input: 8, output: 3 } }]);
	const [row] = await read();
	expect(reviews.requests).toHaveLength(1);
	const child = calls[reviews.requests[0] - 1];
	expect(child).toContain(task.prompt);
	expect(child).not.toContain(cwd);
	expect(child).not.toMatch(/parent-only-input|subagent_master|todo|review summary/);
	expect(JSON.stringify(updates)).toContain("completed");
	expect(JSON.stringify(updates)).not.toMatch(/private-review-output|only approved words/);
	expect(calls).toHaveLength(3);
	await first.runtime.close();
	const next = await open(first.sessionPath);
	await next.send(request);
	expect(calls).toHaveLength(3);
	expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined)).toEqual([row]);
	expect(row.manualResult).toBe(true);
	const local = (target = row.id) => next.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENT_RESULT, { target });
	expect(await local()).toBe("private-review-output");
	expect(await local("pi:child:999999")).toBeUndefined();
	expect(calls).toHaveLength(3);
	expect(JSON.stringify(next.runtime.getFullHistory(id))).not.toContain("private-review-output");
	tool({ action: "list" });
	await next.send(input("show status"));
	expect(calls.join(" ")).not.toContain("private-review-output");
	tool({ action: "result", id: row.id });
	const fetchRequest = input("fetch result");
	await next.send(fetchRequest);
	expect(calls.at(-1)).toContain("private-review-output");
	const entry = next.runtime.getFullHistory(id)[0];
	if (entry.type !== "message" || !entry.entryId) throw new Error("Missing review origin");
	const fetched = next.runtime
		.getFullHistory(id)
		.find((e) => e.type === "message" && e.messageId === fetchRequest.messageId);
	if (fetched?.type !== "message" || !fetched.entryId) throw new Error("Missing result request");
	const saved = await next.runtime.forkSession(id, fetched.entryId);
	await next.runtime.navigateForEdit(id, entry.entryId);
	expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined)).toEqual([]);
	expect(await local()).toBeUndefined();
	tool({ action: "result", id: row.id });
	await next.send(input("other branch"));
	expect(calls.at(-1)).toContain("NOT_FOUND");
	expect(calls.at(-1)).not.toContain("private-review-output");
	await next.runtime.close();
	const reopened = await open(saved.path);
	expect(JSON.stringify(reopened.runtime.getFullHistory(reopened.sessionId))).toContain("private-review-output");
	expect(
		await reopened.runtime.invokeSessionExtension(reopened.sessionId, CODING_AGENT_SUBAGENTS_READ, undefined),
	).toEqual([]);
	expect(reviews.requests).toHaveLength(1);
}, 35000);

it("后台审阅分叉只保留已提交历史，子支逐次申请，父子切换和冷重开不移交任务", async () => {
	const { open, calls, children, reviews, dispatch, tool, cwd, disconnected } = await reviewWindow("review-fork");
	const first = await open();
	const { runtime, service, sessionId: parent } = first;
	const read = (id: string) => runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined);
	const switchTo = (sessionPath: string) =>
		service.createSession({ ...first.config, sessionPath }, "conversation", "interactive", undefined, (id) =>
			runtime.disposeSession(id),
		);
	dispatch();
	await first.send(input("dispatch parent"));
	await expect.poll(() => read(parent)).toMatchObject([{ status: "completed" }]);
	const [original] = await read(parent);
	const row = runtime.getFullHistory(parent)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing review origin");
	const { path } = await runtime.forkSession(parent, row.entryId);
	reviews.hold = true;
	dispatch();
	await first.send(input("hold review"));
	await expect.poll(() => reviews.requests.length).toBe(2);
	const active = (await read(parent))[1];
	await expect(runtime.forkSession(parent, row.entryId)).rejects.toThrow();
	await expect(switchTo(path)).rejects.toMatchObject({ code: "SESSION_BUSY" });
	await runtime.navigateForEdit(parent, row.entryId);
	expect(await read(parent)).toEqual([]);
	await expect(runtime.forkSession(parent, row.entryId)).rejects.toThrow();
	await expect(switchTo(path)).rejects.toMatchObject({ code: "SESSION_BUSY" });
	expect(disconnected.has(reviews.requests[1])).toBe(false);
	await runtime.switchBranch(parent, row.entryId);
	expect(
		await runtime.invokeSessionExtension(parent, CODING_AGENT_SUBAGENT_INTERRUPT, { target: active.id }),
	).toMatchObject({ status: "interrupted" });
	reviews.hold = false;
	const { sessionId: child, forkDisabled } = await switchTo(path);
	expect(forkDisabled).toBe(true);
	expect(await read(child)).toEqual([]);
	expect(JSON.stringify(runtime.getFullHistory(child))).not.toMatch(/private-review-output|hold review|"children":/);
	const foreign = { target: original.id };
	expect(await runtime.invokeSessionExtension(child, CODING_AGENT_SUBAGENT_RESULT, foreign)).toBeUndefined();
	expect(await runtime.invokeSessionExtension(child, CODING_AGENT_SUBAGENT_INTERRUPT, foreign)).toBeUndefined();
	const send = (text: string) => service.promptInteractiveSession(child, input(text), cwd);
	tool({ action: "result", id: original.id });
	await send("parent result");
	expect(calls.at(-1)).toContain("NOT_FOUND");
	expect(calls.at(-1)).not.toContain("private-review-output");
	children.approve = false;
	dispatch();
	await send("deny child");
	expect(reviews.requests).toHaveLength(2);
	children.approve = true;
	dispatch();
	await send("approve child");
	await expect.poll(() => read(child)).toMatchObject([{ status: "completed", parentSessionId: child }]);
	const [own] = await read(child);
	expect(own.id).not.toBe(original.id);
	expect(children.prompts).toHaveLength(4);
	expect(calls[reviews.requests[2] - 1]).not.toMatch(/dispatch parent|approve child|hold review/);
	await switchTo(first.sessionPath!);
	expect(await read(parent)).toMatchObject([original, { status: "interrupted" }]);
	expect(
		await runtime.invokeSessionExtension(parent, CODING_AGENT_SUBAGENT_RESULT, { target: own.id }),
	).toBeUndefined();
	await runtime.close();
	const next = await open(path);
	expect(await next.runtime.invokeSessionExtension(child, CODING_AGENT_SUBAGENTS_READ, undefined)).toEqual([own]);
	expect(await next.runtime.invokeSessionExtension(child, CODING_AGENT_SUBAGENT_RESULT, { target: own.id })).toBe(
		"private-review-output",
	);
	expect(reviews.requests).toHaveLength(3);
}, 45000);

it("后台审阅分支请求中强退 Worker，未核实前父子都只能回看，不能借另一支重发", async () => {
	const { open, choose, dispatch, reviews, children, calls, cwd } = await reviewWindow("review-unconfirmed");
	const first = await open();
	const { config, sessionPath, sessionId } = first;
	await first.send(input("before-review"));
	const row = first.runtime.getFullHistory(sessionId)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing review fork point");
	const { path } = await first.runtime.forkSession(sessionId, row.entryId);
	await first.runtime.close();
	const live = await recoveryWindow(choose, path);
	const child = await live.service.createSession({ ...config, sessionPath: path }, "conversation", "interactive");
	reviews.hold = true;
	dispatch();
	await live.service.promptInteractiveSession(child.sessionId, input("unconfirmed-review"), cwd);
	await expect.poll(() => reviews.requests.length).toBe(1);
	await live.crash("worker");
	await live.runtime.close();
	const before = calls.length;
	const next = await recoveryWindow(choose, path);
	for (const candidate of [sessionPath, path]) {
		const history = JSON.stringify(await next.runtime.readManagedPreview(candidate));
		expect(history).toContain("before-review");
		expect(history.includes("unconfirmed-review")).toBe(candidate === path);
		await expect(
			next.service.createSession({ ...config, sessionPath: candidate }, "conversation", "interactive"),
		).rejects.toThrow("managedRecoveryBlocked");
	}
	expect(calls).toHaveLength(before);
	expect(reviews.requests).toHaveLength(1);
	expect(children.prompts).toHaveLength(1);
}, 35000);

it("后台审阅拒绝未知任务追加和批量，父轮停止不取消，单项中止和关闭不补发", async () => {
	const { open, calls, children, tool, task, dispatch, reviews, disconnected, held } =
		await reviewWindow("manual-stop");
	const first = await open();
	const id = first.sessionId;
	const read = () => first.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined);
	tool({ action: "dispatch", tasks: [task, task] });
	await first.send(input("batch"));
	tool({ action: "append", id: "pi:child:1", prompt: "again" });
	await first.send(input("append"));
	expect(children.prompts).toEqual([]);
	children.approve = false;
	dispatch();
	await first.send(input("denied"));
	expect(children.prompts).toHaveLength(1);
	expect(reviews.requests).toEqual([]);
	children.approve = true;
	reviews.hold = true;
	dispatch();
	await first.send(input("hold"));
	const recent = first.runtime.getMessages(id).at(-2);
	expect(recent).toMatchObject({ role: "toolResult", isError: false });
	expect(children.prompts).toHaveLength(2);
	await expect.poll(() => reviews.requests.length).toBe(1);
	const [row] = await read();
	expect(row.status).toBe("running");
	expect(row.manualResult).toBeUndefined();
	expect(
		await first.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENT_RESULT, { target: row.id }),
	).toBeUndefined();
	const parentRequest = calls.length + 1;
	held.add(parentRequest);
	const pending = first.send(input("stop parent only"));
	await expect.poll(() => calls.length).toBe(parentRequest);
	await first.runtime.abort(id);
	await expect(pending).resolves.toMatchObject({ status: "cancelled" });
	expect(disconnected.has(reviews.requests[0])).toBe(false);
	dispatch();
	await first.send(input("full"));
	expect(calls.at(-1)).toContain("QUEUE_FULL");
	expect((await read())[0].status).toBe("running");
	expect(
		await first.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENT_INTERRUPT, { target: row.id }),
	).toMatchObject({ status: "interrupted" });
	await expect.poll(() => disconnected.has(reviews.requests[0])).toBe(true);
	dispatch();
	await first.send(input("close"));
	await expect.poll(() => reviews.requests.length).toBe(2);
	await first.runtime.close();
	await expect.poll(() => disconnected.has(reviews.requests[1])).toBe(true);
	const next = await open(first.sessionPath);
	expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined)).toMatchObject([
		{ status: "interrupted" },
		{ status: "interrupted" },
	]);
	expect(reviews.requests).toHaveLength(2);
}, 35000);

it("后台审阅撤销待批请求后不接受迟到的批准，子模型请求工具不追加请求", async () => {
	const { open, dispatch, reviews, children } = await reviewWindow("manual-revoke");
	const first = await open();
	const id = first.sessionId;
	let cancelled = false;
	external.beforeOperation = async (signal) => {
		if (!signal?.aborted)
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
		cancelled = true;
	};
	dispatch();
	const pending = first.send(input("cancel approval"));
	await expect.poll(() => children.prompts.length, { timeout: 5000 }).toBe(1);
	await first.runtime.abort(id);
	await expect(pending).resolves.toMatchObject({ status: "cancelled" });
	await expect.poll(() => cancelled).toBe(true);
	expect(reviews.requests).toEqual([]);
	external.beforeOperation = undefined;
	reviews.invalid = true;
	dispatch();
	await first.send(input("invalid tool response"));
	await expect
		.poll(() => first.runtime.invokeSessionExtension(id, CODING_AGENT_SUBAGENTS_READ, undefined))
		.toMatchObject([{ status: "failed", resultCount: 0 }]);
	expect(reviews.requests).toHaveLength(1);
}, 30000);

const projectQuestion = {
	name: "ask_user_question",
	input: {
		description: "核对选择",
		questions: [
			{
				header: "范围",
				question: "选择范围？",
				options: [
					{ label: "当前项目", description: "仅核对项目", badges: ["推荐"] },
					{ label: "全部", description: "列出所有项目" },
				],
			},
		],
	},
};

it("项目问答经原面板回答，计划轮由配对入口抢先回答，重开不重问", async () => {
	const { open, tools, calls } = await projectWindow("text", "question");
	const broker = getDesktopUserQuestionBroker();
	let prompts = 0;
	let closed = false;
	const remove = broker.setInteractiveHandler(async (request, signal) => {
		if (++prompts === 1)
			return { cancelled: false, answers: [{ question: request.questions[0].question, answers: ["仅核对 src"] }] };
		return new Promise((resolve) =>
			signal?.addEventListener(
				"abort",
				() => {
					closed = true;
					resolve({ cancelled: true, answers: [] });
				},
				{ once: true },
			),
		);
	});
	onTestFinished(() => {
		remove();
		external.productContext = 1;
	});
	const limited = await open();
	await limited.send(input("limited"));
	expect(JSON.parse(calls[0]).tools?.some((tool: { name: string }) => tool.name === projectQuestion.name)).not.toBe(
		true,
	);
	await limited.runtime.close();
	external.productContext = 0;
	const first = await open();
	const id = first.sessionId;
	tools.set(2, projectQuestion);
	await first.send(input("ask locally"));
	expect(prompts).toBe(1);
	expect(calls[2]).toContain("仅核对 src");
	await first.runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" });
	tools.set(4, projectQuestion);
	const request = input("ask remotely");
	const run = first.send(request);
	await expect
		.poll(() => broker.listPendingQuestions(), { timeout: 5000 })
		.toMatchObject([{ sessionId: id, questions: projectQuestion.input.questions }]);
	const key = broker.listPendingQuestions()[0].requestId;
	const reply = { cancelled: false, answers: [{ question: "选择范围？", answers: ["当前项目"] }] };
	expect(broker.answer(key, reply)).toBe(true);
	await expect(run).resolves.toMatchObject({ status: "completed" });
	expect(closed).toBe(true);
	expect(broker.answer(key, reply)).toBe(false);
	expect(calls[4]).toContain("Plan mode is active");
	expect(first.runtime.getMessages(id).at(-2)).toMatchObject({ role: "toolResult", details: reply });
	await first.runtime.close();
	const next = await open(first.sessionPath);
	await next.send(request);
	expect(prompts).toBe(2);
	expect(calls).toHaveLength(5);
}, 35000);

it("项目问答停止时关闭面板，过期答复无效，无应答端时不伪造选择", async () => {
	const { open, tools, calls } = await projectWindow("text", "question-stop");
	const broker = getDesktopUserQuestionBroker();
	const remove = broker.setInteractiveHandler(
		(_, signal) =>
			new Promise((resolve) =>
				signal?.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true }),
			),
	);
	external.productContext = 0;
	onTestFinished(() => {
		remove();
		external.productContext = 1;
	});
	const first = await open();
	tools.set(1, projectQuestion);
	const run = first.send(input("ask then abort"));
	await expect.poll(() => broker.listPendingQuestions().length, { timeout: 5000 }).toBe(1);
	const key = broker.listPendingQuestions()[0].requestId;
	await first.runtime.abort(first.sessionId);
	await expect(run).resolves.toMatchObject({ status: "cancelled" });
	await expect.poll(() => broker.listPendingQuestions()).toEqual([]);
	expect(
		broker.answer(key, { cancelled: false, answers: [{ question: "选择范围？", answers: ["late-answer"] }] }),
	).toBe(false);
	remove();
	tools.set(2, projectQuestion);
	await first.send(input("no presenter"));
	expect(calls[2]).toContain("User declined to answer");
	expect(calls[2]).not.toContain("late-answer");
}, 30000);

async function planWindow(label: string) {
	const fixture = await projectWindow("edit", label);
	external.productContext = 0;
	const broker = getDesktopPlanReviewBroker();
	const submitted: string[] = [];
	const detach = broker.setPresenter({
		present(request) {
			submitted.push(request.plan);
		},
		resolved() {},
	});
	onTestFinished(() => {
		external.productContext = 1;
		broker.cancelAll();
		detach();
	});
	const first = await fixture.open();
	const id = first.sessionId;
	await first.runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" });
	async function pending(plan: string) {
		await expect.poll(() => broker.listPending().map((r) => r.plan), { timeout: 5000 }).toEqual([plan]);
		const [item] = broker.listPending();
		expect(item.sessionId).toBe(id);
		return item.requestId;
	}
	return { ...fixture, first, id, broker, submitted, pending };
}

it("计划审批退回后仍只读，按用户编辑稿同轮执行且写文件另外审批", async () => {
	const { first, id, open, calls, tools, approvals, output, broker, submitted, pending } =
		await planWindow("plan-approve");
	const name = "exit_plan_mode";
	tools.set(1, { name, input: { plan: "draft" } });
	tools.set(2, { name, input: { plan: "revised" } });
	tools.set(3, { name: "create_project_file", input: { path: "notes/result.txt", content: "approved result" } });
	const request = input("plan then implement");
	const run = first.send(request);
	broker.respond(await pending("draft"), { decision: "revise", feedback: "keep API" });
	const next = await pending("revised");
	expect(calls[1]).toContain("keep API");
	expect(calls[1]).not.toContain("create_project_file");
	expect(approvals).toEqual([]);
	expect(await readDesktopPlanState(first.runtime, id)).toMatchObject({
		permissionMode: "plan",
		plan: { status: "pending-review" },
	});
	await expect(
		first.runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "default" }),
	).rejects.toThrow();
	broker.respond(next, { decision: "approve", plan: "edited by user" });
	await expect(run).resolves.toMatchObject({ status: "completed" });
	expect(calls[2]).toContain("edited by user");
	expect(calls[2]).not.toContain("Plan mode is active");
	expect(approvals).toHaveLength(1);
	expect(await readFile(output, "utf8")).toBe("approved result");
	await first.runtime.close();
	const reopened = await open(first.sessionPath);
	expect(await readDesktopPlanState(reopened.runtime, id)).toMatchObject({
		permissionMode: "default",
		plan: { status: "approved", content: "edited by user" },
	});
	await reopened.send(request);
	expect(submitted).toEqual(["draft", "revised"]);
	expect(calls).toHaveLength(4);
}, 30000);

it("计划审批超帧编辑稿完整到达模型，退回修改后仍然只读", async () => {
	const { first, id, tools, broker, pending, calls } = await planWindow("plan-pages");
	const plan = "核对原计划\n".repeat(9000);
	tools.set(1, { name: "exit_plan_mode", input: { plan } });
	const run = first.send(input("long plan"));
	const key = await pending(plan.trim());
	const edited = `${plan.trim()}\n保留接口`;
	broker.respond(key, { decision: "revise", plan: edited, feedback: "retry" });
	await expect(run).resolves.toMatchObject({ status: "completed" });
	const state = await readDesktopPlanState(first.runtime, id);
	expect(state.permissionMode).toBe("plan");
	expect(state.plan?.content === edited).toBe(true);
	expect(state.plan?.status).toBe("changes-requested");
	expect(calls[1].includes(JSON.stringify(edited).slice(1, -1))).toBe(true);
}, 30000);

it("计划审批期间中止回收原面板，迟到的批准不解除只读", async () => {
	const { first, id, tools, broker, pending, calls, approvals } = await planWindow("plan-abort");
	tools.set(1, { name: "exit_plan_mode", input: { plan: "pending" } });
	const run = first.send(input("cancel review"));
	const key = await pending("pending");
	await first.runtime.abort(id);
	await expect(run).resolves.toMatchObject({ status: "cancelled" });
	await expect.poll(() => broker.listPending()).toEqual([]);
	broker.respond(key, { decision: "approve" });
	expect(await readDesktopPlanState(first.runtime, id)).toMatchObject({ permissionMode: "plan" });
	await first.send(input("continue planning"));
	expect(calls[1]).toContain("Plan mode is active");
	expect(approvals).toEqual([]);
}, 30000);

it("计划模式只读，冷重开保留限制，用户关闭后恢复逐次写入审批", async () => {
	const { open, calls, approvals, tools, output } = await projectWindow("files", "plan-mode");
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	const first = await open();
	const id = first.sessionId;
	const modes: string[] = [];
	first.runtime.subscribe(id, (event) => {
		const plan = readCodingAgentPlanModeObservation(event);
		if (plan) modes.push(plan.permissionMode);
	});
	expect(await readDesktopPlanState(first.runtime, id)).toEqual({ permissionMode: "default" });
	expect(
		await first.runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" }),
	).toEqual({ permissionMode: "plan" });
	expect(modes).toContain("plan");
	await expect(new DesktopGoalController(first.runtime).start(id, "do not start")).rejects.toThrow();
	tools.set(1, { name: "read_project_file", input: { path: "notes/input.txt" } });
	const create = { name: "create_project_file", input: { path: "notes/result.txt", content: "only after approval" } };
	tools.set(2, create);
	await first.send(input("read, then propose"));
	expect(calls[0]).toContain("Plan mode is active");
	expect(calls[0]).toContain("read_project_file");
	expect(calls[0]).not.toContain("create_project_file");
	expect(calls[1]).toContain("source-material");
	expect(first.runtime.getMessages(id).at(-2)).toMatchObject({ role: "toolResult", isError: true });
	expect(approvals).toHaveLength(1);
	await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
	await first.runtime.close();
	const second = await open(first.sessionPath);
	expect(await readDesktopPlanState(second.runtime, id)).toEqual({ permissionMode: "plan" });
	await second.send(input("refine"));
	expect(calls[3]).toContain("Plan mode is active");
	await second.runtime.invokeSessionExtension(id, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "default" });
	tools.set(5, create);
	await second.send(input("now implement"));
	expect(calls[4]).not.toContain("Plan mode is active");
	expect(approvals).toHaveLength(2);
	expect(await readFile(output, "utf8")).toBe("only after approval");
}, 35000);

it("项目任务清单经原工具更新和观察，跨进程重开后可清除", async () => {
	const { open, tools, calls } = await projectWindow("text", "project-todo");
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	const first = await open();
	const id = first.sessionId;
	const updates: unknown[] = [];
	const unsubscribe = first.runtime.subscribe(id, (event) => {
		const items = readCodingAgentTodoObservation(event);
		if (items) updates.push(items);
	});
	tools.set(1, { name: "todo", input: { action: "create", items: ["collect", "verify"], description: "计划" } });
	tools.set(2, { name: "todo", input: { action: "update", id: 1, status: "done", description: "完成首项" } });
	await first.send(input("organize"));
	expect(calls[2]).toContain("collect");
	const list = [
		{ id: 1, content: "collect", status: "done" },
		{ id: 2, content: "verify", status: "pending" },
	];
	expect(updates).toContainEqual(list);
	unsubscribe();
	await first.runtime.close();
	const next = await open(first.sessionPath);
	expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_TODO_READ, undefined)).toEqual(list);
	expect(await next.runtime.invokeSessionExtension(id, CODING_AGENT_TODO_CLEAR, undefined)).toBe(true);
	await next.runtime.close();
	const final = await open(first.sessionPath);
	expect(await final.runtime.invokeSessionExtension(id, CODING_AGENT_TODO_READ, undefined)).toEqual([]);
	expect(calls).toHaveLength(3);
}, 30000);

it("动态提示需单独勾选，提供器每轮一次，成功工具只能恢复自己的工具并追加本轮指令", async () => {
	useFullToolCatalog();
	const { open, calls, approvals, tools } = await projectWindow("plugin", "effects");
	const { getDesktopCodingAgentPluginRuntimeSource } = await import("../plugins/plugin-runtime-service.js");
	const source = getDesktopCodingAgentPluginRuntimeSource();
	const previous = source.readAgentPlugins();
	const invocations: unknown[] = [];
	const executed: string[] = [];
	const pluginId = "sample";
	const activationId = "generation-one";
	const first = "sample_create",
		extra = "sample_inspect";
	const block = (label: string) => ({
		type: "addBlock" as const,
		block: {
			id: `plugin.sample.${label}`,
			type: "plugin" as const,
			source: { kind: "plugin" as const, pluginId },
			content: `private-instruction-${label}`,
			priority: 850,
			enabled: true,
		},
	});
	source.publish({
		toolContributions: [first, extra].map((name) => ({
			name,
			description: name,
			id: name,
			pluginId,
			handlerId: `handler-${name}`,
			activationId,
			scope_use: ["project"],
			parameters: { type: "object", properties: {}, additionalProperties: false },
		})),
		systemPromptProviderContributions: [{ pluginId, id: "gate", handlerId: "private-gate", activationId }],
	});
	source.setSystemPromptInvoker(async (request) => {
		invocations.push(request);
		return [block("provider"), { type: "setToolEnabled", toolName: extra, enabled: false }];
	});
	source.setToolInvoker(async (request) => {
		executed.push(request.toolName);
		expect(request.runtime.activeToolNames).toEqual([first]);
		expect(request.runtime.availableToolNames).toContain(extra);
		return {
			value: "confirmed-create",
			effects: [
				{
					type: "replaceBlock",
					blockId: "plugin.sample.provider",
					block: { ...block("provider").block, content: "replacement-only" },
				},
				block("tool"),
				{
					type: "updateBlock",
					blockId: "plugin.sample.tool",
					patch: { content: "private-instruction-tool-updated" },
				},
				{ type: "setToolEnabled", toolName: extra, enabled: true },
			],
		};
	});
	onTestFinished(() => {
		external.productContext = 1;
		external.pluginEffects = false;
		source.setToolInvoker(undefined);
		source.setSystemPromptInvoker(undefined);
		source.publish(previous);
	});
	external.productContext = 0;
	const limited = await open();
	await limited.send(input("limited"));
	expect(invocations).toEqual([]);
	await limited.runtime.close();
	external.pluginEffects = true;
	const full = await open();
	tools.set(2, { name: first, input: {} });
	tools.set(3, { name: extra, input: {} });
	const question = input("private-question");
	await full.send(question);
	expect(invocations).toMatchObject([{ providerId: "gate", conversation: { messageCount: 1, messages: [] } }]);
	expect(JSON.stringify(invocations)).not.toMatch(/private-question|systemPrompt|private-instruction/);
	const names = (n: number) => JSON.parse(calls[n]).tools.map((t: { name: string }) => t.name);
	expect(names(1)).not.toContain(extra);
	expect(names(2)).toContain(extra);
	expect(calls[1]).toContain("private-instruction-provider");
	expect(calls[1]).not.toContain("private-instruction-tool");
	expect(calls[2]).toContain("private-instruction-tool-updated");
	expect(calls[2]).toContain("replacement-only");
	expect(calls[2]).not.toContain("private-instruction-provider");
	expect(calls[2]).not.toMatch(/private-gate|generation-one/);
	expect(executed).toEqual([first]);
	expect(approvals).toHaveLength(2);
	await full.runtime.close();
	const reopened = await open(full.sessionPath);
	await reopened.send(question);
	expect(invocations).toHaveLength(1);
	await reopened.send(input("fresh"));
	expect(invocations).toHaveLength(2);
	expect(names(4)).not.toContain(extra);
	expect(calls[4]).toContain("private-instruction-provider");
	expect(calls[4]).not.toMatch(/private-instruction-tool|replacement-only/);
	expect(JSON.stringify(reopened.runtime.getFullHistory(reopened.sessionId))).not.toContain("private-instruction");
}, 45000);

it("插件声明需要会话文本时仅在独立授权和本次批准后获得活动支线", async () => {
	useFullToolCatalog();
	const { open, tools, calls, approvals } = await projectWindow("plugin", "plugin-context");
	const { getDesktopCodingAgentPluginRuntimeSource } = await import("../plugins/plugin-runtime-service.js");
	const source = getDesktopCodingAgentPluginRuntimeSource();
	const previous = source.readAgentPlugins();
	const name = "sample_lookup";
	const received: unknown[] = [];
	const inputs: unknown[] = [];
	const args = { md_intro: "**One match**" };
	source.publish({
		toolContributions: [
			{
				name,
				description: "Search",
				id: "lookup",
				pluginId: "sample",
				handlerId: "private-handler",
				activationId: "generation-one",
				scope_use: ["project"],
				parameters: { type: "object", properties: {}, additionalProperties: false },
				context: { conversation: "messages" },
				rendersCard: true,
			},
		],
	});
	source.setToolInvoker(async (request) => {
		received.push(request.conversation);
		inputs.push(request.input);
		return {
			value: { text: "matched", cards: [{ type: "sample:result", payload: { key: "private-card-only" } }] },
			effects: [],
		};
	});
	onTestFinished(() => {
		external.productContext = 1;
		source.setToolInvoker(undefined);
		source.publish(previous);
	});
	const limited = await open();
	await limited.send(input("not shared"));
	expect(calls[0]).not.toContain(name);
	await limited.runtime.close();
	external.productContext = 0;
	const full = await open();
	await full.send(input("discarded"));
	const old = full.runtime.getFullHistory(full.sessionId)[0];
	if (old.type !== "message" || !old.entryId) throw new Error("Missing original entry");
	await full.runtime.navigateForEdit(full.sessionId, old.entryId);
	expect(JSON.parse(calls[1]).tools).toContainEqual(
		expect.objectContaining({
			name,
			parameters: expect.objectContaining({
				properties: expect.objectContaining({ md_intro: expect.objectContaining({ type: "string" }) }),
			}),
		}),
	);
	tools.set(3, { name, input: args });
	const [photo] = await persistImageCache(full.sessionId, [
		{ id: "shared-reference", data: "QUJD", mimeType: "image/png" },
	]);
	await full.send({
		...input("current"),
		text: `current @${photo.path.replaceAll("\\", "/")}`,
		attachments: [{ kind: "image", path: photo.path }],
	});
	expect(approvals[0]).toContain("projectToolMessages");
	expect(approvals[0]).toContain(args.md_intro);
	expect(inputs).toEqual([{}]);
	expect(received).toHaveLength(1);
	expect(JSON.stringify(received)).toContain("current");
	expect(JSON.stringify(received)).toContain("local-image:shared-reference.png");
	expect(JSON.stringify(received)).not.toMatch(/discarded|not shared|private-handler|image-cache/);
	expect(calls[2]).not.toContain("image-cache");
	expect(calls[3]).toContain("matched");
	expect(calls[3]).not.toContain("private-card-only");
	const card = { type: "sample:result", payload: { key: "private-card-only" } };
	expect(full.runtime.getMessages(full.sessionId)).toContainEqual(
		expect.objectContaining({ role: "toolResult", details: expect.objectContaining({ cards: [card] }) }),
	);
	tools.set(5, { name, input: {} });
	await full.send(input("rejected"));
	expect(approvals).toHaveLength(2);
	await full.runtime.close();
	const restored = await open(full.sessionPath);
	expect(restored.runtime.getMessages(restored.sessionId)).toContainEqual(
		expect.objectContaining({
			role: "assistant",
			content: expect.arrayContaining([expect.objectContaining({ type: "toolCall", name, arguments: args })]),
		}),
	);
	expect(restored.runtime.getMessages(restored.sessionId)).toContainEqual(
		expect.objectContaining({ role: "toolResult", details: expect.objectContaining({ cards: [card] }) }),
	);
	await restored.send(input("again"));
	expect(calls.slice(3).some((call) => /private-card-only|image-cache/.test(call))).toBe(false);
	await restored.runtime.invokeSessionExtension(restored.sessionId, CODING_AGENT_PERMISSION_MODE_SET, {
		permissionMode: "plan",
	});
	tools.set(calls.length + 1, { name, input: {} });
	const before = calls.length;
	await restored.send(input("plan only"));
	expect(JSON.parse(calls[before]).tools.map((t: { name: string }) => t.name)).not.toContain(name);
	expect(approvals).toHaveLength(2);
	expect(received).toHaveLength(1);
}, 45000);

for (const mode of ["plugin", "mcp"] as const) {
	it(`项目窗口逐轮领取 ${mode} 工具，重开不重发，下一次拒绝不沿用批准`, async () => {
		useFullToolCatalog();
		const { open, tools, calls, approvals, cwd, resourcesPath } = await projectWindow(mode);
		const skill = join(cwd, CONFIG_DIR_NAME, "skills", "lookup");
		await mkdir(skill, { recursive: true });
		await writeFile(join(skill, "SKILL.md"), "---\nname: lookup\ndescription: Lookup\n---\nonly-this-turn");
		onTestFinished(() => {
			external.skillPrompts = [];
			vi.unstubAllGlobals();
		});
		const name = mode === "plugin" ? "sample_lookup" : "mcp_docs_lookup";
		const requests: unknown[] = [];
		const remote = mode === "mcp" ? await connectProjectMcp(cwd) : undefined;
		const { getDesktopCodingAgentPluginRuntimeSource } = await import("../plugins/plugin-runtime-service.js");
		const source = getDesktopCodingAgentPluginRuntimeSource();
		const original = source.readAgentPlugins();
		if (!remote) {
			source.publish({
				toolContributions: [
					{
						name,
						description: "Search",
						id: "lookup",
						pluginId: "sample",
						handlerId: "private-handler",
						activationId: "generation-one",
						scope_use: ["project"],
						parameters: {
							type: "object",
							properties: { query: { type: "string" } },
							required: ["query"],
							additionalProperties: false,
						},
					},
				],
			});
			source.setToolInvoker(async (request) => {
				requests.push({ input: request.input, model: request.model });
				return { value: "verified:样本", effects: [] };
			});
			onTestFinished(() => {
				source.setToolInvoker(undefined);
				source.publish(original);
			});
		}
		tools.set(1, { name, input: { query: "样本" } });
		const first = await open();
		const question = { ...input("lookup @skill:lookup"), modelKey: "local/alternate" };
		const submit = (window: typeof first) =>
			window.service.promptInteractiveSession(window.sessionId, question, cwd, ["lookup"]);
		vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: resourcesPath } }));
		external.confirm = 1;
		await expect(submit(first)).rejects.toThrow();
		expect(external.skillPrompts).toHaveLength(1);
		expect(calls).toHaveLength(0);
		expect(approvals).toHaveLength(0);
		external.confirm = 0;
		expect((await submit(first)).status).toBe("completed");
		vi.unstubAllGlobals();
		expect(JSON.parse(calls[0])).toMatchObject({ model: "alternate", max_output_tokens: 128 });
		expect(calls[0]).toContain("only-this-turn");
		if (!remote)
			expect(requests).toMatchObject([{ input: { query: "样本" }, model: { id: "alternate", maxTokens: 128 } }]);
		expect(calls[0]).toContain(name);
		expect(calls[0]).not.toMatch(/private-handler|generation-one/);
		expect(approvals[0]).toContain("样本");
		expect(calls[1]).toContain("verified:样本");
		const parent = first.runtime.getFullHistory(first.sessionId)[0];
		if (parent.type !== "message" || !parent.entryId) throw new Error("Missing tool turn");
		const fork = await first.runtime.forkSession(first.sessionId, parent.entryId);
		const activePlugins = source.readAgentPlugins();
		await first.runtime.close();
		const next = await open(first.sessionPath);
		await submit(next);
		expect(external.skillPrompts).toHaveLength(2);
		expect(calls).toHaveLength(2);
		tools.set(3, { name, input: { query: "拒绝" } });
		await next.send(input("another lookup"));
		expect(approvals[1]).toContain("拒绝");
		expect(remote?.requests ?? requests).toHaveLength(1);
		if (!remote) source.publish({ toolContributions: [] });
		await next.send(input("continue"));
		expect(calls).toHaveLength(5);
		if (!remote) expect(JSON.parse(calls[4]).tools ?? []).toEqual([]);
		expect(JSON.parse(calls[2]).model).toBe("offline");
		await next.runtime.compactSessionContext(next.sessionId, { customInstructions: "save lookup result" });
		expect(calls[5]).toContain("save lookup result");
		expect(JSON.parse(calls[5]).tools ?? []).toEqual([]);
		expect(calls.slice(2).join("")).not.toContain("only-this-turn");
		expect(JSON.stringify(next.runtime.getMessages(next.sessionId))).not.toContain("only-this-turn");
		expect(approvals).toHaveLength(2);
		await next.runtime.close();
		if (!remote) source.publish(activePlugins);
		const child = await open(fork.path);
		tools.set(7, { name, input: { query: "分支" } });
		await child.send(input("fresh lookup"));
		expect(calls[6]).toContain("verified:样本");
		expect(calls[6]).not.toMatch(/another lookup|only-this-turn|save lookup result/);
		expect(approvals[2]).toContain("分支");
		expect(remote?.requests ?? requests).toHaveLength(1);
		external.connected!.approve = true;
		tools.set(9, { name, input: { query: "样本" } });
		const approved = input("new approval");
		await child.send(approved);
		expect(approvals[3]).toContain("样本");
		expect(remote?.requests ?? requests).toHaveLength(2);
		await child.runtime.close();
		const reopened = await open(fork.path);
		await reopened.send(input("fresh lookup"));
		await reopened.send(approved);
		expect(calls).toHaveLength(10);
		expect(approvals).toHaveLength(4);
		expect(remote?.requests ?? requests).toHaveLength(2);
	}, 45000);
}

it("项目分支按切点保留计划限制和任务进度，不继承后续改动或写入许可", async () => {
	const { open, calls, tools, cwd, approvals, output } = await projectWindow("edit", "fork-plan");
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	const first = await open(undefined, "coding");
	const { runtime, service, sessionId: parent } = first;
	await runtime.invokeSessionExtension(parent, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "plan" });
	tools.set(1, { name: "todo", input: { action: "create", items: ["inspect", "verify"] } });
	await first.send(input("seed"));
	const row = runtime.getFullHistory(parent).find((item) => item.type === "message");
	if (row?.type !== "message" || !row.entryId) throw new Error("Missing branch origin");
	await first.send(input("later"));
	const original = runtime
		.getFullHistory(parent)
		.find((item) => item.type === "message" && item.message.role === "user" && item.entryId !== row.entryId);
	if (original?.type !== "message" || !original.entryId) throw new Error("Missing editable question");
	await runtime.navigateForEdit(parent, original.entryId);
	await runtime.invokeSessionExtension(parent, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "default" });
	await runtime.invokeSessionExtension(parent, CODING_AGENT_TODO_CLEAR, undefined);
	await first.send(input("later-edited"));
	await runtime.switchBranch(parent, original.entryId);
	expect(await readDesktopPlanState(runtime, parent)).toEqual({ permissionMode: "plan" });
	const { path } = await runtime.forkSession(parent, row.entryId);
	await runtime.invokeSessionExtension(parent, CODING_AGENT_PERMISSION_MODE_SET, { permissionMode: "default" });
	await runtime.invokeSessionExtension(parent, CODING_AGENT_TODO_CLEAR, undefined);
	const switchTo = (sessionPath: string) =>
		service.createSession({ ...first.config, sessionPath }, "conversation", "interactive", undefined, (id) =>
			runtime.disposeSession(id),
		);
	const child = await switchTo(path);
	expect(child.profile?.agentMode).toBe("coding");
	expect(await readDesktopPlanState(runtime, child.sessionId)).toEqual({ permissionMode: "plan" });
	expect(await runtime.invokeSessionExtension(child.sessionId, CODING_AGENT_TODO_READ, undefined)).toMatchObject([
		{ content: "inspect" },
		{ content: "verify" },
	]);
	tools.set(calls.length + 1, {
		name: "create_project_file",
		input: { path: "notes/result.txt", content: "forbidden" },
	});
	await service.promptInteractiveSession(child.sessionId, input("branch-only"), cwd);
	expect(calls.at(-1)).toContain("Plan mode is active");
	expect(calls.at(-1)).not.toContain("later");
	expect(approvals).toEqual([]);
	await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
	await switchTo(first.sessionPath);
	expect(await readDesktopPlanState(runtime, parent)).toEqual({ permissionMode: "default" });
	expect(await runtime.invokeSessionExtension(parent, CODING_AGENT_TODO_READ, undefined)).toEqual([]);
	await runtime.close();
	const cold = await open(path);
	expect(await readDesktopPlanState(cold.runtime, child.sessionId)).toEqual({ permissionMode: "plan" });
}, 45000);

it("项目分支挂接时暂停继承的活动目标，只有手动恢复才请求模型", async () => {
	const { open, calls, tools } = await projectWindow("text", "fork-goal");
	external.productContext = 0;
	onTestFinished(() => {
		external.productContext = 1;
	});
	const first = await open();
	const { runtime, sessionId: parent } = first;
	await first.send(input("seed"));
	const row = runtime.getFullHistory(parent).find((item) => item.type === "message");
	if (row?.type !== "message" || !row.entryId) throw new Error("Missing branch origin");
	const goal = await runtime.invokeSessionExtension(parent, CODING_AGENT_GOAL_CREATE, { objective: "keep progress" });
	const { path } = await runtime.forkSession(parent, row.entryId);
	const switchTo = () =>
		first.service.createSession(
			{ ...first.config, sessionPath: path },
			"conversation",
			"interactive",
			undefined,
			(id) => runtime.disposeSession(id),
		);
	await expect(switchTo()).rejects.toMatchObject({ code: "SESSION_BUSY" });
	await new DesktopGoalController(runtime).pause(parent, goal.goalId);
	const { sessionId } = await switchTo();
	const goals = new DesktopGoalController(runtime);
	expect(await goals.read(sessionId)).toMatchObject({
		goalId: goal.goalId,
		status: "paused",
		objective: "keep progress",
	});
	expect(calls).toHaveLength(1);
	tools.set(2, { name: "update_goal", input: { goal_id: goal.goalId, status: "complete" } });
	await goals.resume(sessionId, goal.goalId);
	await expect.poll(async () => (await goals.read(sessionId))?.status).toBe("complete");
	await expect.poll(() => runtime.getState(sessionId).isStreaming).toBe(false);
	const nextGoal = await runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_CREATE, { objective: "second" });
	tools.set(4, { name: "update_goal", input: { goal_id: nextGoal.goalId, status: "complete" } });
	await first.service.promptInteractiveSession(sessionId, input("finish second"), first.config.cwd);
	const last = runtime
		.getFullHistory(sessionId)
		.find((item) => item.type === "message" && item.entryId !== row.entryId && item.message.role === "user");
	if (last?.type !== "message" || !last.entryId) throw new Error("Missing branch question");
	await runtime.navigateForEdit(sessionId, last.entryId);
	expect(await goals.read(sessionId)).toMatchObject({ goalId: nextGoal.goalId, status: "paused" });
	await runtime.close();
	const original = await open(first.sessionPath);
	expect(await new DesktopGoalController(original.runtime).read(parent)).toMatchObject({ status: "paused" });
	expect(calls).toHaveLength(5);
}, 45000);

async function requestPause(...otherFlags: string[]) {
	const argv = ["pi-square.exe", "--pi-square-managed-resume", ...otherFlags];
	await Promise.all([...external.secondInstance].map((listener) => listener({}, argv)));
}

async function recoveryWindow(choose: Awaited<ReturnType<typeof projectWindow>>["choose"], sessionPath: string) {
	const project = await choose(sessionPath, true);
	if (!project) throw new Error("Missing recovery scope");
	// 只捕获本次测试自己建立的进程句柄，不按进程名或全局 PID 操作。
	let supervisor: Pick<DurableSupervisor, "current"> | undefined;
	const connect = project.connect;
	project.connect = (handlers) => {
		const group = connect(handlers);
		supervisor = group as typeof group & Pick<DurableSupervisor, "current">;
		return group;
	};
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(project);
	onTestFinished(() => runtime.close());
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing Desktop host");
	const service = new DesktopConversationService(runtime);
	return {
		runtime,
		service,
		project,
		async crash(role: "host" | "worker") {
			const slot = supervisor?.current(role);
			if (!slot) throw new Error("Missing isolated process");
			expect(slot.child.kill("SIGKILL")).toBe(true);
			await slot.exited;
		},
	};
}

function recoveryDiagnostics() {
	const records: unknown[] = [];
	const audit = channel("pi-square.runtime-node.durable");
	const listen = (record: unknown) => records.push(record);
	audit.subscribe(listen);
	onTestFinished(() => {
		audit.unsubscribe(listen);
	});
	return records;
}

it.each(["busy", "invalid"] as const)(
	"本机目录 %s 时可预览独立历史，归属恢复前不能新建或重开",
	async (reason) => {
		const { open, choose, calls, cwd } = await projectWindow("text", `directory-${reason}`);
		const first = await open();
		const { config, sessionPath, sessionId } = first;
		await first.send(input("visible-history"));
		const other = await first.service.createSession(config, "conversation", "interactive");
		await first.service.promptInteractiveSession(other.sessionId, input("other-private"), cwd);
		await first.runtime.disposeSession(sessionId);
		const marker = join(dirname(other.sessionPath), "format.json");
		if (reason === "invalid") {
			await first.runtime.close();
			await rename(marker, `${marker}.held`);
		}
		const project = await choose(sessionPath);
		if (!project) throw new Error("Missing directory project");
		const { createDesktopRuntimeComposition } = await import("./composition.js");
		const { runtime } = createDesktopRuntimeComposition(project);
		onTestFinished(() => runtime.close());
		if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing host");
		const service = new DesktopConversationService(runtime);
		const records = recoveryDiagnostics();
		await expect(
			project.listDurable(project.directory, { activeFamilyPaths: [], ownershipOnly: true }),
		).rejects.toThrow("Desktop directory read failed");
		const nativePath = await foreignSession(project.directory, cwd, "native");
		const original = await readFile(nativePath);
		const rows = await service.listSessions(cwd);
		expect(rows.map((row) => row.path)).toEqual([sessionPath]);
		await expect(runtime.renameSession(nativePath, "changed")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		await expect(runtime.deleteSession(nativePath)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		expect(await readFile(nativePath)).toEqual(original);
		expect(rows.filter((row) => row.path === sessionPath)).toMatchObject([
			{
				id: sessionId,
				firstMessage: "visible-history",
				access: { readHistory: true, resume: false, rename: false, delete: false },
			},
		]);
		expect(JSON.stringify(await runtime.readManagedPreview(sessionPath))).toContain("visible-history");
		await expect(runtime.readManagedPreview(other.sessionPath)).rejects.toThrow();
		await expect(service.createSession(config, "conversation", "interactive")).rejects.toThrow(
			"managedDirectoryReadOnly",
		);
		await expect(service.openSession(sessionPath, undefined, "interactive")).rejects.toMatchObject({
			code: "SESSION_READ_ONLY",
		});
		await expect(
			service.createSession({ ...config, sessionPath }, "conversation", "interactive"),
		).rejects.toMatchObject({
			message: expect.stringContaining("managedDirectoryReadOnly"),
			cause: expect.objectContaining({ message: "Incomplete session ownership" }),
		});
		expect(calls).toHaveLength(2);
		expect(records).toContainEqual({ version: 1, event: "directory_unavailable", reason });
		expect(records).toContainEqual({ version: 1, event: "directory_inventory", complete: false });
		expect(JSON.stringify(records)).not.toContain(other.sessionId);
		if (reason === "invalid") await rename(`${marker}.held`, marker);
		else await first.runtime.close();
		expect((await service.listSessions(cwd)).map((row) => row.id).sort()).toEqual(
			[sessionId, other.sessionId].sort(),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "directory_inventory",
				complete: true,
				durableRoots: 2,
				durableBranches: 0,
			}),
		);
		const restored = await service.createSession({ ...config, sessionPath }, "conversation", "interactive");
		await service.promptInteractiveSession(restored.sessionId, input("after-restore"), cwd);
		expect(calls).toHaveLength(3);
		expect(calls[2]).toContain("visible-history");
		expect(calls[2]).not.toContain("other-private");
	},
	45000,
);

it("停发后在模型请求中强退，恢复失败仍能查看原记录，其他会话可以继续", async () => {
	const records = recoveryDiagnostics();
	const { open, choose, held, calls, cwd } = await projectWindow("text", "unresolved-generation");
	const first = await open();
	const { config, sessionPath } = first;
	await first.send(input("committed-before-crash"));
	const other = await first.service.createSession(config, "conversation", "interactive");
	await first.runtime.close();
	const live = await recoveryWindow(choose, sessionPath);
	const current = await live.service.createSession({ ...config, sessionPath }, "conversation", "interactive");
	held.add(2);
	const result = live.service.promptInteractiveSession(current.sessionId, input("unconfirmed-model-call"), cwd).then(
		(r) => r.status,
		() => "disconnected",
	);
	await expect.poll(() => calls.length, { timeout: 8000 }).toBe(2);
	await live.crash("worker");
	expect(await result).not.toBe("completed");
	await live.runtime.close();
	const { runtime, service } = await recoveryWindow(choose, sessionPath);
	const read = () => runtime.readManagedPreview(sessionPath);
	const before = await read();
	expect(JSON.stringify(before)).toContain("committed-before-crash");
	expect(JSON.stringify(before.at(-1))).toContain("unconfirmed-model-call");
	const enter = (path: string) =>
		service.createSession({ ...config, sessionPath: path }, "conversation", "interactive");
	await expect(enter(sessionPath)).rejects.toThrow("managedRecoveryBlocked");
	expect(external.pendingOperations).toEqual([]);
	expect(await read()).toEqual(before);
	expect(calls).toHaveLength(2);
	const ok = await enter(other.sessionPath);
	await service.promptInteractiveSession(ok.sessionId, input("continue-sibling"), cwd);
	expect(calls).toHaveLength(3);
	expect(calls[2]).not.toContain("unconfirmed-model-call");
	expect(records).toContainEqual({
		version: 1,
		event: "open_blocked",
		mode: "resume",
		index: 0,
		epoch: 1,
		reason: "failed",
	});
	expect(records.at(-1)).toMatchObject({ event: "opened", mode: "resume" });
	const log = JSON.stringify(records);
	expect(log).not.toContain(first.sessionId);
	expect(log).not.toMatch(
		/unconfirmed-model-call|committed-before-crash|continue-sibling|session.sqlite|isolated|offline|project-unresolved/,
	);
}, 30000);

it.each(["worker", "host"] as const)(
	"停发模式下 %s 异常退出：原队列只在手动恢复后执行，已提交工具不重发",
	async (role) => {
		const records = recoveryDiagnostics();
		const { open, choose, calls, held, tools, output, approvals, cwd } = await projectWindow(
			"files",
			`paused-${role}`,
		);
		tools.set(1, { name: "create_project_file", input: { path: "notes/result.txt", content: "once" } });
		const first = await open();
		const { config, sessionPath, sessionId } = first;
		const created = await first.send(input("create-before-stop"));
		expect(await readFile(output, "utf8")).toBe("once");
		await first.runtime.close();
		async function recover() {
			const { runtime, service, crash } = await recoveryWindow(choose, sessionPath);
			const current = await service.createSession({ ...config, sessionPath }, "conversation", "interactive");
			expect(current.sessionId).toBe(sessionId);
			return {
				runtime,
				crash,
				send: (text: string) => service.promptInteractiveSession(sessionId, input(text), cwd),
			};
		}
		const resumed = await recover();
		held.add(3);
		const running = resumed.send("stop-here");
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(3);
		const queued = await resumed.send("pending-across-crash");
		expect(queued.status).toBe("queued");
		await resumed.runtime.abort(sessionId);
		expect((await running).status).toBe("cancelled");
		expect(resumed.runtime.getQueueState(sessionId).paused).toBe(true);
		await resumed.crash(role);
		await expect(resumed.send("stale")).rejects.toThrow();
		await resumed.runtime.close();
		const next = await recover();
		expect(records).toContainEqual({ version: 1, event: "lost", role, index: 0, epoch: 1 });
		expect(records.at(-1)).toMatchObject({ event: "opened", mode: "resume", queued: 1, paused: true });
		expect(JSON.stringify(records)).not.toMatch(/pending-across-crash|create-before-stop|notes|result.txt|stop-here/);
		expect(next.runtime.getQueueState(sessionId)).toMatchObject({
			paused: true,
			entries: [{ id: queued.queueItemId, displayText: "pending-across-crash" }],
		});
		expect((await next.send("create-before-stop")).turnId).toBe(created.turnId);
		expect(calls).toHaveLength(3);
		await next.runtime.resumeQueue(sessionId);
		await expect
			.poll(() => next.runtime.getMessages(sessionId).at(-1), { timeout: 8000 })
			.toMatchObject({ role: "assistant", content: [{ text: "result-4" }] });
		await next.send("pending-across-crash");
		expect(calls).toHaveLength(4);
		expect(calls[3]).toContain("pending-across-crash");
		expect(calls[3]).not.toContain("stale");
		expect(approvals).toHaveLength(1);
		expect(await readFile(output, "utf8")).toBe("once");
	},
	30000,
);

it.each([1, 2, 3, 99])(
	"旧记录 v%s 即使时间较晚也不出现在列表、不续问、不创建摘录",
	async (version) => {
		const { open, cwd, calls } = await projectWindow("text", `foreign-${version}`);
		const current = await open();
		const { service, config, sessionPath, sessionId } = current;
		const directory = codingAgentSessionShardPath(cwd);
		const old = join(directory, "latest.jsonl");
		await writeFile(
			old,
			JSON.stringify({
				type: "session",
				version,
				id: sessionId,
				cwd,
				timestamp: new Date(Date.now() + 5000).toISOString(),
			}),
		);
		const before = await readdir(directory);
		expect((await service.listSessions(cwd)).map((row) => row.path)).toEqual([sessionPath]);
		expect(await service.resolveSessionAccess(cwd, old)).toBeUndefined();
		await expect(service.openSession(old, undefined, "interactive")).rejects.toMatchObject({
			code: "INVALID_SESSION_PATH",
		});
		await expect(
			service.createSession({ ...config, sessionPath: old }, "conversation", "interactive"),
		).rejects.toMatchObject({ code: "INVALID_SESSION_PATH" });
		expect(await readdir(directory)).toEqual(before);
		expect(calls).toHaveLength(0);
	},
	30000,
);
it("二次启动须由原窗口确认停发，原轮继续，旧入口不能分叉或再分配身份", async () => {
	const { open, calls, cwd, partial } = await projectWindow("text", "pause-live");
	const { runtime, service, config, sessionId, sessionPath, send } = await open();
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing Desktop host");
	const select = runtime.selectManagedDesktopSession(cwd)!;
	await requestPause("--pi-square-managed-project");
	expect(external.pauseRequests).toEqual([]);
	await requestPause();
	expect(external.pauseRequests).toMatchObject([
		{ detail: `runtime.pauseCreationDetail ${JSON.stringify({ cwd })}`, defaultId: 1, cancelId: 1 },
	]);
	const seed = input("before-live-pause");
	await send(seed);
	const row = runtime.getFullHistory(sessionId)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing root entry");
	const branch = await runtime.forkSession(sessionId, row.entryId);
	partial.set(2, () => {
		throw new Error("Missing stream");
	});
	const running = send(input("in-flight"));
	try {
		await expect.poll(() => calls.length).toBe(2);
		external.pauseChoice = 0;
		await Promise.all([requestPause(), requestPause()]);
		await requestPause();
		expect(external.pauseRequests).toHaveLength(2);
		expect(runtime.getActiveTurnId(sessionId)).toBeTruthy();
		await expect(select()).rejects.toThrow("managedCreationPaused");
		await expect(service.createSession(config, "conversation", "interactive")).rejects.toThrow(
			"managedCreationPaused",
		);
	} finally {
		partial.get(2)!();
		await running;
	}
	expect(JSON.stringify(runtime.getFullHistory(sessionId))).toContain("result-2");
	await expect(runtime.forkSession(sessionId, row.entryId)).rejects.toThrow("managedCreationPaused");
	expect((await service.listSessions(cwd)).map((item) => item.path).sort()).toEqual([sessionPath, branch.path].sort());
	await runtime.disposeSession(sessionId);
	const reopened = await service.createSession({ ...config, sessionPath }, "conversation", "interactive");
	expect(reopened.forkDisabled).toBe(true);
	await service.promptInteractiveSession(sessionId, seed, cwd);
	await service.promptInteractiveSession(sessionId, input("after-pause"), cwd);
	expect(calls).toHaveLength(3);
	expect(calls[2]).toContain("result-2");
	await runtime.close();
	expect(external.secondInstance.size).toBe(0);
	const fresh = await open();
	expect(fresh.sessionId).not.toBe(sessionId);
}, 30000);

it("独立项目停发后只恢复原根与子支，拒绝换键新建和分叉，重新开放不改变旧归属", async () => {
	const { open, choose, calls, cwd } = await projectWindow("text", "resume-only");
	const first = await open(undefined, "coding");
	const { config, sessionPath, sessionId } = first;
	const original = input("before-stop");
	await first.send(original);
	const row = first.runtime.getFullHistory(sessionId)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing root entry");
	const branch = await first.runtime.forkSession(sessionId, row.entryId);
	await first.runtime.close();
	// 合成已发布但窗口模式索引未写入的崩溃窗口，不能改用当前默认值。
	await rm(resolveAgentModeStorePath(sessionPath));
	const { runtime, service, project } = await recoveryWindow(choose, sessionPath);
	const enter = (path?: string) =>
		service.createSession({ ...config, sessionPath: path }, "conversation", "interactive", undefined, (id) =>
			runtime.disposeSession(id),
		);
	const nativePath = await foreignSession(project.directory, cwd, "original-jsonl");
	const originalBytes = await readFile(nativePath);
	const before = await readdir(project.directory);
	await expect(enter()).rejects.toThrow("managedCreationPaused");
	await expect(runtime.createSession({ ...config, sessionId: project.desktopText!.families[0] })).rejects.toThrow(
		"managedCreationPaused",
	);
	expect(await readdir(project.directory)).toEqual(before);
	const root = await enter(sessionPath);
	expect(root.sessionId).toBe(sessionId);
	expect(root.profile?.agentMode).toBe("coding");
	expect(await readSessionAgentMode(sessionPath)).toBe("coding");
	expect(root).toMatchObject({ forkDisabled: true });
	await expect(runtime.forkSession(sessionId, row.entryId)).rejects.toThrow("managedCreationPaused");
	await service.promptInteractiveSession(sessionId, original, cwd);
	expect(calls).toHaveLength(1);
	const child = await enter(branch.path);
	expect(child.forkDisabled).toBe(true);
	await service.promptInteractiveSession(child.sessionId, input("during-stop"), cwd);
	expect(calls[1]).toContain("before-stop");
	const audit = recoveryDiagnostics();
	const rows = await service.listSessions(cwd);
	expect(rows.map((r) => r.id).sort()).toEqual([sessionId, child.sessionId].sort());
	expect(audit).toContainEqual(
		expect.objectContaining({
			event: "directory_inventory",
			complete: true,
			durableRoots: 1,
			durableBranches: 1,
		}),
	);
	expect(rows.some((r) => r.path === nativePath)).toBe(false);
	expect(await readFile(nativePath)).toEqual(originalBytes);
	await runtime.close();
	const resumed = await open(branch.path);
	expect(resumed.forkDisabled).toBe(true);
	expect(JSON.stringify(resumed.runtime.getFullHistory(child.sessionId))).toContain("during-stop");
	const next = await resumed.service.createSession(config, "conversation", "interactive");
	expect(next.forkDisabled).toBeUndefined();
	expect([sessionId, child.sessionId]).not.toContain(next.sessionId);
	expect(resumed.runtime.getFullHistory(next.sessionId)).toEqual([]);
	expect(calls).toHaveLength(2);
}, 30000);

it("本机文本项目从旧版本分叉，父子切换先交锁，忙碌和待发时不打断旧支", async () => {
	const { open, calls, partial, cwd } = await projectWindow("text", "fork");
	const first = await open(undefined, "coding");
	const { runtime, service, sessionId: parent } = first;
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing Desktop host");
	const [image] = await persistImageCache(parent, [{ id: "fork-image", data: "AA==", mimeType: "image/png" }]);
	const ref = { kind: "image" as const, path: image.path.replaceAll("\\", "/") };
	await first.send({ ...input("seed"), text: `original-prompt @${ref.path}`, attachments: [ref] });
	const row = runtime.getFullHistory(parent)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing parent entry");
	await first.send(input("parent-after"));
	await runtime.navigateForEdit(parent, row.entryId);
	await first.send(input("parent-alternate"));
	const { path } = await runtime.forkSession(parent, row.entryId);
	const preview = await runtime.readManagedPreview(path);
	expect(preview[0]).toMatchObject({ entryId: row.entryId, attachments: [ref] });
	expect(JSON.stringify(preview)).not.toMatch(/parent-after|parent-alternate/);
	expect(calls).toHaveLength(3);
	const retired: string[] = [];
	const switchTo = (sessionPath: string) =>
		service.createSession({ ...first.config, sessionPath }, "conversation", "interactive", undefined, async (id) => {
			await runtime.disposeSession(id);
			retired.push(id);
		});
	await expect(
		service.createSession({ ...first.config, sessionPath: path }, "conversation", "interactive"),
	).rejects.toMatchObject({ code: "SESSION_BUSY" });
	expect(runtime.getSessionPath(parent)).toBe(first.sessionPath);
	await expect(switchTo(`${path}-forged`)).rejects.toThrow();
	const child = await switchTo(path);
	expect(child.profile?.agentMode).toBe("coding");
	expect(runtime.getState(child.sessionId)).toMatchObject({
		parentSessionPath: first.sessionPath,
		parentEntryId: row.entryId,
	});
	expect(child.sessionId).not.toBe(parent);
	expect(runtime.getSessionPath(parent)).toBeUndefined();
	expect(runtime.getFullHistory(child.sessionId)[0]).toMatchObject({ entryId: row.entryId, attachments: [ref] });
	const send = (text: string) => service.promptInteractiveSession(child.sessionId, input(text), cwd);
	const receipt = await send("child-only");
	expect(calls[3]).toContain("original-prompt");
	expect(calls[3]).toContain("local-image:fork-image.png");
	expect(calls[3]).not.toMatch(/image-cache|parent-after|parent-alternate/);
	await expect(runtime.forkSession(child.sessionId, row.entryId)).rejects.toThrow();
	partial.set(5, () => {
		throw new Error("Missing stream");
	});
	const running = send("hold");
	try {
		await expect.poll(() => calls.length).toBe(5);
		const rootPreview = JSON.stringify(await runtime.readManagedPreview(first.sessionPath));
		expect(rootPreview).toContain("parent-alternate");
		expect(rootPreview).not.toMatch(/child-only|original-prompt|parent-after/);
		expect(calls).toHaveLength(5);
		expect(retired).toEqual([parent]);
		await expect(switchTo(first.sessionPath)).rejects.toMatchObject({ code: "SESSION_BUSY" });
		const queued = await send("queued");
		if (!queued.queueItemId) throw new Error("Missing queued input");
		expect(
			await runtime.requestStopAtCheckpointAsync(child.sessionId, runtime.getActiveTurnId(child.sessionId)!),
		).toBe("requested");
		partial.get(5)!();
		await running;
		await expect(switchTo(first.sessionPath)).rejects.toMatchObject({ code: "SESSION_BUSY" });
		expect(await runtime.recallQueuedMessageAsync(child.sessionId, queued.queueItemId)).toMatchObject({
			text: "queued",
		});
	} finally {
		if (runtime.getActiveTurnId(child.sessionId)) await runtime.abort(child.sessionId);
		await running;
	}
	const restored = await switchTo(first.sessionPath);
	expect(restored.sessionId).toBe(parent);
	expect(retired).toEqual([parent, child.sessionId]);
	await first.send(input("parent-return"));
	expect(calls[5]).toContain("parent-alternate");
	expect(calls[5]).not.toMatch(/child-only|original-prompt/);
	const online = await runtime.readManagedPreview(path);
	expect(JSON.stringify(online)).toContain("child-only");
	await expect(runtime.readManagedHistory(path)).rejects.toThrow(/Inactive branch/);
	await runtime.disposeSession(parent);
	expect(await runtime.readManagedPreview(path)).toEqual(online);
	expect(JSON.stringify(await runtime.readManagedHistory(path))).not.toMatch(/parent-after|parent-return/);
	const branch = (await runtime.listManagedSearchSessions(cwd)).find((item) => item.path === path);
	expect(branch).toMatchObject({
		id: child.sessionId,
		parentSessionPath: first.sessionPath,
		firstMessage: expect.stringContaining("original-prompt"),
	});
	await runtime.close();
	const cold = await open(path);
	expect(cold.sessionId).toBe(child.sessionId);
	expect(cold.runtime.getState(child.sessionId)).toMatchObject({
		parentSessionPath: first.sessionPath,
		parentEntryId: row.entryId,
	});
	expect((await cold.send(input("child-only"))).turnId).toBe(receipt.turnId);
	expect(calls).toHaveLength(6);
}, 45000);

it("普通启动需明确授权 Team，撤权后不保留工作区或回退到普通会话", async () => {
	const { selectedTeamWorkspace } = await import("../agent-teams/managed-team-project.js");
	const { open, cwd, calls } = await projectWindow("text", "team-consent");
	onTestFinished(() => {
		external.teamChoice = undefined;
	});
	external.teamChoice = false;
	const regular = await open();
	expect(() => selectedTeamWorkspace()).toThrow(/not registered/);
	await regular.runtime.close();
	external.teamChoice = true;
	const authorized = await open();
	expect(selectedTeamWorkspace()).toEqual({ kind: "project", id: cwd, cwd });
	for (const notify of external.changed) notify();
	expect(() => selectedTeamWorkspace()).toThrow(/not registered/);
	await authorized.runtime.close();
	expect(calls).toEqual([]);
}, 30000);

it("普通项目编辑历史提问并按原路径重开，切换版本后模型只见活动分支", async () => {
	const { open, calls } = await projectWindow("text");
	const first = await open();
	const id = first.sessionId;
	await first.send(input("old-branch"));
	await first.send(input("old-follow-up"));
	const question = first.runtime.getFullHistory(id)[0];
	if (question.type !== "message" || !question.entryId) throw new Error("Missing original entry");
	await expect(first.runtime.navigateForEdit(id, question.entryId)).resolves.toMatchObject({ text: "old-branch" });
	await first.send(input("new-branch"));
	expect(calls[2]).not.toContain("old-follow-up");
	await first.runtime.close();
	const next = await open(first.sessionPath);
	expect(next.sessionId).toBe(id);
	expect(JSON.stringify(next.runtime.getFullHistory(id))).not.toContain("old-follow-up");
	await next.runtime.switchBranch(id, question.entryId);
	await next.send(input("resume-original"));
	expect(calls).toHaveLength(4);
	expect(calls[3]).toContain("old-follow-up");
	expect(calls[3]).not.toContain("new-branch");
}, 30000);

it.each([false, true])(
	"项目窗口流式排队附件，撤回并指定优先后停止，重开仅继续剩余输入（强停 %s）",
	async (force) => {
		const { open, source, calls, partial, disconnected, approvals } = await projectWindow(
			"edit",
			`queue-stop-${force}`,
		);
		const first = await open();
		const { runtime, sessionId: id } = first;
		const controller = new SessionStopController(runtime);
		onTestFinished(() => controller.dispose());
		const deltas: string[] = [];
		runtime.subscribe(id, (event) => {
			if (event.channel === "assistant" && event.type === "text_delta") deltas.push(event.delta);
		});
		partial.set(1, () => {
			throw new Error("Missing stream");
		});
		const running = first.send(input("first"));
		const attachments = [{ kind: "file" as const, path: source }];
		const pending = { ...input("priority"), attachments, modelKey: "local/alternate" };
		try {
			await expect.poll(() => deltas, { timeout: 8000 }).toEqual(["result-1"]);
			const turn = runtime.getActiveTurnId(id)!;
			const a = await first.send({ ...input("discarded-draft-42"), attachments });
			const b = await first.send(pending);
			if (!a.queueItemId || !b.queueItemId) throw new Error("Missing queue receipts");
			expect(await runtime.sendQueuedMessageNow(id, b.queueItemId)).toBe("promoted");
			expect(await runtime.recallQueuedMessageAsync(id, a.queueItemId)).toMatchObject({
				text: "discarded-draft-42",
				attachments,
			});
			expect(await controller.requestStopAtCheckpoint(id, "pi:turn:999999")).toBe("stale");
			expect(await controller.requestStopAtCheckpoint(id, turn)).toBe("requested");
			expect(await controller.requestStopAtCheckpoint(id, turn)).toBe("already_requested");
			expect(runtime.getQueueState(id)).toMatchObject({
				stopRequestedTurnId: turn,
				entries: [{ id: b.queueItemId, pendingAtCheckpoint: true }],
			});
			expect(disconnected.has(1)).toBe(false);
			if (force) await controller.abort(id, turn);
			else partial.get(1)!();
			await expect(running).resolves.toMatchObject({ status: "cancelled", turnId: turn });
			await expect.poll(() => disconnected.has(1)).toBe(true);
			expect(runtime.getQueueState(id).paused).toBe(true);
		} finally {
			if (runtime.getActiveTurnId(id)) await runtime.abort(id);
			await running;
		}
		await runtime.close();
		const next = await open(first.sessionPath);
		expect(next.runtime.getMessages(id).at(-1)).toMatchObject({
			role: "assistant",
			content: [{ text: "result-1" }],
			stopReason: force ? "aborted" : "stop",
		});
		const queue = next.runtime.getQueueState(id);
		expect(queue).toMatchObject({ paused: true, entries: [{ displayText: "priority" }] });
		expect(queue.stopRequestedTurnId).toBeUndefined();
		expect(queue.entries[0].pendingAtCheckpoint).toBeUndefined();
		await next.runtime.resumeQueue(id);
		await expect
			.poll(() => next.runtime.getMessages(id).at(-1), { timeout: 8000 })
			.toMatchObject({ role: "assistant", content: [{ text: "result-2" }] });
		await next.send(pending);
		expect(calls).toHaveLength(2);
		expect(JSON.parse(calls[1]).model).toBe("alternate");
		expect(calls[1]).toContain("notes/input.txt");
		expect(calls[1]).not.toMatch(/source-material|discarded-draft-42/);
		expect(approvals).toEqual([]);
	},
	30000,
);

it("文件分支只继承已提交结果，切换后必须重新读取并逐次批准编辑", async () => {
	const { open, source, tools, calls, approvals, cwd } = await projectWindow("edit", "fork-edit");
	const first = await open(undefined, "coding");
	const read = { name: "read_project_file", input: { path: "notes/input.txt" } };
	const edit = {
		name: "edit_project_file",
		input: { path: "notes/input.txt", oldText: "source-material", newText: "child-change" },
	};
	tools.set(1, read);
	await first.send(input("inspect"));
	const parent = first.runtime.getFullHistory(first.sessionId)[0];
	if (parent.type !== "message" || !parent.entryId) throw new Error("Missing file turn");
	const fork = await first.runtime.forkSession(first.sessionId, parent.entryId);
	const child = await first.service.createSession(
		{ ...first.config, sessionPath: fork.path },
		"conversation",
		"interactive",
		undefined,
		(id) => first.runtime.disposeSession(id),
	);
	const send = (text: string) => first.service.promptInteractiveSession(child.sessionId, input(text), cwd);
	tools.set(3, edit);
	await send("edit without reading");
	expect(calls[2]).toContain("source-material");
	expect(approvals).toHaveLength(1);
	expect(await readFile(source, "utf8")).toBe("source-material");
	tools.set(5, read);
	tools.set(6, edit);
	const result = await send("read then edit");
	expect(approvals).toHaveLength(3);
	expect(approvals[2]).toContain("child-change");
	expect(await readFile(source, "utf8")).toBe("child-change");
	await first.runtime.close();
	const cold = await open(fork.path);
	expect((await cold.send(input("read then edit"))).turnId).toBe(result.turnId);
	expect(calls).toHaveLength(7);
	expect(approvals).toHaveLength(3);
}, 45000);

it("主服务客户端头不传给单独授权的第二服务", async () => {
	const { choose, cwd, clients } = await interactiveWindow("interactive-service-headers", false);
	const second = await provider(new Map(), new Map(), "second-isolated");
	const config = readModelsConfigSync();
	await writeModelsConfig({
		...config,
		providers: {
			local: { ...config.providers.local, headers: { "User-Agent": "primary-only" } },
			other: { ...config.providers.local, credentialRef: "other-fixture", baseUrl: second.model.baseUrl },
		},
	});
	refreshSharedModelRuntime();
	external.service = { allow: true, prompts: [], reads: 0 };
	onTestFinished(() => {
		external.service = undefined;
	});
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(undefined, true);
	onTestFinished(() => runtime.close());
	if (!(runtime instanceof DesktopRuntimeHost)) throw new Error("Missing interactive runtime");
	await expect(runtime.prepareInteractiveProject(cwd, () => choose(cwd))).resolves.toMatchObject({ status: "ready" });
	const service = new DesktopConversationService(runtime);
	const session = await service.createSession(
		{ cwd, scenario: "project", executionMode: "sandbox" },
		"conversation",
		"interactive",
	);
	for (const modelKey of ["local/offline", "other/offline"]) {
		const result = await service.promptInteractiveSession(session.sessionId, {
			...input(modelKey.split("/")[0]),
			modelKey,
		});
		expect(result.status).toBe("completed");
	}
	expect(clients).toEqual(["primary-only"]);
	expect(second.clients).toHaveLength(1);
	expect(second.clients[0]).not.toBe("primary-only");
}, 30000);

it("第二服务单独确认，同名模型按原键排队，冷重开不误投、拒绝和失败不降级", async () => {
	const { open, calls, held } = await projectWindow("text", "service");
	const second = await provider(new Map(), new Map([[1, "second-answer"]]), "second-isolated");
	const config = readModelsConfigSync();
	const add = async (baseUrl: string) => {
		await writeModelsConfig({
			...config,
			providers: {
				...config.providers,
				other: { ...config.providers.local, credentialRef: "other-fixture", baseUrl },
			},
		});
		refreshSharedModelRuntime();
	};
	await add(second.model.baseUrl);
	external.service = { allow: false, prompts: [], reads: 0 };
	onTestFinished(() => {
		external.service = undefined;
	});
	const request = { ...input("second"), modelKey: "other/offline" };
	const single = await open();
	expect(external.service.prompts[0]).toContain(second.model.baseUrl);
	expect(external.service.prompts[0]).toContain("other/offline");
	await expect(single.send(request)).rejects.toThrow();
	expect(external.service.reads).toBe(0);
	await single.runtime.close();
	external.service.allow = true;
	const first = await open();
	expect((await first.send(input("first"))).status).toBe("completed");
	held.add(2);
	const current = first.send(input("hold"));
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(2);
		expect((await first.send(request)).status).toBe("queued");
	} finally {
		await first.runtime.abort(first.sessionId);
	}
	await current;
	await first.runtime.close();
	expect(second.calls).toEqual([]);
	external.service.allow = false;
	await expect(open(first.sessionPath)).rejects.toThrow();
	external.service.allow = true;
	const next = await open(first.sessionPath);
	await next.runtime.resumeQueue(next.sessionId);
	await expect
		.poll(() => next.runtime.getMessages(next.sessionId).at(-1), { timeout: 8000 })
		.toMatchObject({ role: "assistant", provider: "other", content: [{ text: "second-answer" }] });
	expect(second.calls[0]).toContain("result-1");
	await next.send(request);
	expect(second.calls).toHaveLength(1);
	await next.send(input("return"));
	expect(calls[2]).toContain("second-answer");
	second.failures.add(2);
	expect((await next.send({ ...input("failure"), modelKey: request.modelKey })).status).toBe("failed");
	expect(second.calls).toHaveLength(2);
	expect(calls).toHaveLength(3);
	await next.runtime.close();
	await add(`${second.model.baseUrl}/changed`);
	await expect(open(first.sessionPath)).rejects.toThrow();
	expect(second.calls).toHaveLength(2);
}, 60000);

it("工作区按提交模型排队，重开后先读再精确编辑，审批时外部修改不被覆盖", async () => {
	const { open, source, tools, calls, approvals, held } = await projectWindow("edit");
	const first = await open();
	held.add(1);
	const running = first.send(input("hold"));
	const read = { name: "read_project_file", input: { path: "notes/input.txt" } };
	const edit = {
		name: "edit_project_file",
		input: { path: "notes/input.txt", oldText: "source-material", newText: "changed" },
	};
	const request = { ...input("change"), modelKey: "local/alternate" };
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		expect((await first.send(request)).status).toBe("queued");
	} finally {
		await first.runtime.abort(first.sessionId);
	}
	expect((await running).status).toBe("cancelled");
	await first.runtime.close();
	tools.set(2, read);
	tools.set(3, edit);
	const reopened = await open(first.sessionPath);
	await reopened.runtime.resumeQueue(reopened.sessionId);
	await expect
		.poll(() => reopened.runtime.getMessages(reopened.sessionId).at(-1), { timeout: 8000 })
		.toMatchObject({ role: "assistant", content: [{ text: "result-4" }] });
	expect(calls.map((s) => JSON.parse(s).model)).toEqual(["offline", "alternate", "alternate", "alternate"]);
	expect(approvals[1]).toContain("source-material");
	expect(approvals[1]).toContain("changed");
	expect(await readFile(source, "utf8")).toBe("changed");
	await reopened.send(request);
	expect(calls).toHaveLength(4);
	tools.set(5, read);
	tools.set(6, { ...edit, input: { ...edit.input, oldText: "changed", newText: "stale" } });
	await reopened.send(input("conflict"));
	expect(approvals).toHaveLength(4);
	expect(await readFile(source, "utf8")).toBe("outside-change");
}, 30000);

it.each(["text", "files"] as const)(
	"本机 %s 项目粘贴图片只引用缓存，历史和冷重开保留原路径",
	async (mode) => {
		const { open, source, calls, approvals } = await projectWindow(mode, `paste-${mode}`);
		const first = await open();
		const id = first.sessionId;
		const data = Buffer.from("private-cache-bytes").toString("base64");
		const paste = async (bucket: string) => {
			const [image] = await persistImageCache(bucket, [{ id: `paste-${mode}`, data, mimeType: "image/png" }]);
			return { kind: "image" as const, path: image.path.replaceAll("\\", "/") };
		};
		const draft = await paste("draft"),
			image = await paste(id);
		const attachments = [draft, ...(mode === "files" ? [{ kind: "file" as const, path: source }] : [])];
		const prompt = { ...input("draft"), text: `@"${draft.path}" describe`, attachments };
		for (const path of [
			join(state.home, "other.png"),
			join(state.home, "image-cache", "other", "x.png"),
			join(state.home, "image-cache", id, "x.txt"),
		])
			await expect(first.send({ ...prompt, attachments: [{ kind: "image", path }] })).rejects.toThrow();
		await expect(
			first.send({ ...prompt, images: [{ type: "image", data, mimeType: "image/png" }] }),
		).rejects.toThrow();
		expect(calls).toHaveLength(0);
		const receipt = await first.send(prompt);
		expect(receipt.status).toBe("completed");
		expect(calls[0]).toContain(`local-image:paste-${mode}.png`);
		expect(calls[0]).toContain("image contents are not available");
		if (mode === "text") expect(calls[0]).not.toContain("read_project_file");
		if (mode === "files") expect(calls[0]).toContain("notes/input.txt");
		const row = { type: "message", messageId: prompt.messageId, attachments };
		expect(first.runtime.getFullHistory(id)[0]).toMatchObject(row);
		await first.runtime.disposeSession(id);
		if (!(first.runtime instanceof DesktopRuntimeHost)) throw new Error("Missing Desktop history reader");
		expect((await first.runtime.readManagedPreview(first.sessionPath))[0]).toMatchObject(row);
		await first.runtime.close();
		const next = await open(first.sessionPath);
		expect(next.runtime.getFullHistory(id)[0]).toMatchObject(row);
		expect((await next.send(prompt)).turnId).toBe(receipt.turnId);
		expect((await next.send({ ...input("again"), text: `@${image.path}`, attachments: [image] })).status).toBe(
			"completed",
		);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call).not.toMatch(/image-cache|private-cache-bytes|source-material|input_image/);
			expect(call).not.toContain(data);
		}
		expect(approvals).toEqual([]);
	},
	30000,
);

it("原项目窗口选择工作区工具，附件只提供引用，逐次批准读写后冷重开不重复执行", async () => {
	const { open, source, output, tools, calls, approvals } = await projectWindow("files");
	const first = await open();
	const prompt = parsePromptRequest({ ...input("read and create"), attachments: [{ kind: "file", path: source }] });
	await expect(
		first.send({ ...prompt, attachments: [{ kind: "file", path: join(state.home, "outside.txt") }] }),
	).rejects.toThrow();
	expect(calls).toHaveLength(0);
	tools.set(1, { name: "read_project_file", input: { path: "notes/input.txt" } });
	tools.set(2, { name: "create_project_file", input: { path: "notes/result.txt", content: "workspace-output" } });
	const receipt = await first.send(prompt).catch((cause) => {
		throw new Error(`工作区请求失败：模型 ${calls.length} 次，审批 ${approvals.length} 次`, { cause });
	});
	expect(receipt.status).toBe("completed");
	expect(calls[0]).toContain("notes/input.txt");
	expect(calls[0]).not.toContain("source-material");
	expect(calls[1]).toContain("source-material");
	expect(approvals[0]).toContain("input.txt");
	expect(approvals[1]).toContain("workspace-output");
	expect(await readFile(output, "utf8")).toBe("workspace-output");
	await first.runtime.close();
	await rm(output);
	const reopened = await open(first.sessionPath);
	expect((await reopened.send(prompt)).turnId).toBe(receipt.turnId);
	expect(calls).toHaveLength(3);
	expect(approvals).toHaveLength(2);
	await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
	tools.set(4, { name: "create_project_file", input: { path: "notes/result.txt", content: "denied" } });
	await reopened.send(input("new action"));
	expect(approvals).toHaveLength(3);
	await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
}, 30000);

it("共存版项目窗口从现有目录引用 Skill，每轮独立确认且不向历史、普通文本或其他入口泄露材料", async () => {
	const { config, model, calls } = await fixture("本机技能");
	const { cwd } = config;
	const root = join(cwd, CONFIG_DIR_NAME, "skills", "review");
	const file = join(root, "SKILL.md");
	const write = (body: string, front = "") =>
		writeFile(file, `---\nname: review\ndescription: Test\n${front}---\n${body}`);
	await mkdir(root, { recursive: true });
	await write("private-material-one");
	await writeModelsConfig({
		defaultModel: "local/offline",
		providers: {
			local: {
				api: model.api,
				baseUrl: model.baseUrl,
				credentialRef: "fixture",
				useProxy: false,
				models: [
					{ id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens },
					{ id: "alternate", contextWindow: 16000, maxTokens: 128 },
					{ id: "excluded", reasoning: true, contextWindow: 16000, maxTokens: 128 },
				],
			},
		},
	});
	refreshSharedModelRuntime();
	const resourcesPath = join(state.home, "resources-skills");
	await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
	const isolated: NodeJS.Process = Object.create(process);
	Object.defineProperties(isolated, {
		platform: { value: "win32" },
		argv: { value: ["--pi-square-managed-project"] },
		execPath: { value: "C:\\test\\pi-square.exe" },
		resourcesPath: { value: resourcesPath },
	});
	external.cwd = cwd;
	external.mcp = false;
	external.confirm = 0;
	// 只同意非推理备选，拒绝清单里未被本次批准的推理模型。
	external.plainAlternates = true;
	onTestFinished(() => {
		external.plainAlternates = false;
		external.pluginPaths = [];
		external.beforeSkillConfirmation = undefined;
		external.confirm = 1;
		external.skillPrompts = [];
	});
	vi.stubGlobal("process", isolated);
	const durable = await chooseCoexistProject({ isDestroyed: () => false } as BrowserWindow).finally(() =>
		vi.unstubAllGlobals(),
	);
	const { createDesktopRuntimeComposition } = await import("./composition.js");
	const { runtime } = createDesktopRuntimeComposition(durable);
	onTestFinished(() => runtime.close());
	const service = new DesktopConversationService(runtime);
	const { sessionId } = await service.createSession(config, "conversation", "interactive");
	// 使用合成的打包资源根，避免开发态目录扫描到仓库样例；子进程仍由真实 Node 启动。
	vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: resourcesPath } }));
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});
	const catalog = await getDesktopSkillService().list(cwd);
	const selected = catalog.find((skill) => skill.name === "review")!;
	expect(selected).toMatchObject({ name: "review", source: "project" });
	const request = input(`检查 @skill:${selected.name}`);
	const alternate = { ...request, modelKey: "local/alternate" };
	await expect(
		service.promptInteractiveSession(sessionId, { ...request, modelKey: "local/excluded" }, cwd),
	).rejects.toThrow("managedModelRejected");
	const send = (messageId: string) =>
		service.promptInteractiveSession(sessionId, { ...alternate, messageId }, cwd, [selected.name]);
	await expect(
		service.promptInteractiveSession(
			sessionId,
			{ ...request, promptRef: { kind: "skill", name: selected.name } },
			cwd,
		),
	).rejects.toThrow("managedSkillRejected");
	await expect(service.promptInteractiveSession(sessionId, request, cwd, [selected.name, "other"])).rejects.toThrow(
		"managedSkillRejected",
	);
	external.confirm = 1;
	await expect(send("review-1")).rejects.toThrow();
	expect(external.skillPrompts).toHaveLength(1);
	expect(external.skillPrompts[0]).toContain(JSON.stringify(file));
	expect(external.skillPrompts[0]).toContain(model.baseUrl);
	expect(calls).toHaveLength(0);
	external.confirm = 0;
	const first = await send("review-1");
	expect(first.status).toBe("completed");
	expect(JSON.parse(calls[0])).toMatchObject({ model: "alternate", max_output_tokens: 128 });
	expect(external.skillPrompts[1]).toContain("local/alternate");
	expect(calls[0]).toContain("private-material-one");
	expect(calls[0]).toContain("Work Mode");
	expect(JSON.stringify(runtime.getMessages(sessionId))).not.toContain("private-material");
	expect((await send("review-1")).turnId).toBe(first.turnId);
	expect(external.skillPrompts).toHaveLength(2);
	external.beforeSkillConfirmation = () => write("private-material-two");
	await expect(send("review-2")).rejects.toThrow();
	external.beforeSkillConfirmation = undefined;
	expect((await send("review-2")).status).toBe("completed");
	expect(calls[1]).toContain("private-material-two");
	expect(calls[1]).not.toContain("private-material-one");
	external.pluginPaths = [root];
	await expect(send("plugin")).rejects.toThrow();
	external.pluginPaths = [];
	await write("private-material-hook", "hooks: {}\n");
	await expect(send("hook")).rejects.toThrow();
	await write("private-material-disabled");
	const managed = join(state.home, "skills", "review");
	await mkdir(managed, { recursive: true });
	await writeFile(join(managed, "SKILL.md"), "---\nname: review\ndescription: Test\n---\nprivate-material-installed");
	onTestFinished(() => rm(managed, { recursive: true, force: true }));
	await expect(send("ambiguous")).rejects.toThrow();
	const policy = join(state.home, "skill-policies.json");
	await writeFile(policy, JSON.stringify({ global: { "project:review": false } }));
	onTestFinished(() => rm(policy, { force: true }));
	await expect(send("disabled")).rejects.toThrow();
	expect(external.skillPrompts).toHaveLength(4);
	expect((await service.promptInteractiveSession(sessionId, request, cwd)).status).toBe("completed");
	expect(calls).toHaveLength(3);
	expect(JSON.parse(calls[2]).model).toBe("offline");
	expect(calls[2]).toContain(request.text);
	expect(calls[2]).not.toContain("private-material");
	const manifest = join(state.home, "skills-manifest.json");
	await writeFile(
		manifest,
		JSON.stringify({ review: { name: "review", type: "skill", source: "custom", enabled: true } }),
	);
	onTestFinished(() => rm(manifest, { force: true }));
	expect((await send("installed")).status).toBe("completed");
	expect(calls[3]).toContain("private-material-installed");
	expect(external.skillPrompts[4]).toContain(JSON.stringify(join(managed, "SKILL.md")));
	const preset = join(state.home, "system-plugins", "fixture", "agent", "skills", "design");
	await mkdir(preset, { recursive: true });
	await writeFile(join(preset, "SKILL.md"), "---\nname: design\ndescription: Design\n---\nsystem-design-material");
	const useDesign = () => service.promptInteractiveSession(sessionId, input("@skill:design"), cwd, ["design"]);
	external.pluginPaths = [preset];
	external.beforeSkillConfirmation = async () => {
		external.pluginPaths = [];
	};
	await expect(useDesign()).rejects.toThrow();
	expect(calls).toHaveLength(4);
	external.beforeSkillConfirmation = undefined;
	external.pluginPaths = [preset];
	await useDesign();
	await useDesign();
	expect(calls).toHaveLength(5);
	expect(calls[4]).toContain("system-design-material");
	expect(JSON.stringify(runtime.getMessages(sessionId))).not.toContain("system-design-material");
	external.beforeSkillConfirmation = async () => {
		for (const changed of external.changed) changed();
	};
	await expect(send("revoked")).rejects.toThrow();
	expect(calls).toHaveLength(5);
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
			argv: { value: ["--pi-square-managed-remote"] },
			execPath: { value: "C:\\test\\pi-square.exe" },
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
