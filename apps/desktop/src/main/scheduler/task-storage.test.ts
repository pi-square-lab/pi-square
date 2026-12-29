import type * as SyncFs from "node:fs";
import type * as Fs from "node:fs/promises";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskExecutionRecord } from "../../shared/automation.js";

const disk = vi.hoisted(() => ({
	home: "",
	retired: "",
	accesses: [] as string[],
	refusal: undefined as string | undefined,
	unreadable: false,
}));
vi.mock("node:fs", async (load) => {
	const fs = await load<typeof SyncFs>();
	return {
		...fs,
		existsSync(path: SyncFs.PathLike) {
			if (path === disk.retired) disk.accesses.push("exists");
			return fs.existsSync(path);
		},
	};
});
vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof Fs>();
	return {
		...fs,
		async readFile(...args: Parameters<typeof Fs.readFile>) {
			if (args[0] === disk.retired) disk.accesses.push("read");
			if (disk.unreadable && args[0] === join(disk.home, "automations.json"))
				throw Object.assign(new Error("EIO: read"), { code: "EIO" });
			return fs.readFile(...args);
		},
		async rename(from: string, to: string) {
			if (from === disk.retired || to === disk.retired) disk.accesses.push("rename");
			if (disk.refusal) {
				const code = disk.refusal;
				disk.refusal = undefined;
				throw Object.assign(new Error(`${code}: rename`), { code });
			}
			await fs.rename(from, to);
		},
	};
});
vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordAutomationTaskCreated: vi.fn() }));
vi.mock("../ipc/fs.js", () => ({
	get DEFAULT_CONVERSATION_CWD() {
		return join(disk.home, "conversation");
	},
	readDesktopConfig: async () => ({ projects: [] }),
}));
vi.mock("../conversations/session-paths.js", () => ({
	isConversationCwd: (cwd: string) => cwd === join(disk.home, "conversation"),
}));
vi.mock("./scheduler.js", () => ({ syncTaskSchedule: vi.fn(), unscheduleTaskInCron: vi.fn() }));
vi.mock("./task-executor.js", () => ({ isTaskRunning: () => false }));

beforeEach(async () => {
	vi.resetModules();
	disk.home = await mkdtemp(join(import.meta.dirname, ".records-"));
	vi.stubEnv("PI_SQUARE_HOME", disk.home);
	const { getPiSquareHomePath } = await import("@pi-square/action-rpc");
	expect(getPiSquareHomePath()).toBe(disk.home);
	disk.retired = join(disk.home, "scheduled-tasks.json");
	disk.refusal = undefined;
	disk.unreadable = false;
	disk.accesses.length = 0;
});
afterEach(async () => {
	vi.unstubAllEnvs();
	if (disk.home) await rm(disk.home, { recursive: true, force: true });
});

async function service() {
	const { createDesktopSchedulerDependencies } = await import("./desktop-scheduler-wiring.js");
	const { SchedulerService } = await import("./scheduler-service.js");
	return new SchedulerService(createDesktopSchedulerDependencies(vi.fn()));
}

const input = {
	name: "Daily",
	prompt: "Summarize",
	schedule: { kind: "daily", hour: 9, minute: 0 },
	runTarget: { mode: "same-session", sessionPath: null },
	enabled: true,
} as const;

it("启动、创建、暂停、重开及删除任务均不探测、读取或改名旧产品任务", async () => {
	const legacy = JSON.stringify([{ id: "legacy", name: "Old", prompt: "Old", cron: "0 9 * * *", enabled: true }]);
	await writeFile(disk.retired, legacy);
	const scheduler = await service();
	const initial = await scheduler.listTasks();
	expect(disk.accesses).toEqual([]);
	expect(initial).toEqual([]);
	expect(await readdir(disk.home)).not.toContain("automations.json");
	const task = await scheduler.createTask(input);
	expect(task.runTarget.projectCwd).toBe(join(disk.home, "conversation"));
	const paused = await scheduler.setEnabled(task.id, false);
	vi.resetModules();
	const reopened = await service();
	expect(await reopened.listTasks()).toEqual([paused]);
	await reopened.deleteTask(task.id);
	expect(await reopened.listTasks()).toEqual([]);
	expect(disk.accesses).toEqual([]);
	expect(await readFile(disk.retired, "utf8")).toBe(legacy);
	expect(await readdir(disk.home)).not.toContain("scheduled-tasks.json.v1.bak");
});

it("绑定会话时不能用现存旧文件通过校验，也不能先探测它", async () => {
	const scheduler = await service();
	disk.retired = join(disk.home, "other.conversation.jsonl");
	await writeFile(disk.retired, "retired");
	await expect(
		scheduler.createTask({ ...input, runTarget: { mode: "same-session", sessionPath: disk.retired } }),
	).rejects.toMatchObject({ code: "SCHEDULER_SESSION_INVALID" });
	expect(disk.accesses).toEqual([]);
	expect(await scheduler.listTasks()).toEqual([]);
});

it("任务收尾遇到 Windows 占用只重试写入，不丢并发的暂停操作", async () => {
	const scheduler = await service();
	const task = await scheduler.createTask(input);
	const { updateTaskLastRun } = await import("./task-storage.js");
	disk.refusal = "EPERM";
	const results = await Promise.allSettled([
		updateTaskLastRun(task.id, "success"),
		scheduler.setEnabled(task.id, false),
	]);
	expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
	expect(disk.refusal).toBeUndefined();
	expect(await scheduler.getTask(task.id)).toMatchObject({ enabled: false, lastRunStatus: "success" });
});

it("写入失败保留已发布任务，无临时文件、虚假事件或后续写入阻塞", async () => {
	const scheduler = await service();
	const task = await scheduler.createTask(input);
	const files = await readdir(disk.home);
	let changes = 0;
	scheduler.onTasksChanged(() => changes++);
	disk.refusal = "ENOSPC";
	await expect(scheduler.setEnabled(task.id, false)).rejects.toMatchObject({ code: "ENOSPC" });
	expect(await readdir(disk.home)).toEqual(files);
	expect(await scheduler.listTasks()).toEqual([task]);
	expect(changes).toBe(0);
	await scheduler.setEnabled(task.id, false);
	expect((await scheduler.getTask(task.id)).enabled).toBe(false);
	expect(changes).toBe(1);
});

it("读取任务失败时不能当作空列表覆盖原文件", async () => {
	const scheduler = await service();
	const task = await scheduler.createTask(input);
	disk.unreadable = true;
	await expect(scheduler.createTask(input)).rejects.toMatchObject({ code: "EIO" });
	disk.unreadable = false;
	expect(await scheduler.listTasks()).toEqual([task]);
});

it("心跳替换遇到短暂占用可恢复，不可恢复错误不会覆盖最后一次成功心跳", async () => {
	const { readSchedulerState, writeSchedulerState } = await import("./task-storage.js");
	await writeSchedulerState({ aliveAt: 1 });
	disk.refusal = "EPERM";
	await writeSchedulerState({ aliveAt: 2 });
	disk.refusal = "ENOSPC";
	await expect(writeSchedulerState({ aliveAt: 3 })).rejects.toMatchObject({ code: "ENOSPC" });
	expect(await readSchedulerState()).toEqual({ aliveAt: 2 });
});

it.each(["EPERM", "ENOSPC"])("替换运行记录时遇到 %s，读取者只能看到已发布的完整状态", async (code) => {
	const { writeRecord, loadRecords } = await import("./task-storage.js");
	const running: TaskExecutionRecord = {
		id: "run",
		taskId: code,
		startedAt: 1,
		completedAt: null,
		status: "running",
		prompt: "report",
		responsePreview: "",
	};
	await writeRecord(running);
	expect(await loadRecords(code)).toEqual([running]);
	const aborted = { ...running, status: "aborted" as const, completedAt: 2 };
	disk.refusal = code;
	if (code === "EPERM") await writeRecord(aborted);
	else await expect(writeRecord(aborted)).rejects.toMatchObject({ code });
	expect(disk.refusal).toBeUndefined();
	expect(await loadRecords(code)).toEqual([code === "EPERM" ? aborted : running]);
	expect(await readdir(join(disk.home, "task-records", code))).toEqual(["run.jsonl"]);
});
