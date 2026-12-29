import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeCanaryConsumerDefinitions } from "./consumer-definitions.js";
import { RUNTIME_CANARY_BATCH_PROMPT, RUNTIME_CANARY_SCHEDULER_PROMPT } from "./contracts.js";

describe("Runtime Canary consumer definitions", () => {
	it("starts Scheduler and concurrency-limited Batch consumers through their services", async () => {
		const createTask = vi.fn(async () => ({
			id: "scheduler-task",
			name: "Runtime Canary Scheduler",
			prompt: RUNTIME_CANARY_SCHEDULER_PROMPT,
			schedule: { kind: "custom" as const, cron: "0 0 1 1 *" },
			runTarget: { mode: "new-session" as const, projectCwd: "C:/runtime-canary/.pi-square/conversation" },
			enabled: false,
			createdAt: 1,
			updatedAt: 1,
			lastRunAt: null,
			lastRunStatus: null,
		}));
		const runNow = vi.fn(async () => ({ status: "accepted" as const, taskId: "scheduler-task" }));
		const createProject = vi.fn(async () => ({
			id: "batch-project",
			name: "Runtime Canary Batch",
			prompt: RUNTIME_CANARY_BATCH_PROMPT,
			concurrency: 1,
			tasks: [],
			createdAt: 1,
			updatedAt: 1,
		}));
		const startProject = vi.fn(async () => ({
			status: "accepted" as const,
			projectId: "batch-project",
			affectedTaskIds: ["batch-active", "batch-queued"],
			queuedTaskIds: ["batch-queued"],
		}));
		const [definition] = createRuntimeCanaryConsumerDefinitions({
			scheduler: { createTask, runNow },
			batch: { createProject, startProject },
			readSchedulerState: () => ({
				acceptingExecutions: true,
				shutdownStarted: false,
				activeTasks: [
					{
						taskId: "scheduler-task",
						sessionId: "scheduler-session",
						sessionPath: "C:/sessions/scheduler.pi/session.sqlite",
					},
				],
			}),
			workspace: "C:/runtime-canary",
			readBatchState: () => ({
				acceptingJobs: true,
				shutdownStarted: false,
				activeTasks: [
					{
						projectId: "batch-project",
						taskId: "batch-active",
						sessionId: "batch-session",
						sessionPath: "C:/sessions/batch.pi/session.sqlite",
					},
				],
				queuedTaskIds: ["batch-queued"],
			}),
		});

		const result = await definition.run(
			definition.validateInput({
				workspace: "C:/runtime-canary",
				modelKey: "runtime-canary/runtime-canary-model",
				batchSourceDirectories: [
					join(dirname("C:/runtime-canary"), "batch-source-one"),
					join(dirname("C:/runtime-canary"), "batch-source-two"),
				],
			}),
			{ source: "local-server" },
		);

		expect(result).toMatchObject({
			schedulerTaskId: "scheduler-task",
			schedulerSessionId: "scheduler-session",
			batchProjectId: "batch-project",
			batchActiveTaskId: "batch-active",
			batchQueuedTaskId: "batch-queued",
			batchSessionId: "batch-session",
		});
		expect(createTask).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: RUNTIME_CANARY_SCHEDULER_PROMPT,
				runTarget: { mode: "new-session", projectCwd: "C:/runtime-canary" },
			}),
		);
		expect(createProject).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: RUNTIME_CANARY_BATCH_PROMPT, executionMode: "sandbox" }),
		);
		expect(runNow).toHaveBeenCalledWith("scheduler-task");
		expect(startProject).toHaveBeenCalledWith("batch-project");
	});

	it("rejects non-isolated or repeated start input", async () => {
		const [definition] = createRuntimeCanaryConsumerDefinitions({
			scheduler: {
				createTask: vi.fn(),
				runNow: vi.fn(),
			},
			batch: {
				createProject: vi.fn(),
				startProject: vi.fn(),
			},
			readSchedulerState: () => ({ activeTasks: [] }),
			workspace: "C:/runtime-canary",
			readBatchState: () => ({ activeTasks: [], queuedTaskIds: [] }),
		});

		await expect(
			definition.run(
				{ workspace: "foreign", modelKey: "local/model", batchSourceDirectories: ["a", "b"] },
				{ source: "local-server" },
			),
		).rejects.toThrow("Unexpected Canary project");
		expect(() => definition.validateInput({ workspace: "C:/runtime-canary" })).toThrowError(
			"runtime-canary.consumers.start input is invalid",
		);
	});
});
