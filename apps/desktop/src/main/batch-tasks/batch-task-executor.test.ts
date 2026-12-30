import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PromptRequest } from "@pi-square/runtime-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { type BatchTaskState, saveTaskState } from "./batch-task-state.js";
import type { BatchProject, BatchTask } from "./batch-task-storage.js";

vi.mock("../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession: vi.fn(),
	recordBatchRunStarted: vi.fn(),
}));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../ipc/fs.js", () => ({ readDesktopConfig: async () => ({ defaultExecutionMode: "sandbox" }) }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../sandbox/capability.js", () => ({ assertSandboxAvailableForMode: async () => {} }));
vi.mock("../webhook/index.js", () => ({ getWebhookManager: vi.fn() }));

import {
	type BatchTaskEvent,
	enqueueResumeAfterFailure,
	enqueueResumeTask,
	enqueueRunTask,
	getBatchTaskExecutorState,
	getExecutingTaskIds,
	getQueuedTaskIds,
	shutdownBatchTaskExecutor,
	subscribeBatchTaskEvents,
} from "./batch-task-executor.js";

describe("batch RuntimeHost consumer", () => {
	const directories: string[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
	});

	async function fixture(status: BatchTask["status"] = "pending") {
		const base = await mkdtemp(join(import.meta.dirname, ".batch-run-"));
		directories.push(base);
		vi.stubEnv("PI_SQUARE_HOME", join(base, "home"));
		const root = join(base, "project");
		const id = "batch-task-one";
		const sessionDir = join(root, ".pi-square", "sessions", id);
		const family = join(sessionDir, `${"a".repeat(64)}.pi`);
		const path = join(family, "session.sqlite");
		const task: BatchTask = {
			id,
			name: "input",
			cwd: join(root, "input"),
			sourcePath: join(base, "input"),
			status,
			...(status !== "pending" && { sessionId: id, sessionPath: path }),
			createdAt: 1,
			updatedAt: 1,
		};
		const project: BatchProject = {
			id: root,
			name: "Batch Project",
			prompt: "Run the batch task",
			modelKey: "test/provider-model",
			concurrency: 1,
			executionMode: "sandbox",
			skill: { type: "skill", name: "batch-skill" },
			tasks: [task],
			createdAt: 1,
			updatedAt: 1,
		};
		await mkdir(task.cwd, { recursive: true });
		await mkdir(task.sourcePath);
		await mkdir(sessionDir, { recursive: true });
		if (status !== "pending") {
			await mkdir(family);
			await writeFile(path, "fixture");
		}
		const saveBinding = () =>
			saveTaskState(root, id, {
				taskId: id,
				status,
				sessionId: task.sessionId,
				sessionPath: task.sessionPath,
				lastModified: 1,
			});
		if (status !== "pending") await saveBinding();
		const snapshot = () =>
			(
				JSON.parse(readFileSync(join(root, ".pi-square", "task-states.json"), "utf-8")) as Record<
					string,
					BatchTaskState
				>
			)[id];
		const statuses: string[] = [];
		onTestFinished(
			subscribeBatchTaskEvents((event) => {
				if (
					event.projectId === root &&
					event.taskId === id &&
					["task.started", "task.completed", "task.paused"].includes(event.type)
				)
					statuses.push(snapshot().status);
			}),
		);
		let notify: (event: { type: string; turnId: string }) => void = () => {};
		const effects = { opened: false, deliveries: [] as unknown[], titles: [] as string[], claimed: [] as string[] };
		const host = {
			resolveBatchDirectory: vi.fn(() => sessionDir),
			assertManagedBatchSelection: vi.fn(),
			resolveManagedSession: vi.fn(async () => ({
				id,
				familyId: id,
				familyPath: path,
				path,
				cwd: task.cwd,
				bound: true,
			})),
			resolveSessionAccess: vi.fn(async () => ({ resume: true })),
			createSession: vi.fn(async () => {
				effects.opened = true;
				return { sessionId: id };
			}),
			getSessionPath: vi.fn(() => path),
			getMessages: () => [{ role: "assistant", stopReason: "stop" }],
			promptWhenAvailable: vi.fn(async (session: string, request: PromptRequest, signal: AbortSignal) => {
				effects.deliveries.push({ session, request, signal });
				return { status: "completed", turnId: "turn" };
			}),
			prompt: async () => {
				effects.deliveries.push("unmanaged");
			},
			retry: async (session: string) => {
				effects.deliveries.push({ session, retry: true });
				notify({ type: "conversation.turn.started", turnId: "retry" });
				notify({ type: "conversation.turn.completed", turnId: "retry" });
			},
			subscribe: vi.fn((_id: string, listener: typeof notify) => {
				notify = listener;
				return vi.fn();
			}),
			readManagedBatchOutputs: (_session: string, turn: string) => {
				effects.claimed.push(turn);
				return new Set<string>();
			},
			renameSessionById: vi.fn(async (_session: string, title: string) => {
				effects.titles.push(title);
			}),
			disposeSession: vi.fn(),
			abort: vi.fn(async () => {}),
		};
		return {
			project,
			task,
			host,
			runtime: host as unknown as DesktopRuntimeHost,
			path,
			sessionDir,
			statuses,
			effects,
			saveBinding,
			snapshot,
		};
	}

	it("creates and finalizes a managed session without disposing the borrowed batch host", async () => {
		const { project, task, host, runtime, sessionDir, effects, statuses } = await fixture();
		const rename = deferred<void>();
		host.renameSessionById.mockReturnValueOnce(rename.promise);
		const result = settled(task);
		enqueueRunTask(project, task, runtime);
		await vi.waitFor(() => expect(host.renameSessionById).toHaveBeenCalledOnce());
		expect(effects.deliveries).toEqual([]);
		rename.resolve();
		await expect(result).resolves.toMatchObject({ type: "task.completed" });
		expect(host.createSession).toHaveBeenCalledWith({
			cwd: task.cwd,
			sessionDir,
			agent: {
				id: "coding-agent",
				sessionConfiguration: {
					scenario: "batch",
					agentMode: "work",
					systemPromptAddon: expect.stringContaining("## 批量任务上下文"),
					enableBackgroundTasks: false,
				},
			},
			executionMode: "sandbox",
			env: { TMPDIR: join(task.cwd, ".tmp"), TEMP: join(task.cwd, ".tmp"), TMP: join(task.cwd, ".tmp") },
		});
		expect(effects.deliveries).toEqual([
			{
				session: task.id,
				request: {
					text: project.prompt,
					modelKey: project.modelKey,
					promptRef: { kind: "skill", name: "batch-skill" },
				},
				signal: expect.any(AbortSignal),
			},
		]);
		expect(host.assertManagedBatchSelection).toHaveBeenCalledWith(
			task.id,
			task.sourcePath,
			project.modelKey,
			"batch-skill",
		);
		expect(host.renameSessionById).toHaveBeenCalledWith(task.id, `${project.name}: ${task.name}`);
		expect(statuses).toEqual(["running", "completed"]);
		expect(getExecutingTaskIds()).not.toContain(task.id);
		expect(host.disposeSession).not.toHaveBeenCalled();
	});

	it.each(["paused", "failed"] as const)("reopens the verified %s session before delivery", async (status) => {
		const { project, task, host, runtime, path, effects, statuses, snapshot } = await fixture(status);
		const result = settled(task);
		if (status === "paused") enqueueResumeTask(project, task, runtime, "Continue the paused task");
		else enqueueResumeAfterFailure(project, task, runtime);
		await expect(result).resolves.toMatchObject({ type: "task.completed" });
		expect(host.createSession).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: task.id, sessionPath: path }),
		);
		expect(effects.deliveries).toEqual([
			status === "paused"
				? {
						session: task.id,
						request: { text: "Continue the paused task", modelKey: project.modelKey },
						signal: expect.any(AbortSignal),
					}
				: { session: task.id, retry: true },
		]);
		expect(effects.claimed).toEqual([status === "paused" ? "turn" : "retry"]);
		expect(statuses).toEqual(["running", "completed"]);
		expect(snapshot()).toMatchObject({ sessionId: task.id, sessionPath: path, status: "completed" });
	});

	it.each(["legacy", "missing", "outside", "family", "revoked", "unknown", "resident"])(
		"refuses %s bindings without sending to a resident session with the same ID",
		async (kind) => {
			const { project, task, host, runtime, path, saveBinding, effects } = await fixture(
				kind === "missing" ? "failed" : "paused",
			);
			if (kind === "legacy") task.sessionPath = join(project.id, "legacy.JSONL");
			if (kind === "missing") task.sessionPath = undefined;
			if (kind === "outside") task.sessionPath = join(project.id, "TengenData", "session.sqlite");
			if (kind === "unknown") task.sessionPath = join(project.id, "unknown.db");
			if (kind === "family")
				host.resolveManagedSession.mockResolvedValueOnce({
					id: task.id,
					familyId: "other",
					familyPath: path,
					path,
					cwd: task.cwd,
					bound: true,
				});
			if (kind === "revoked") host.resolveSessionAccess.mockResolvedValueOnce({ resume: false });
			if (kind === "resident") task.sessionId = "other-session";
			await saveBinding();
			const result = settled(task);
			if (kind === "missing") enqueueResumeAfterFailure(project, task, runtime);
			else enqueueResumeTask(project, task, runtime);
			await expect(result).resolves.toMatchObject({ type: "task.failed" });
			if (kind !== "family" && kind !== "revoked") expect(host.resolveManagedSession).not.toHaveBeenCalled();
			expect(effects.opened).toBe(false);
			expect(effects.deliveries).toEqual([]);
		},
	);

	it.each(["unbound", "unknown", "wrong-id", "unsafe-source"])(
		"refuses %s new tasks before delivery",
		async (kind) => {
			const { project, task, host, runtime, effects } = await fixture();
			if (kind === "unbound") Reflect.deleteProperty(host, "resolveBatchDirectory");
			if (kind === "unknown") host.getSessionPath.mockReturnValueOnce(join(project.id, "unknown.db"));
			if (kind === "wrong-id") host.createSession.mockResolvedValueOnce({ sessionId: "other-task" });
			if (kind === "unsafe-source") task.sourcePath = join(task.sourcePath, ".tengen", "inputs");
			const result = settled(task);
			enqueueRunTask(project, task, runtime);
			await expect(result).resolves.toMatchObject({ type: "task.failed" });
			if (kind === "unbound" || kind === "unsafe-source") expect(effects.opened).toBe(false);
			expect(effects.titles).toEqual([]);
			expect(effects.deliveries).toEqual([]);
		},
	);

	it("does not overwrite the latest binding when a queued resume no longer matches", async () => {
		const { project, task, runtime, sessionDir, snapshot, effects } = await fixture("paused");
		await saveTaskState(project.id, task.id, {
			taskId: task.id,
			sessionId: task.id,
			sessionPath: join(sessionDir, `${"b".repeat(64)}.pi`, "session.sqlite"),
			status: "paused",
			lastModified: 2,
		});
		const result = settled(task);
		enqueueResumeTask(project, task, runtime);
		await expect(result).resolves.toMatchObject({ type: "task.failed" });
		expect(effects.opened).toBe(false);
		expect(snapshot()).toMatchObject({
			status: "paused",
			sessionPath: join(sessionDir, `${"b".repeat(64)}.pi`, "session.sqlite"),
			lastModified: 2,
		});
	});

	it("does not treat a queued receipt as the previous turn's success", async () => {
		const { project, task, host, runtime, effects, snapshot } = await fixture("paused");
		host.promptWhenAvailable.mockResolvedValueOnce({ status: "queued", turnId: "" });
		const result = settled(task);
		enqueueResumeTask(project, task, runtime);
		await expect(result).resolves.toMatchObject({ type: "task.failed" });
		expect(effects.claimed).toEqual([]);
		expect(snapshot().status).toBe("failed");
	});

	it("aborts active work and does not drain queued work during shutdown", async () => {
		const { project, task, host, runtime, statuses } = await fixture();
		const secondTask = { ...task, id: "batch-task-two" };
		project.tasks.push(secondTask);
		const pending = deferred<{ status: string; turnId: string }>();
		host.promptWhenAvailable.mockReturnValueOnce(pending.promise);
		host.abort.mockImplementationOnce(async () => pending.resolve({ status: "cancelled", turnId: "turn" }));
		enqueueRunTask(project, task, runtime);
		enqueueRunTask(project, secondTask, runtime);
		await vi.waitFor(() => {
			expect(getExecutingTaskIds()).toContain(task.id);
			expect(host.promptWhenAvailable).toHaveBeenCalledOnce();
		});
		expect(getQueuedTaskIds(project.id)).toEqual([secondTask.id]);
		expect(getBatchTaskExecutorState()).toMatchObject({
			acceptingJobs: true,
			shutdownStarted: false,
			activeTasks: [{ projectId: project.id, taskId: task.id, sessionId: task.id }],
			queuedTaskIds: [secondTask.id],
		});
		await Promise.all([shutdownBatchTaskExecutor(), shutdownBatchTaskExecutor()]);
		expect(host.abort).toHaveBeenCalledWith(task.id);
		expect(statuses).toEqual(["running", "paused"]);
		expect(host.createSession).toHaveBeenCalledOnce();
		expect(getExecutingTaskIds()).toEqual([]);
		expect(getQueuedTaskIds()).toEqual([]);
		expect(() => enqueueRunTask(project, secondTask, runtime)).toThrowError("Batch task executor is shutting down");
	});
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function settled(task: BatchTask): Promise<BatchTaskEvent> {
	return new Promise((resolve) => {
		const unsubscribe = subscribeBatchTaskEvents((event) => {
			if (event.taskId !== task.id || (event.type !== "task.completed" && event.type !== "task.failed")) return;
			unsubscribe();
			resolve(event);
		});
	});
}
