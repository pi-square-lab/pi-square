import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTask } from "../../shared/automation.js";

const stored = vi.hoisted(() => ({ tasks: [] as ScheduledTask[] }));

vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordAutomationTaskCreated: vi.fn() }));
vi.mock("./task-executor.js", () => ({
	abortTask: vi.fn(),
	AutomationAlreadyRunningError: class extends Error {},
	executeTask: vi.fn(),
	isTaskRunning: () => false,
}));
vi.mock("./task-storage.js", () => ({
	deleteRecordsBySessionPaths: vi.fn(async () => []),
	deleteTaskRecords: vi.fn(),
	generateId: () => "task-1",
	loadAutomationSessionLinks: vi.fn(async () => []),
	loadRecords: vi.fn(async () => []),
	loadTasks: async () => stored.tasks,
	mutateTasks: async <T>(mutate: (tasks: ScheduledTask[]) => T) => mutate(stored.tasks),
}));

import { SchedulerService } from "./scheduler-service.js";

function service() {
	return new SchedulerService({
		getRuntime: vi.fn(),
		syncTask: vi.fn(),
		unscheduleTask: vi.fn(),
		isKnownProject: async () => true,
		sameProjectPath: (a, b) => a === b,
		conversationCwd: "C:/home/.pi-square/conversation",
	});
}

describe("SchedulerService", () => {
	beforeEach(() => {
		stored.tasks = [];
	});

	it("puts automations without a project into the default conversation", async () => {
		const task = await service().createTask({
			name: "Daily",
			prompt: "Summarize",
			schedule: { kind: "daily", hour: 9, minute: 0 },
			runTarget: { mode: "same-session", sessionPath: null },
			enabled: true,
		});

		expect(task.runTarget).toEqual({
			mode: "same-session",
			projectCwd: "C:/home/.pi-square/conversation",
			sessionPath: null,
		});
	});

	it("用表单的间隔计划新建和修改任务，不保存越界或不完整配置", async () => {
		const scheduler = service();
		const schedule = { kind: "interval" as const, everyMinutes: 45, startAt: 1700000000000 };
		const task = await scheduler.createTask({
			name: "汇总",
			prompt: "摘要",
			enabled: true,
			runTarget: { mode: "new-session" },
			schedule,
		});
		expect((await scheduler.getTask(task.id)).schedule).toEqual(schedule);
		const weekly = { ...schedule, everyMinutes: 10080 };
		await scheduler.updateTask(task.id, { schedule: weekly });
		for (const invalid of [
			{ everyMinutes: 0 },
			{ everyMinutes: 1.5 },
			{ everyMinutes: 10081 },
			{ startAt: NaN },
			{ startAt: Number.MAX_VALUE },
			{ extra: true },
		]) {
			await expect(scheduler.updateTask(task.id, { schedule: { ...schedule, ...invalid } })).rejects.toMatchObject({
				code: "SCHEDULER_SCHEDULE_INVALID",
			});
		}
		expect((await scheduler.getTask(task.id)).schedule).toEqual(weekly);
	});

	it("clears a suspension once the target changes and keeps explicit projects as given", async () => {
		stored.tasks = [
			{
				id: "task-1",
				name: "Daily",
				prompt: "Summarize",
				schedule: { kind: "daily", hour: 9, minute: 0 },
				runTarget: { mode: "new-session", projectCwd: "C:/gone" },
				enabled: false,
				suspendedReason: "project-removed",
				createdAt: 1,
				updatedAt: 1,
				lastRunAt: null,
				lastRunStatus: null,
			},
		];

		const task = await service().updateTask("task-1", { runTarget: { mode: "new-session", projectCwd: "C:/repo" } });

		expect(task.runTarget).toEqual({ mode: "new-session", projectCwd: "C:/repo" });
		expect(task.suspendedReason).toBeUndefined();
	});
});
