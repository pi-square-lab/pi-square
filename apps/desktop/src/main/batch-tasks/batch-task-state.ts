import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fromPortablePiSquarePath, toPortablePiSquarePath } from "@pi-square/action-rpc";
import type { SessionExecutionMode } from "@pi-square/runtime-core";
import { atomicWriteJSONAsync } from "@pi-square/toolkit/atomic-write";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";
import { getAppLogger } from "../logger.js";
import { batchMetadataFile } from "./batch-session-path.js";
import { discoverBatchProjects } from "./batch-task-storage";

const log = getAppLogger("batch-state");

export type BatchTaskStatus = "pending" | "running" | "completed" | "failed" | "paused";

export interface BatchTaskState {
	taskId: string;
	status: BatchTaskStatus;
	sessionId?: string;
	sessionPath?: string;
	executionMode?: SessionExecutionMode;
	error?: string;
	/** 模型正常停机后验收失败，不存在可无文本继续的 Pi runFailure。 */
	failureKind?: "artifact-missing";
	startedAt?: number;
	completedAt?: number;
	lastModified: number;
}

export type ProjectTaskStates = Record<string, BatchTaskState>;

// ─── Per-project cache ───

const cachedStates = new Map<string, ProjectTaskStates>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const saves = new Map<string, Promise<void>>();

// 原子写回执丢失时，专属目录仍可能包含活跃写者或未决操作。仅做保护，不据此推断可重开。
export async function hasBatchTaskRoot(projectDir: string, taskId: string): Promise<boolean> {
	// 只探测受管族允许的单段 ID，不把历史任务标识当作路径解析。
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(taskId)) return true;
	return (await inspectSessionPath(join(projectDir, ".pi-square", "sessions", taskId), "directory")) !== "missing";
}

export async function loadProjectTaskStates(projectDir: string): Promise<ProjectTaskStates> {
	const cached = cachedStates.get(projectDir);
	if (cached) return cached;

	const states: ProjectTaskStates = {};
	const { file, exists } = await batchMetadataFile(projectDir, "task-states.json");
	if (exists) {
		const parsed = JSON.parse(await readFile(file, "utf-8")) as ProjectTaskStates;
		for (const [taskId, state] of Object.entries(parsed)) {
			states[taskId] = state.sessionPath
				? { ...state, sessionPath: fromPortablePiSquarePath(state.sessionPath) }
				: state;
		}
	}
	// 并发首次读取不能用较晚返回的旧快照覆盖已经修改的缓存。
	const current = cachedStates.get(projectDir);
	if (current) return current;
	cachedStates.set(projectDir, states);
	return states;
}

async function saveProjectTaskStates(projectDir: string, states: ProjectTaskStates): Promise<void> {
	// 立即提交也包含所有普通任务的待保存变更，取消尚未触发的重复写。
	clearTimeout(saveTimers.get(projectDir));
	saveTimers.delete(projectDir);
	const encoded: ProjectTaskStates = {};
	for (const [taskId, state] of Object.entries(states)) {
		encoded[taskId] = state.sessionPath
			? { ...state, sessionPath: toPortablePiSquarePath(state.sessionPath) }
			: state;
	}
	// 同项目每次替换严格串行；前一次失败仍由原调用者观察，不能卡住后续提交。
	const write = async () => {
		const { file } = await batchMetadataFile(projectDir, "task-states.json");
		if (typeof (await inspectSessionPath(projectDir, "directory")) === "string")
			throw new Error("Missing batch project");
		await atomicWriteJSONAsync(file, encoded);
	};
	const pending = (saves.get(projectDir) ?? Promise.resolve()).then(write, write);
	saves.set(projectDir, pending);
	try {
		await pending;
	} finally {
		if (saves.get(projectDir) === pending) saves.delete(projectDir);
	}
}

function scheduleFlush(projectDir: string): void {
	if (saveTimers.has(projectDir)) return;
	const timer = setTimeout(async () => {
		saveTimers.delete(projectDir);
		const states = cachedStates.get(projectDir);
		if (states) {
			try {
				await saveProjectTaskStates(projectDir, states);
			} catch (error) {
				log.error(`Failed to persist batch state for ${projectDir}`, error);
			}
		}
	}, 50);
	saveTimers.set(projectDir, timer);
}

export async function getTaskState(projectDir: string, taskId: string): Promise<BatchTaskState | undefined> {
	const states = await loadProjectTaskStates(projectDir);
	return states[taskId];
}

export async function saveTaskState(projectDir: string, taskId: string, state: BatchTaskState): Promise<void> {
	const states = await loadProjectTaskStates(projectDir);
	states[taskId] = state;
	// 受管族一旦创建就占用固定 ID。派发和暂停等回执不能早于可重开的身份落盘。
	if (state.sessionId || state.sessionPath) return saveProjectTaskStates(projectDir, states);
	log.debug(`State scheduled to save: project=${projectDir}, task=${taskId}, status=${state.status}`);
	scheduleFlush(projectDir);
}

export async function deleteTaskState(projectDir: string, taskId: string): Promise<void> {
	const states = await loadProjectTaskStates(projectDir);
	delete states[taskId];
	scheduleFlush(projectDir);
}

export async function clearAllTaskStates(projectDir: string): Promise<void> {
	cachedStates.set(projectDir, {});
	scheduleFlush(projectDir);
}

export async function updateTaskState(
	projectDir: string,
	taskId: string,
	patch: Partial<BatchTaskState>,
): Promise<void> {
	const states = await loadProjectTaskStates(projectDir);
	if (states[taskId]) {
		states[taskId] = {
			...states[taskId],
			...patch,
			lastModified: Date.now(),
		};
		scheduleFlush(projectDir);
	}
}

export async function recoverRunningTasks(): Promise<void> {
	log.info(`recoverRunningTasks: checking for stale running tasks`);
	const projectDirs = await discoverBatchProjects();
	let modified = false;

	for (const projectDir of projectDirs) {
		let states: ProjectTaskStates;
		try {
			states = await loadProjectTaskStates(projectDir);
		} catch (error) {
			log.error("Cannot recover batch project state", error);
			continue;
		}
		let projectModified = false;

		for (const taskId of Object.keys(states)) {
			const state = states[taskId];
			if (state.status === "running") {
				log.warn(`Recovering stale task ${taskId} (project ${projectDir})`);
				state.status = "failed";
				state.error = "应用异常退出";
				state.completedAt = Date.now();
				state.lastModified = Date.now();
				projectModified = true;
				modified = true;
			}
		}

		if (projectModified) {
			await saveProjectTaskStates(projectDir, states);
		}
	}

	if (modified) {
		log.info(`Stale tasks recovered and saved`);
	} else {
		log.info(`No stale running tasks found`);
	}
}
