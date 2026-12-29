import { existsSync } from "node:fs";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fromPortablePiSquarePath, getPiSquareHomePath, toPortablePiSquarePath } from "@pi-square/action-rpc";
import { atomicWriteFileAsync } from "@pi-square/toolkit/atomic-write";
import type { AutomationSessionLink, ScheduledTask, TaskExecutionRecord } from "../../shared/automation.js";

export type { ScheduledTask, TaskExecutionRecord } from "../../shared/automation.js";

const CONFIG_DIR = getPiSquareHomePath();
const TASKS_FILE = join(CONFIG_DIR, "automations.json");
const RECORDS_DIR = join(CONFIG_DIR, "task-records");
const SCHEDULER_STATE_FILE = join(CONFIG_DIR, "automation-scheduler-state.json");

const STORE_VERSION = 2;

interface AutomationStoreFile {
	version: number;
	tasks: ScheduledTask[];
}

function decodeTaskPaths(task: ScheduledTask): ScheduledTask {
	const runTarget =
		task.runTarget.mode === "same-session"
			? {
					...task.runTarget,
					projectCwd: fromPortablePiSquarePath(task.runTarget.projectCwd),
					sessionPath: task.runTarget.sessionPath ? fromPortablePiSquarePath(task.runTarget.sessionPath) : null,
				}
			: {
					...task.runTarget,
					projectCwd: fromPortablePiSquarePath(task.runTarget.projectCwd),
				};
	return { ...task, runTarget };
}

function encodeTaskPaths(task: ScheduledTask): ScheduledTask {
	const runTarget =
		task.runTarget.mode === "same-session"
			? {
					...task.runTarget,
					projectCwd: toPortablePiSquarePath(task.runTarget.projectCwd),
					sessionPath: task.runTarget.sessionPath ? toPortablePiSquarePath(task.runTarget.sessionPath) : null,
				}
			: {
					...task.runTarget,
					projectCwd: toPortablePiSquarePath(task.runTarget.projectCwd),
				};
	return { ...task, runTarget };
}

function decodeRecordPaths(record: TaskExecutionRecord): TaskExecutionRecord {
	return record.sessionPath ? { ...record, sessionPath: fromPortablePiSquarePath(record.sessionPath) } : record;
}

function encodeRecordPaths(record: TaskExecutionRecord): TaskExecutionRecord {
	return record.sessionPath ? { ...record, sessionPath: toPortablePiSquarePath(record.sessionPath) } : record;
}

export async function loadTasks(): Promise<ScheduledTask[]> {
	let data: string;
	try {
		data = await readFile(TASKS_FILE, "utf-8");
	} catch (error) {
		// 临时读取故障不能被视为空列表，否则下一次编辑会覆盖已发布的全部任务。
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	try {
		const parsed = JSON.parse(data) as AutomationStoreFile;
		return Array.isArray(parsed.tasks) ? parsed.tasks.map(decodeTaskPaths) : [];
	} catch {
		// 实在无法解析：备份损坏文件后返回空，至少不让原始数据被后续写入覆盖。
		await rename(TASKS_FILE, `${TASKS_FILE}.corrupt-${Date.now()}`).catch(() => {});
		return [];
	}
}

// 串行化任务文件写入：执行收尾、编辑、暂停等可能并发改同一文件。
let mutationChain: Promise<void> = Promise.resolve();

async function saveTasks(tasks: readonly ScheduledTask[]): Promise<void> {
	await atomicWriteFileAsync(
		TASKS_FILE,
		JSON.stringify({ version: STORE_VERSION, tasks: tasks.map(encodeTaskPaths) }, null, 2),
	);
}

export async function mutateTasks<T>(mutate: (tasks: ScheduledTask[]) => T | Promise<T>): Promise<T> {
	let result!: T;
	const run = async (): Promise<void> => {
		const tasks = await loadTasks();
		result = await mutate(tasks);
		await saveTasks(tasks);
	};
	mutationChain = mutationChain.then(run, run);
	await mutationChain;
	return result;
}

export async function updateTask(
	taskId: string,
	update: (task: ScheduledTask) => ScheduledTask,
): Promise<ScheduledTask | undefined> {
	return await mutateTasks((tasks) => {
		const index = tasks.findIndex((candidate) => candidate.id === taskId);
		if (index < 0) return undefined;
		tasks[index] = update(tasks[index]);
		return tasks[index];
	});
}

export async function updateTaskLastRun(taskId: string, status: "success" | "failed"): Promise<void> {
	await updateTask(taskId, (task) => ({ ...task, lastRunAt: Date.now(), lastRunStatus: status }));
}

// ── 执行记录：每条一个 jsonl，首行是元数据 ──────────────────────────────

interface StoredRecord {
	readonly record: TaskExecutionRecord;
	readonly file: string;
}

function getTaskRecordsDir(taskId: string): string {
	return join(RECORDS_DIR, taskId);
}

function getRecordFilePath(record: Pick<TaskExecutionRecord, "taskId" | "id">): string {
	return join(getTaskRecordsDir(record.taskId), `${record.id}.jsonl`);
}

async function loadStoredRecords(taskId: string): Promise<StoredRecord[]> {
	const taskDir = getTaskRecordsDir(taskId);
	if (!existsSync(taskDir)) return [];
	const stored: StoredRecord[] = [];
	try {
		for (const file of await readdir(taskDir)) {
			if (!file.endsWith(".jsonl")) continue;
			const filePath = join(taskDir, file);
			try {
				const firstLine = (await readFile(filePath, "utf-8")).split("\n", 1)[0];
				if (firstLine) {
					stored.push({ record: decodeRecordPaths(JSON.parse(firstLine) as TaskExecutionRecord), file: filePath });
				}
			} catch {
				// skip malformed files
			}
		}
	} catch {
		return [];
	}
	return stored.sort((a, b) => b.record.startedAt - a.record.startedAt);
}

export async function loadRecords(taskId: string): Promise<TaskExecutionRecord[]> {
	return (await loadStoredRecords(taskId)).map(({ record }) => record);
}

/** 新建或覆盖一条记录（按 record.id 定位文件）。 */
export async function writeRecord(record: TaskExecutionRecord): Promise<void> {
	// 终态替换可能遇到 Windows 短暂占用。只重试原子改名，不重新执行已结束的任务。
	await atomicWriteFileAsync(getRecordFilePath(record), `${JSON.stringify(encodeRecordPaths(record))}\n`);
}

export async function deleteTaskRecords(taskId: string): Promise<void> {
	await rm(getTaskRecordsDir(taskId), { recursive: true, force: true });
}

async function listRecordTaskIds(): Promise<string[]> {
	if (!existsSync(RECORDS_DIR)) return [];
	try {
		return (await readdir(RECORDS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {
		return [];
	}
}

/**
 * 按 sessionPath 删除对应的执行记录（会话被删除时调用），
 * 保证执行历史里不残留指向已删除会话的条目。返回受影响的 taskId 列表。
 */
export async function deleteRecordsBySessionPaths(isDeleted: (sessionPath: string) => boolean): Promise<string[]> {
	const affected = new Set<string>();
	for (const taskId of await listRecordTaskIds()) {
		for (const { record, file } of await loadStoredRecords(taskId)) {
			if (record.sessionPath && isDeleted(record.sessionPath)) {
				await rm(file, { force: true });
				affected.add(taskId);
			}
		}
	}
	return [...affected];
}

/**
 * 会话与自动化的归属：执行记录里的会话，加上 same-session 绑定的会话。
 * 任务已删除的记录目录不再计入，那些会话回到普通会话的样子。
 */
export async function loadAutomationSessionLinks(tasks: readonly ScheduledTask[]): Promise<AutomationSessionLink[]> {
	const links = new Map<string, AutomationSessionLink>();
	for (const task of tasks) {
		const base = { taskId: task.id, taskName: task.name };
		// 「每次新建会话」产生过的会话一直归入会话组，即便任务后来改成了同一个会话。
		for (const record of await loadRecords(task.id)) {
			if (record.sessionPath && (record.mode ?? "new-session") === "new-session" && !links.has(record.sessionPath)) {
				links.set(record.sessionPath, { ...base, sessionPath: record.sessionPath, mode: "new-session" });
			}
		}
		// 只有当前绑定的会话带标记；换绑或改策略后，旧绑定会话回到普通会话。
		if (task.runTarget.mode === "same-session" && task.runTarget.sessionPath) {
			links.set(task.runTarget.sessionPath, {
				...base,
				sessionPath: task.runTarget.sessionPath,
				mode: "same-session",
			});
		}
	}
	return [...links.values()];
}

export function generateId(): string {
	return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

// ── 调度器存活心跳：用于推算应用未运行期间错过的触发 ────────────────────

export interface SchedulerState {
	readonly aliveAt: number;
}

export async function readSchedulerState(): Promise<SchedulerState | undefined> {
	try {
		const state = JSON.parse(await readFile(SCHEDULER_STATE_FILE, "utf-8")) as SchedulerState;
		return typeof state.aliveAt === "number" ? state : undefined;
	} catch {
		return undefined;
	}
}

export async function writeSchedulerState(state: SchedulerState): Promise<void> {
	await atomicWriteFileAsync(SCHEDULER_STATE_FILE, JSON.stringify(state));
}
