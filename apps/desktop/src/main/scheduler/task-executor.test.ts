import type * as Fs from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PromptRequest, RuntimeHost, RuntimeTurnPromptOutcome } from "@pi-square/runtime-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ScheduledTask, TaskExecutionRecord } from "../../shared/automation.js";
import type { ManagedAutomation } from "../agent-runtime/durable-automation.js";

const CONVERSATION_CWD = "C:/home/.pi-square/conversation";
const PROJECT_CWD = "C:/workspace/project";
let newPath: string;
let boundPath: string;

const mocks = vi.hoisted(() => ({
	createSession: vi.fn(),
	openSession: vi.fn(),
	emitTaskEvent: vi.fn(),
	activePath: undefined as string | undefined,
	probes: [] as string[],
	deliveries: [] as string[],
	attention: [] as Array<[string, string]>,
	projects: [] as Array<{ path: string }>,
	records: [] as TaskExecutionRecord[],
	updateTask: vi.fn(),
	updateTaskLastRun: vi.fn(async () => {}),
}));

vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof Fs>();
	return {
		...fs,
		lstat: (...args: Parameters<typeof Fs.lstat>) => {
			mocks.probes.push(String(args[0]));
			return fs.lstat(...args);
		},
	};
});
vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordAutomationRunStarted: vi.fn() }));
vi.mock("../conversations/desktop-conversation-service.js", () => ({
	getDesktopConversationService: () => ({ createSession: mocks.createSession, openSession: mocks.openSession }),
}));
vi.mock("../conversations/session-paths.js", () => ({
	isConversationCwd: (cwd: string) => cwd === CONVERSATION_CWD,
}));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../ipc/fs.js", () => ({
	readDesktopConfig: async () => ({ projects: mocks.projects, archivedProjects: [] }),
}));
vi.mock("../ipc/scheduler.js", () => ({ emitTaskEvent: mocks.emitTaskEvent }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
vi.mock("../models/model-settings-host.js", () => ({
	getDesktopModelSettingsService: () => ({ list: async () => ({ defaultModel: "default/model" }) }),
}));
vi.mock("../notifications/index.js", () => ({
	recordSessionAttention: (sessionPath: string, kind: string) => mocks.attention.push([sessionPath, kind]),
}));
vi.mock("../projects/project-path.js", () => ({ sameProjectPath: (a: string, b: string) => a === b }));
vi.mock("../im-host/index.js", () => ({
	getImHost: () => ({
		async deliverAutomationResult() {
			mocks.deliveries.push("Claw");
		},
	}),
}));
vi.mock("../webhook/index.js", () => ({
	getWebhookManager: () => ({
		async broadcast() {
			mocks.deliveries.push("Webhook");
			return [{ ok: true, name: "team" }];
		},
	}),
}));
vi.mock("./task-storage.js", () => ({
	generateId: () => `record-${mocks.records.length + 1}`,
	updateTask: mocks.updateTask,
	updateTaskLastRun: mocks.updateTaskLastRun,
	writeRecord: async (record: TaskExecutionRecord) => {
		mocks.records.push(record);
	},
}));

import { abortTask, executeTask, isTaskRunning, shutdownSchedulerTaskExecutor } from "./task-executor.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

interface FakeRuntimeOptions {
	readonly outcome?: RuntimeTurnPromptOutcome;
	readonly prompt?: (signal: AbortSignal) => Promise<RuntimeTurnPromptOutcome>;
	readonly deny?: boolean;
	readonly unbound?: boolean;
}

function fakeRuntime(options: FakeRuntimeOptions = {}) {
	const calls: PromptRequest[] = [];
	const releases: string[] = [];
	const runtime = {
		managedAutomationFor: () =>
			options.unbound
				? undefined
				: {
						async prepare({ recordId }: { recordId: string }, signal: AbortSignal): Promise<ManagedAutomation> {
							if (options.deny) throw new Error("runtime.automationDenied");
							return {
								family: "session-1",
								signal,
								release: () => releases.push(recordId),
								onSuccess: undefined,
								submit: (request, send) => send({ ...request, messageId: recordId }, signal),
							};
						},
					},
		resolveManagedSession: async (path: string) => (path === boundPath ? { id: "session-1" } : undefined),
		getSessionPath: () => mocks.activePath,
		async promptWhenAvailable(_id: string, input: PromptRequest, signal: AbortSignal) {
			calls.push(input);
			return options.prompt ? options.prompt(signal) : (options.outcome ?? { status: "completed", turnId: "t1" });
		},
		abort: vi.fn(),
		setExecutionMode: vi.fn(),
		invokeSessionExtensionSync: vi.fn(),
		renameSessionById: vi.fn(async () => {}),
		getFullHistory: () => [
			{ type: "message", turnId: "t1", messageId: calls[0]?.messageId, message: { role: "user", content: "run" } },
			{
				type: "message",
				turnId: "t1",
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "all done" }] },
			},
			{
				type: "message",
				turnId: "other",
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "unrelated reply" }] },
			},
		],
	};
	return { runtime: runtime as unknown as RuntimeHost & typeof runtime, calls, releases };
}

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
	return {
		id: "task-1",
		name: "Daily report",
		prompt: "Summarize today",
		schedule: { kind: "daily", hour: 9, minute: 0 },
		runTarget: { mode: "new-session", projectCwd: PROJECT_CWD },
		enabled: true,
		createdAt: 1,
		updatedAt: 1,
		lastRunAt: null,
		lastRunStatus: null,
		...overrides,
	};
}

function taskWithNotifications() {
	return task({ notifyClaw: true, notification: { webhookIds: ["team"], when: "always", template: "{{reply}}" } });
}

function session(sessionPath: string, cwd = PROJECT_CWD) {
	mocks.activePath = sessionPath;
	return { sessionId: "session-1", sessionPath, cwd, listCwd: cwd, source: "automation" };
}

describe("automation task executor", () => {
	beforeEach(async () => {
		const root = await mkdtemp(join(import.meta.dirname, ".task-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		newPath = join(root, "session.sqlite");
		boundPath = join(root, "bound.sqlite");
		await writeFile(boundPath, "fixture");
		vi.clearAllMocks();
		mocks.records.length = 0;
		mocks.deliveries.length = 0;
		mocks.attention.length = 0;
		mocks.activePath = undefined;
		mocks.probes.length = 0;
		mocks.projects = [{ path: PROJECT_CWD }];
		mocks.createSession.mockImplementation(async ({ cwd }: { cwd: string }) => session(newPath, cwd));
		mocks.openSession.mockImplementation(async (path: string) => session(path));
		mocks.updateTask.mockImplementation(async (_id: string, update: (current: ScheduledTask) => ScheduledTask) =>
			update(task()),
		);
	});

	it.each(["manual", "schedule"] as const)("%s 没有受管绑定时拒绝，不创建、不提交、不通知", async (trigger) => {
		const { runtime, calls } = fakeRuntime({ unbound: true });
		await executeTask(taskWithNotifications(), runtime, { trigger });
		expect(mocks.records).toMatchObject([{ status: "failed", error: "runtime.automationUnsupported" }]);
		expect(mocks.createSession.mock.calls).toEqual([]);
		expect(mocks.openSession.mock.calls).toEqual([]);
		expect(calls).toEqual([]);
		expect(mocks.deliveries).toEqual([]);
	});

	it("旧会话文件在检查存在性之前拒绝，不开启会话", async () => {
		const { runtime } = fakeRuntime();
		const sessionPath = `${boundPath}.conversation.JSONL`;
		await writeFile(sessionPath, "legacy");
		await executeTask(task({ runTarget: { mode: "same-session", projectCwd: PROJECT_CWD, sessionPath } }), runtime, {
			trigger: "manual",
		});
		expect(mocks.probes).not.toContain(sessionPath);
		expect(mocks.openSession.mock.calls).toEqual([]);
		expect(mocks.records).toMatchObject([{ status: "failed", error: "runtime.automationUnsupported" }]);
	});

	it("runs a new-session automation in the chosen project as an unattended work turn", async () => {
		const { runtime, calls, releases } = fakeRuntime();
		await executeTask(task(), runtime, { trigger: "schedule" });
		expect(mocks.createSession).toHaveBeenCalledWith(
			{
				cwd: PROJECT_CWD,
				sessionId: "session-1",
				includeAgentSkills: false,
				executionMode: "sandbox",
				agentMode: "work",
				scenario: "automation",
			},
			"other",
			"automation",
		);
		expect(calls).toEqual([
			{
				messageId: "record-1",
				text: "Summarize today",
				modelKey: "default/model",
				metadata: { unattended: true, automationTaskId: "task-1" },
			},
		]);
		expect(mocks.emitTaskEvent).toHaveBeenCalledWith(
			expect.objectContaining({ type: "task.started", listCwd: PROJECT_CWD, mode: "new-session" }),
		);
		expect(mocks.records.at(-1)).toMatchObject({
			status: "success",
			sessionPath: newPath,
			responsePreview: "all done",
			mode: "new-session",
		});
		expect(mocks.deliveries).toEqual([]);
		expect(releases).toEqual(["record-1"]);
		expect(mocks.updateTaskLastRun).toHaveBeenCalledWith("task-1", "success");
		expect(mocks.attention).toEqual([]);
		expect(isTaskRunning("task-1")).toBe(false);
	});

	it("records a failed turn as failed instead of success", async () => {
		const { runtime } = fakeRuntime({
			outcome: { status: "failed", turnId: "t1", error: { message: "provider down" } } as RuntimeTurnPromptOutcome,
		});
		await executeTask(task(), runtime, { trigger: "schedule" });
		expect(mocks.records.at(-1)).toMatchObject({ status: "failed", error: "provider down" });
		expect(mocks.updateTaskLastRun).toHaveBeenCalledWith("task-1", "failed");
		expect(mocks.attention).toEqual([[newPath, "unread-result"]]);
	});

	it("passes the explicit model and reasoning to the authorized turn", async () => {
		const { runtime, calls } = fakeRuntime();
		await executeTask(
			task({ prompt: "check the diff", model: { key: "anthropic/opus", reasoning: "high" } }),
			runtime,
			{ trigger: "manual" },
		);
		expect(calls).toEqual([
			expect.objectContaining({ text: "check the diff", modelKey: "anthropic/opus", reasoning: "high" }),
		]);
	});

	it("skips a scheduled trigger while the previous run is still going", async () => {
		const started = deferred<void>();
		const finish = deferred<RuntimeTurnPromptOutcome>();
		const { runtime, calls } = fakeRuntime({
			prompt: () => {
				started.resolve();
				return finish.promise;
			},
		});
		const first = executeTask(task(), runtime, { trigger: "schedule" });
		await started.promise;
		await executeTask(task(), runtime, { trigger: "schedule" });
		await expect(executeTask(task(), runtime, { trigger: "manual" })).rejects.toThrow("already running");
		finish.resolve({ status: "completed", turnId: "t1" });
		await first;
		expect(mocks.records.filter((record) => record.status === "skipped")).toEqual([
			expect.objectContaining({ reason: "previous-running", completedAt: expect.any(Number) }),
		]);
		expect(calls).toHaveLength(1);
	});

	it("suspends instead of silently replacing a deleted bound session", async () => {
		const { runtime } = fakeRuntime();
		const onTaskChanged = vi.fn();
		await executeTask(
			task({ runTarget: { mode: "same-session", projectCwd: PROJECT_CWD, sessionPath: `${boundPath}.missing` } }),
			runtime,
			{ trigger: "schedule", onTaskChanged },
		);
		expect(mocks.createSession).not.toHaveBeenCalled();
		expect(mocks.openSession).not.toHaveBeenCalled();
		expect(onTaskChanged).toHaveBeenCalledWith(
			expect.objectContaining({ enabled: false, suspendedReason: "session-deleted" }),
		);
		expect(mocks.records.at(-1)).toMatchObject({ status: "failed", error: "automation:suspended.session-deleted" });
	});

	it("suspends when the target project left the sidebar", async () => {
		mocks.projects = [];
		const { runtime, calls } = fakeRuntime();
		const onTaskChanged = vi.fn();
		await executeTask(task(), runtime, { trigger: "schedule", onTaskChanged });
		expect(onTaskChanged).toHaveBeenCalledWith(expect.objectContaining({ suspendedReason: "project-removed" }));
		expect(calls).toEqual([]);
	});

	it("creates the same-session conversation once and binds it after it lands on disk", async () => {
		await writeFile(newPath, "fixture");
		const { runtime } = fakeRuntime();
		const onTaskChanged = vi.fn();
		const sameSessionTask = task({
			runTarget: { mode: "same-session", projectCwd: CONVERSATION_CWD, sessionPath: null },
		});
		mocks.updateTask.mockImplementation(async (_id: string, update: (current: ScheduledTask) => ScheduledTask) =>
			update(sameSessionTask),
		);
		await executeTask(sameSessionTask, runtime, { trigger: "schedule", onTaskChanged });
		expect(mocks.createSession).toHaveBeenCalledWith(
			{
				cwd: CONVERSATION_CWD,
				sessionId: "session-1",
				includeAgentSkills: false,
				executionMode: "sandbox",
				agentMode: "work",
			},
			"conversation",
			"automation",
		);
		expect(runtime.renameSessionById).toHaveBeenCalledWith("session-1", "Daily report");
		expect(onTaskChanged).toHaveBeenCalledWith(
			expect.objectContaining({ runTarget: expect.objectContaining({ sessionPath: newPath }) }),
		);
	});

	it("绑定会话只通过原受管信号提交，不改写执行与计划模式", async () => {
		const { runtime, calls } = fakeRuntime();
		await executeTask(
			task({ runTarget: { mode: "same-session", projectCwd: PROJECT_CWD, sessionPath: boundPath } }),
			runtime,
			{ trigger: "schedule" },
		);
		expect(mocks.openSession).toHaveBeenCalledWith(boundPath, "sandbox", "automation");
		expect(runtime.renameSessionById).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
		expect(runtime.setExecutionMode.mock.calls).toEqual([]);
		expect(runtime.invokeSessionExtensionSync.mock.calls).toEqual([]);
		expect(mocks.records.at(-1)).toMatchObject({ status: "success", responsePreview: "all done" });
	});

	it("存量通知配置不是外发授权，即使受管执行成功也只提交本地摘要", async () => {
		const { runtime, calls } = fakeRuntime();
		await executeTask(taskWithNotifications(), runtime, { trigger: "schedule" });
		expect(calls).toHaveLength(1);
		expect(mocks.records.at(-1)).toMatchObject({ status: "success", responsePreview: "all done" });
		expect(mocks.deliveries).toEqual([]);
	});

	it("明确拒绝后不继续派发或触发通知", async () => {
		const { runtime, calls } = fakeRuntime({ deny: true });
		await executeTask(taskWithNotifications(), runtime, { trigger: "manual" });
		expect(mocks.records).toMatchObject([{ status: "failed", error: "runtime.automationDenied" }]);
		expect(calls).toEqual([]);
		expect(mocks.deliveries).toEqual([]);
	});

	function pendingTurn() {
		const started = deferred<void>();
		const fixture = fakeRuntime({
			prompt: (signal) =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
					started.resolve();
				}),
		});
		return { ...fixture, started: started.promise };
	}

	it("取消等待中的自动化时不打断用户的在途轮次", async () => {
		const { runtime, releases, started } = pendingTurn();
		const execution = executeTask(task(), runtime, { trigger: "manual" });
		await started;
		expect(await abortTask("task-1")).toBe(true);
		await execution;
		expect(mocks.records.at(-1)?.status).toBe("aborted");
		expect(runtime.abort.mock.calls).toEqual([]);
		expect(runtime.setExecutionMode.mock.calls).toEqual([]);
		expect(runtime.invokeSessionExtensionSync.mock.calls).toEqual([]);
		expect(releases).toEqual(["record-1"]);
	});

	it("aborts active work and rejects work after shutdown", async () => {
		const { runtime, releases, started } = pendingTurn();
		const execution = executeTask(task(), runtime, { trigger: "schedule" });
		await started;
		await Promise.all([shutdownSchedulerTaskExecutor(), shutdownSchedulerTaskExecutor(), execution]);
		expect(releases).toEqual(["record-1"]);
		expect(runtime.abort.mock.calls).toEqual([]);
		expect(mocks.records.at(-1)).toMatchObject({ status: "aborted" });
		await expect(executeTask(task(), runtime, { trigger: "schedule" })).rejects.toThrow(
			"Scheduler task executor is shutting down",
		);
	});
});
