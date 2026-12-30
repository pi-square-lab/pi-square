import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import type { BrowserWindow } from "electron";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { coexistAutomation } from "../../agent-runtime/coexist-automation.js";
import { chooseCoexistBatch } from "../../agent-runtime/coexist-batch.js";
import { DesktopRuntimeHost } from "../../agent-runtime/desktop-runtime-host.js";
import { entries } from "../../agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../../agent-runtime/managed-project.js";
import { getBatchTaskExecutorState, shutdownBatchTaskExecutor } from "../../batch-tasks/batch-task-executor.js";
import { BatchTaskService } from "../../batch-tasks/batch-task-service.js";
import * as conversations from "../../conversations/desktop-conversation-service.js";
import { SchedulerService } from "../../scheduler/scheduler-service.js";
import { getSchedulerTaskExecutorState, shutdownSchedulerTaskExecutor } from "../../scheduler/task-executor.js";
import { createRuntimeCanaryConsumerDefinitions } from "./consumer-definitions.js";
import {
	RUNTIME_CANARY_BATCH_NAME,
	RUNTIME_CANARY_BATCH_PROMPT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
} from "./contracts.js";
import { startRuntimeCanaryProvider } from "./provider.js";
import { type RuntimeCanaryDebugInvoker, runRuntimeCanaryConsumers } from "./runner.js";

// Scheduler 的任务存储在模块装载时绑定产品根，先隔离再导入宿主。
const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "canary-tasks-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", path.join(home, "agent"));
	return {
		home,
		allow: "",
		approvals: [] as string[],
		config: {
			workspacePath: "",
			projects: [] as { path: string }[],
			archivedProjects: [],
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			experimental: { agentSkills: false },
		},
	};
});
vi.mock("electron", () => ({
	app: { getPath: () => state.home, getAppPath: () => state.home, getVersion: () => "1.0.0" },
	BrowserWindow: { getAllWindows: () => [] },
	dialog: {
		showMessageBox: async (_window: BrowserWindow, { message }: { message: string }) => {
			state.approvals.push(message);
			return { response: state.allow === message ? 0 : 1, checkboxChecked: false };
		},
	},
}));
vi.mock("../../ipc/fs.js", () => ({
	allowProjectRoot: (path: string) => expect(path).toBe(state.config.workspacePath),
	readDesktopConfig: async () => state.config,
	updateDesktopConfig: async (change: (config: typeof state.config) => typeof state.config) =>
		Object.assign(state.config, change(state.config)),
}));
vi.mock("../../config/desktop-config-store.js", async (load) => ({
	...(await load<object>()),
	readConfigSync: () => state.config,
	readDesktopConfig: async () => state.config,
}));
vi.mock("../../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../i18n/index.js", () => ({ mainT: (key: string) => key, getAppLanguage: () => "zh" }));
vi.mock("../../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession: vi.fn(),
	stopMonitoringRuntimeSession: vi.fn(),
	recordAutomationRunStarted: vi.fn(),
	recordAutomationTaskCreated: vi.fn(),
	recordBatchProjectCreated: vi.fn(),
	recordBatchRunStarted: vi.fn(),
}));
vi.mock("../../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: async (mode: string) => {
		expect(mode).toBe("sandbox");
	},
}));
vi.mock("../../ipc/scheduler.js", () => ({ emitTaskEvent: vi.fn() }));
vi.mock("../../notifications/index.js", () => ({ recordSessionAttention: vi.fn() }));
vi.mock("../../webhook/index.js", () => ({
	getWebhookManager() {
		throw new Error("Unexpected webhook");
	},
}));
vi.mock("@pi-square/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));

afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(state.home, { recursive: true, force: true, maxRetries: 3 });
});

it("runs the prepared plan through separately authorized Scheduler and Batch workers without starting the queued task on exit", async () => {
	const provider = await startRuntimeCanaryProvider(await mkdtemp(join(entries, "canary-services-")));
	onTestFinished(() => provider.close());
	const { workspace, modelKey, providerBaseUrl, requestLogPath } = provider.fixture;
	state.config.workspacePath = workspace;
	state.config.projects.push({ path: workspace });
	const directory = codingAgentSessionShardPath(workspace);
	await mkdir(directory, { recursive: true });
	const model = {
		provider: RUNTIME_CANARY_MODEL_PROVIDER,
		id: RUNTIME_CANARY_MODEL_ID,
		api: "openai-responses" as const,
		baseUrl: providerBaseUrl,
		name: "Desktop Process Canary Model",
		input: ["text" as const],
		reasoning: false,
		contextWindow: 8000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const window = { isDestroyed: () => false } as BrowserWindow;
	const automation = new AbortController(),
		batch = new AbortController();
	const authority = (grant: AbortController) => ({
		entries,
		model,
		subject: "isolated",
		signal: grant.signal,
		resolveCredential: async () => "runtime-canary-key",
		useProxy: false,
		verify: () => grant.signal.throwIfAborted(),
	});
	const permission = coexistAutomation(
		window,
		workspace,
		modelKey,
		providerBaseUrl,
		automation.signal,
		authority(automation).verify,
	);
	const durable = createManagedDesktopProject({
		entries,
		directory,
		model,
		automation: permission.authorize,
		executionMode: "sandbox",
		useProxy: false,
		resolveCredential: authority(automation).resolveCredential,
		desktopText: { verify: authority(automation).verify, confirmCancellation: async () => false },
		scope: { cwd: workspace, agentId: "coding-agent", family: "canary", subject: "isolated", revision: "v1" },
		leases: new Map([["canary", automation.signal]]),
		interactiveTextFamilies: new Set(["canary"]),
	});
	const runtime = new DesktopRuntimeHost({
		durable,
		decoratePromptRequest: async (_, input) => input,
		sessionBackend: {
			async createAssembly() {
				throw new Error("Unexpected execution fallback");
			},
		},
	});
	const service = new conversations.DesktopConversationService(runtime);
	const getter = vi.spyOn(conversations, "getDesktopConversationService").mockReturnValue(service);
	onTestFinished(async () => {
		try {
			await Promise.all([shutdownSchedulerTaskExecutor(), shutdownBatchTaskExecutor()]);
		} finally {
			getter.mockRestore();
			automation.abort();
			batch.abort();
			await runtime.close();
		}
	});
	await durable.prepareDirectory(true);
	const scheduler = new SchedulerService({
		getRuntime: () => runtime,
		syncTask: vi.fn(),
		unscheduleTask: vi.fn(),
		isKnownProject: async (cwd) => cwd === workspace,
		sameProjectPath: (a, b) => a === b,
		conversationCwd: workspace,
	});
	const setup = new BatchTaskService(() => {
		throw new Error("No Batch permission during preparation");
	});
	const host = (flag: string, service = setup): RuntimeCanaryDebugInvoker => {
		const [definition] = createRuntimeCanaryConsumerDefinitions(
			{
				workspace,
				scheduler,
				batch: service,
				readSchedulerState: getSchedulerTaskExecutorState,
				readBatchState: getBatchTaskExecutorState,
			},
			[`--pi-square-managed-${flag}`],
		);
		return async (id, input) => {
			expect(id).toBe(definition.id);
			try {
				return await definition.run(definition.validateInput(input), { source: "local-server" });
			} catch (cause) {
				const [task] = await scheduler.listTasks();
				const [result] = task ? await scheduler.getHistory(task.id) : [];
				throw new Error(`Canary phase ${flag} failed (scheduler: ${result?.error ?? result?.status})`, { cause });
			}
		};
	};
	const result = await runRuntimeCanaryConsumers(
		host("knowledge"),
		{
			workspace,
			modelKey,
			conversation: { id: "interactive", path: "interactive.pi/session.sqlite" },
		},
		async (phase) => {
			if (phase === "conversation") {
				state.allow = "runtime.automationConfirm";
				return host("automation");
			}
			if (phase === "scheduler") {
				await shutdownSchedulerTaskExecutor();
				await runtime.close();
				automation.abort();
				const root = join(workspace, RUNTIME_CANARY_BATCH_NAME);
				await expect(chooseCoexistBatch(window, root, authority(batch))).resolves.toBeUndefined();
				state.allow = "runtime.batchConfirm";
				const choice = await chooseCoexistBatch(window, root, authority(batch));
				if (!choice) throw new Error("Batch choice denied");
				return host("batch", new BatchTaskService(choice.route));
			}
			await shutdownBatchTaskExecutor();
			batch.abort();
			return host("knowledge");
		},
		async (prompt) => {
			await expect.poll(() => readFile(requestLogPath, "utf8"), { timeout: 10000 }).toContain(prompt);
		},
	);
	const { consumers } = result;
	expect(await scheduler.getTask(consumers.schedulerTaskId)).toMatchObject({
		prompt: RUNTIME_CANARY_SCHEDULER_PROMPT,
		enabled: false,
		runTarget: { mode: "new-session", projectCwd: workspace },
	});
	expect(await scheduler.getHistory(consumers.schedulerTaskId)).toMatchObject([
		{ status: "aborted", sessionId: consumers.schedulerSessionId },
	]);
	const project = await setup.getProject(consumers.batchProjectId);
	expect(project).toMatchObject({
		prompt: RUNTIME_CANARY_BATCH_PROMPT,
		concurrency: 1,
		executionMode: "sandbox",
		notifyEnabled: false,
	});
	expect(project.tasks.map((task) => task.sourcePath)).toEqual(provider.fixture.batchSourceDirectories);
	expect(project.tasks).toMatchObject([
		{ id: consumers.batchActiveTaskId, sessionPath: consumers.batchSessionPath, status: "paused" },
		{ id: consumers.batchQueuedTaskId, status: "pending", sessionId: undefined },
	]);
	expect(state.approvals).toEqual(["runtime.automationConfirm", "runtime.batchConfirm", "runtime.batchConfirm"]);
	const requests = (await readFile(requestLogPath, "utf8")).trim().split("\n");
	expect(requests).toHaveLength(2);
	expect(requests[0]).toContain(RUNTIME_CANARY_SCHEDULER_PROMPT);
	expect(requests[1]).toContain(RUNTIME_CANARY_BATCH_PROMPT);
}, 60000);
