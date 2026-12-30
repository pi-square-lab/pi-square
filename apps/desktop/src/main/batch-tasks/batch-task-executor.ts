import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AssistantMessage, Message, StopReason } from "@pi-square/ai";
import { createCodingAgentRuntimeSessionSelection } from "@pi-square/coding-agent/composition";
import type { RuntimeHost, RuntimeTurnPromptOutcome, SessionExecutionMode } from "@pi-square/runtime-core";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { monitorRuntimeSession, recordBatchRunStarted } from "../app-monitor/app-monitor-service.js";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";
import { resolveExecutionMode } from "../execution-mode.js";
import { mainT } from "../i18n/index.js";
import { readDesktopConfig } from "../ipc/fs.js";
import { getAppLogger } from "../logger.js";
import { assertSandboxAvailableForMode } from "../sandbox/capability.js";
import { getWebhookManager } from "../webhook/index.js";
import { verifyArtifacts } from "./artifact-validator";
import { isBatchSource, isManagedBatchSessionPath } from "./batch-session-path.js";
import { type BatchTaskState, getTaskState, hasBatchTaskRoot, saveTaskState } from "./batch-task-state";
import type { BatchProject, BatchTask } from "./batch-task-storage";
import { DEFAULT_BATCH_TIMEOUT_MINUTES, getProject } from "./batch-task-storage";
import {
	buildProjectSummaryMessage,
	buildTaskFinishedMessage,
	isProjectFinished,
	type TaskOutcome,
} from "./notification-templates.js";

const TASK_TMP_SUBDIR = ".tmp";
const log = getAppLogger("batch-executor");

const DEFAULT_TASK_TIMEOUT_MS = DEFAULT_BATCH_TIMEOUT_MINUTES * 60 * 1000;

function resolveTaskTimeoutMs(project: BatchProject): number {
	const minutes = project.timeoutMinutes;
	if (typeof minutes === "number" && minutes > 0) {
		return Math.floor(minutes * 60 * 1000);
	}
	return DEFAULT_TASK_TIMEOUT_MS;
}

export type BatchTaskEvent =
	| {
			type: "task.started";
			projectId: string;
			taskId: string;
			sessionId: string;
			sessionPath: string | undefined;
			executionMode: SessionExecutionMode;
	  }
	| { type: "task.completed"; projectId: string; taskId: string }
	| { type: "task.failed"; projectId: string; taskId: string; error: string }
	| { type: "task.reset"; projectId: string; taskId: string }
	| { type: "task.queued"; projectId: string; taskId: string }
	| { type: "task.dequeued"; projectId: string; taskId: string }
	| {
			type: "task.paused";
			projectId: string;
			taskId: string;
			sessionId: string;
			sessionPath: string | undefined;
			executionMode: SessionExecutionMode;
	  };

interface ExecutingTask {
	projectId: string;
	taskId: string;
	cwd: string;
	artifactPatterns: string[] | undefined;
	sessionId: string;
	sessionPath: string | undefined;
	executionMode: SessionExecutionMode;
	abortController: AbortController;
	timeoutHandle: ReturnType<typeof setTimeout>;
	timeoutMs: number;
	timedOut: boolean;
	startedAt: number;
	modelKey: string | undefined;
	runtime: DesktopRuntimeHost;
	disableNotifications: boolean;
}

const executingTasks = new Map<string, ExecutingTask>();
const eventHandlers = new Set<(event: BatchTaskEvent) => void>();
// 分配调度槽到取得 Session 之间没有可中止的 Session 句柄，仍须保护任务目录和新建回执。
type ActiveJob = {
	startup?: AbortController;
	done: Promise<void>;
	stopping?: Promise<void>;
	owned?: DesktopRuntimeHost;
	closeFailed?: boolean;
	projectId: string;
};
const activeJobs = new Map<string, ActiveJob>();
let acceptingJobs = true;
let shutdownPromise: Promise<void> | undefined;

// ─── Per-project concurrency scheduler ─────────────────────────────────────
//
// 单点"运行"和批量启动共用一个调度器，保证同一项目内同时执行的任务数永远不
// 超过 project.concurrency。runningByProject 跟踪已经启动并占用 worker 槽位的
// taskId；pendingByProject 是 FIFO 等待队列。所有 run/resume 入口都经过
// enqueueJob，由调度器决定立即执行还是排队。
//
// 仅在主进程内存中维护——重启后队列丢失（pending 的任务回到"未执行"或上次
// 持久化的状态），与 recoverRunningTasks() 把 stale running 标 failed 的行为一致。

/**
 * How a resumed task continues in its existing session: with a new user prompt,
 * or by picking up after its failed reply without adding one.
 */
export type BatchTaskResume = { readonly kind: "prompt"; readonly text: string } | { readonly kind: "after-failure" };

/** 只借用已签发批次的桌面宿主；独占工厂在取得槽后创建，关闭责任随实例移交。 */
export type BatchRuntime =
	| DesktopRuntimeHost
	| {
			createDedicated(): DesktopRuntimeHost | Promise<DesktopRuntimeHost>;
			readonly preserveOnStop?: true;
			readonly disableNotifications?: true;
	  };

type PendingJob = {
	project: BatchProject;
	task: BatchTask;
	runtime: BatchRuntime;
	/**
	 * When present, this job resumes a paused or failed task: reuse the existing
	 * sessionId on the task instead of creating a new session. Absent on regular runs.
	 */
	resume?: BatchTaskResume;
};

const runningByProject = new Map<string, Set<string>>();
const pendingByProject = new Map<string, PendingJob[]>();

function getRunningSet(projectId: string): Set<string> {
	let s = runningByProject.get(projectId);
	if (!s) {
		s = new Set<string>();
		runningByProject.set(projectId, s);
	}
	return s;
}

function getPendingQueue(projectId: string): PendingJob[] {
	let q = pendingByProject.get(projectId);
	if (!q) {
		q = [];
		pendingByProject.set(projectId, q);
	}
	return q;
}

export function isTaskQueued(taskId: string): boolean {
	for (const queue of pendingByProject.values()) {
		if (queue.some((j) => j.task.id === taskId)) return true;
	}
	return false;
}

export function getQueuedTaskIds(projectId?: string): string[] {
	const ids: string[] = [];
	const queues = projectId ? [pendingByProject.get(projectId) ?? []] : pendingByProject.values();
	for (const queue of queues) {
		for (const j of queue) ids.push(j.task.id);
	}
	return ids;
}

function enqueueJob(job: PendingJob, options?: { priority?: boolean }): void {
	if (!acceptingJobs) throw new Error("Batch task executor is shutting down");
	const projectId = job.project.id;
	const running = getRunningSet(projectId);
	const queue = getPendingQueue(projectId);

	// 旧请求已退休但异步改名或通知仍占槽时，明确的新请求只能排队，不能误报已受理。
	const retiring = running.has(job.task.id);
	if (retiring && isTaskRunning(job.task.id)) {
		log.warn(`enqueueJob: task ${job.task.id} already running, skip`);
		return;
	}
	const existingIdx = queue.findIndex((j) => j.task.id === job.task.id);
	if (existingIdx >= 0) {
		// 同一任务已在队列里。如果新入队是优先（resume）就把它移到队首并替换
		// payload（取最新的 resume/project 副本），否则保持原状跳过。
		if (options?.priority) {
			queue.splice(existingIdx, 1);
			queue.unshift(job);
			log.debug(`task ${job.task.id} re-prioritized to head of queue`);
		} else {
			log.warn(`enqueueJob: task ${job.task.id} already queued, skip`);
		}
		return;
	}

	const concurrency = Math.max(1, job.project.concurrency);
	if (!retiring && running.size < concurrency) {
		running.add(job.task.id);
		launchJob(job);
	} else {
		if (options?.priority) {
			// 多个 paused 同时恢复时按 FIFO 插队首：先恢复的先在前。寻找当前
			// 队列中第一个非 priority 项的位置，把新 job 插在所有 priority 项之后。
			let insertAt = 0;
			while (insertAt < queue.length && queue[insertAt].resume !== undefined) {
				insertAt++;
			}
			queue.splice(insertAt, 0, job);
		} else {
			queue.push(job);
		}
		log.debug(
			`task ${job.task.id} queued${options?.priority ? " (priority)" : ""} (project ${projectId}, running=${running.size}/${concurrency})`,
		);
		emitBatchTaskEvent({ type: "task.queued", projectId, taskId: job.task.id });
	}
}

function launchJob(job: PendingJob): void {
	const startup = new AbortController();
	const active: ActiveJob = {
		startup,
		projectId: job.project.id,
		done: Promise.resolve().then(async () => {
			const failures: unknown[] = [];
			try {
				await runTaskInner(job, active, startup);
			} catch (error) {
				failures.push(error);
			}
			await releaseSlot(job.task.id, active, failures);
		}),
	};
	activeJobs.set(job.task.id, active);
	void active.done.catch((error) => log.error(`Batch task ${job.task.id} teardown failed`, error));
}

async function releaseSlot(taskId: string, active: ActiveJob, failures: unknown[] = []) {
	active.startup = undefined;
	// 命令返回可能早于中止回执；不能在中止仍使用业务口时先关闭 Worker。
	if (active.stopping) {
		await active.stopping.catch((error) => failures.push(error));
		active.stopping = undefined;
	}
	try {
		await active.owned?.close();
	} catch (error) {
		// 保留原句柄和槽位。任务终态不是进程退出或写锁交接的证明。
		active.closeFailed = true;
		failures.push(error);
	}
	if (!active.closeFailed) {
		activeJobs.delete(taskId);
		getRunningSet(active.projectId).delete(taskId);
		drainQueue(active.projectId);
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length) throw new AggregateError(failures, "Batch task cleanup failed");
}

function drainQueue(projectId: string): void {
	if (!acceptingJobs) return;
	const queue = getPendingQueue(projectId);
	const running = getRunningSet(projectId);
	while (queue.length > 0) {
		const next = queue[0];
		const concurrency = Math.max(1, next.project.concurrency);
		if (running.size >= concurrency || running.has(next.task.id)) break;
		queue.shift();
		running.add(next.task.id);
		launchJob(next);
	}
}

export function enqueueRunTask(project: BatchProject, task: BatchTask, runtime: BatchRuntime): void {
	enqueueJob({ project, task, runtime });
}

/**
 * Enqueue a "resume" of a paused task. Reuses the existing sessionId stored
 * on the task; sends `resumeText` as the next user prompt instead of
 * `project.prompt`. Inserted at the head of the pending queue (or run
 * immediately if a worker slot is free).
 *
 * If `resumeText` is omitted, defaults to "继续" — a generic continuation
 * cue used by the card-level "继续" overlay button.
 */
export function enqueueResumeTask(
	project: BatchProject,
	task: BatchTask,
	runtime: BatchRuntime,
	resumeText: string = "继续",
): void {
	enqueueJob({ project, task, runtime, resume: { kind: "prompt", text: resumeText } }, { priority: true });
}

/**
 * Enqueue a resume of a failed or paused task that adds no user prompt: the
 * session picks up after its failed reply (Runtime retry), through the same
 * scheduler and head-of-queue priority as a text resume.
 */
export function enqueueResumeAfterFailure(project: BatchProject, task: BatchTask, runtime: BatchRuntime): void {
	enqueueJob({ project, task, runtime, resume: { kind: "after-failure" } }, { priority: true });
}

/**
 * 从 pending 队列移除一个尚未启动的任务。返回是否命中。
 * 用于 abortTask / deleteTask / cleanTaskFilesAndState 在任务进入执行之前
 * 直接撤销排队，无需走 abort 路径。
 */
export function removeFromPending(projectId: string, taskId: string): boolean {
	const queue = getPendingQueue(projectId);
	const idx = queue.findIndex((j) => j.task.id === taskId);
	if (idx < 0) return false;
	queue.splice(idx, 1);
	emitBatchTaskEvent({ type: "task.dequeued", projectId, taskId });
	log.debug(`task ${taskId} removed from pending queue`);
	return true;
}

export function emitBatchTaskEvent(event: BatchTaskEvent): void {
	for (const handler of eventHandlers) {
		handler(event);
	}
}

/**
 * Push a task-finished webhook (and, when the project is fully done, a
 * summary message). Best-effort: failures are logged and never bubble up so a
 * misbehaving webhook can't strand a finalized batch task.
 *
 * `getProject` is re-read so the message reflects post-save state (statuses
 * for sibling tasks may have changed concurrently under parallel workers).
 */
async function maybeNotifyTaskFinished(
	projectId: string,
	taskId: string,
	outcome: TaskOutcome,
	startedAt: number | undefined,
	finishedAt: number,
	modelKey: string | undefined,
): Promise<void> {
	try {
		const project = await getProject(projectId);
		if (!project?.notifyEnabled) return;
		const task = project.tasks.find((t) => t.id === taskId);
		if (!task) return;

		const manager = getWebhookManager();
		const taskMessage = buildTaskFinishedMessage({
			project,
			task,
			outcome,
			startedAt,
			finishedAt,
			modelKey,
		});
		void manager.broadcast(taskMessage).catch((err: unknown) => {
			log.warn(`notify task-finished broadcast failed: ${(err as Error).message}`);
		});

		if (isProjectFinished(project.tasks)) {
			const summary = buildProjectSummaryMessage({ project, finishedAt });
			void manager.broadcast(summary).catch((err: unknown) => {
				log.warn(`notify project-summary broadcast failed: ${(err as Error).message}`);
			});
		}
	} catch (err) {
		log.warn(`maybeNotifyTaskFinished failed: ${(err as Error).message}`);
	}
}

export function subscribeBatchTaskEvents(handler: (event: BatchTaskEvent) => void): () => void {
	eventHandlers.add(handler);
	return () => {
		eventHandlers.delete(handler);
	};
}

function findLastAssistant(messages: Message[]): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "assistant") return m;
	}
	return undefined;
}

function buildTaskSystemPrompt(task: BatchTask): string {
	const tmpDir = join(task.cwd, TASK_TMP_SUBDIR);
	return [
		`## 批量任务上下文`,
		`- 源目录路径（只读参考）: ${task.sourcePath}`,
		`- 工作目录: ${task.cwd}`,
		`- 临时目录（已为本任务私有，可写入中间文件）: ${tmpDir}`,
		`- 任务名称: ${task.name}`,
		``,
		`## 规则`,
		`- 只读取源目录路径中的文件作为参考，不要修改源目录中的任何内容`,
		`- 最终产物文件必须放在工作目录的顶层（不要放进 ${TASK_TMP_SUBDIR}/ 子目录）`,
		`- 任何临时文件、辅助脚本、中间产物必须写入上面给出的临时目录，禁止写入 /tmp、/var/tmp、C:\\Windows\\Temp 等系统共享目录`,
		`- TMPDIR、TEMP、TMP 环境变量已自动指向该临时目录，Python tempfile、bash mktemp 等会自动落到这里`,
		`- 完成所有工作后直接结束，不要等待用户确认`,
	].join("\n");
}

/** 签发批次绑定与实际创建/重开必须使用同一份任务策略。 */
export function batchSessionBinding(task: BatchTask) {
	const systemPrompt = buildTaskSystemPrompt(task);
	const tmp = join(task.cwd, TASK_TMP_SUBDIR);
	return {
		systemPrompt,
		sourcePath: task.sourcePath,
		env: { TMPDIR: tmp, TEMP: tmp, TMP: tmp },
		agent: createCodingAgentRuntimeSessionSelection({
			scenario: "batch",
			agentMode: "work",
			systemPromptAddon: systemPrompt,
			// 队列以本轮终态结算；后台任务可能在结算后再次唤醒会话。
			enableBackgroundTasks: false,
		}),
	};
}

function isCurrent(executing: ExecutingTask): boolean {
	return (
		acceptingJobs && !executing.abortController.signal.aborted && executingTasks.get(executing.taskId) === executing
	);
}

async function pauseTask(
	executing: Pick<ExecutingTask, "projectId" | "taskId" | "sessionId" | "sessionPath" | "executionMode" | "startedAt">,
): Promise<void> {
	const { projectId, taskId, sessionId, sessionPath, executionMode, startedAt } = executing;
	const identity = { taskId, sessionId, sessionPath, executionMode };
	await saveTaskState(projectId, taskId, { ...identity, status: "paused", startedAt, lastModified: Date.now() });
	emitBatchTaskEvent({ type: "task.paused", projectId, ...identity });
}

function scheduleTimeout(taskId: string, runtime: RuntimeHost, timeoutMs: number): ReturnType<typeof setTimeout> {
	return setTimeout(() => {
		const executing = executingTasks.get(taskId);
		if (!executing) return;
		log.warn(`Task ${taskId} timed out after ${timeoutMs}ms, aborting`);
		executing.timedOut = true;
		runtime.abort(executing.sessionId).catch((err) => {
			log.warn(`abort on timeout failed for ${taskId}: ${err}`);
		});
	}, timeoutMs);
}

// retry 的公共返回值为 void。仅专属受管任务使用本次订阅的唯一提交回执，不能按上次回答推断成功。
async function retryManagedTask(runtime: RuntimeHost, sessionId: string): Promise<RuntimeTurnPromptOutcome> {
	let started: string | undefined;
	let receipt: RuntimeTurnPromptOutcome | undefined;
	let ambiguous = false;
	const unsubscribe = runtime.subscribe(sessionId, (event) => {
		if (event.type === "conversation.turn.started") {
			if (started && started !== event.turnId) ambiguous = true;
			started = event.turnId;
		} else if (event.type === "conversation.turn.completed" && event.turnId === started) {
			receipt = { status: "completed", turnId: started };
		} else if (event.type === "conversation.turn.cancelled" && event.turnId === started) {
			receipt = { status: "cancelled", turnId: started };
		}
	});
	try {
		await runtime.retry(sessionId);
		if (!receipt || ambiguous) throw new Error("Unconfirmed batch continuation");
		return receipt;
	} finally {
		unsubscribe();
	}
}

// 等待自动重试结束；受管会话取消、失败时可能没有新的 assistant 消息，不能拿上一轮结算。
async function finalizeTask(executing: ExecutingTask, outcomeReceipt: RuntimeTurnPromptOutcome): Promise<void> {
	if (!isCurrent(executing)) return;
	const { projectId, taskId, runtime } = executing;
	clearTimeout(executing.timeoutHandle);

	let last: AssistantMessage | undefined;
	try {
		last = findLastAssistant(runtime.getMessages(executing.sessionId));
	} catch (err) {
		log.warn(`finalizeTask: failed to read messages for ${taskId}: ${err}`);
	}

	const stopReason: StopReason | undefined =
		outcomeReceipt.status === "cancelled"
			? "aborted"
			: outcomeReceipt.status === "completed" && outcomeReceipt.turnId
				? last?.stopReason
				: "error";
	const errMessage = outcomeReceipt.error?.message ?? last?.errorMessage;
	const now = Date.now();
	const base = {
		taskId,
		sessionId: executing.sessionId,
		sessionPath: executing.sessionPath,
		executionMode: executing.executionMode,
		lastModified: now,
	};

	let state: BatchTaskState;
	let terminal: BatchTaskEvent;
	let outcome: TaskOutcome | null = null;

	if (executing.timedOut) {
		const message = `任务超时（${Math.round(executing.timeoutMs / 60000)} 分钟未完成）`;
		state = { ...base, status: "failed", error: message, completedAt: now };
		terminal = { type: "task.failed", projectId, taskId, error: message };
		outcome = { kind: "timeout" };
	} else if (stopReason === "stop") {
		const output = runtime.readManagedBatchOutputs(executing.sessionId, outcomeReceipt.turnId);
		const verify = await verifyArtifacts(executing.cwd, executing.artifactPatterns, output);
		if (!isCurrent(executing)) return;
		if (verify.ok) {
			state = { ...base, status: "completed", completedAt: now };
			terminal = { type: "task.completed", projectId, taskId };
			outcome = { kind: "completed" };
		} else {
			const message = `产物缺失: ${verify.missingPatterns.join(", ")}`;
			state = {
				...base,
				status: "failed",
				error: message,
				completedAt: now,
				failureKind: "artifact-missing",
			};
			terminal = { type: "task.failed", projectId, taskId, error: message };
			outcome = { kind: "artifact-missing", missing: verify.missingPatterns };
		}
	} else if (stopReason === "aborted") {
		// 对话页直接停止同样保留原会话与产物，允许继续。
		await pauseTask(executing);
		if (isCurrent(executing)) executingTasks.delete(taskId);
		return;
	} else {
		const message = errMessage ?? `Agent ended unexpectedly (stopReason=${stopReason ?? "unknown"})`;
		state = { ...base, status: "failed", error: message, completedAt: now };
		terminal = { type: "task.failed", projectId, taskId, error: message };
		outcome = { kind: "failed", error: message };
	}

	if (!isCurrent(executing)) return;
	await saveTaskState(projectId, taskId, state);
	if (!isCurrent(executing)) return;
	const capturedStartedAt = executing.startedAt;
	const capturedModelKey = executing.modelKey;
	executingTasks.delete(taskId);
	// 受管原子写失败由外层发布唯一失败回执，不能先给订阅者一个虚假的成功。
	emitBatchTaskEvent(terminal);

	if (outcome && !executing.disableNotifications) {
		await maybeNotifyTaskFinished(projectId, taskId, outcome, capturedStartedAt, now, capturedModelKey);
	}
}

async function runTaskInner(job: PendingJob, active: ActiveJob, abortController: AbortController): Promise<void> {
	const { project, task, resume } = job;
	const cancelled = () => abortController.signal.aborted || !acceptingJobs;
	if (cancelled()) return;
	const isResume = resume !== undefined;
	log.info(
		`runTask${isResume ? " (resume)" : ""}: project=${project.id}(${project.name}), task=${task.id}(${task.name}), cwd=${task.cwd}`,
	);

	// 失败回执也必须保留原绑定，尤其是配置读取、沙盒检查先于会话重开失败时。
	let sessionId = resume && task.sessionId;
	let sessionPath = resume && task.sessionPath;
	let executionMode = resume && task.executionMode;

	try {
		if (isResume) {
			const persisted = await getTaskState(project.id, task.id);
			if (cancelled()) return;
			if (
				!persisted ||
				persisted.taskId !== task.id ||
				persisted.status !== task.status ||
				persisted.sessionId !== task.id ||
				sessionId !== persisted.sessionId ||
				!sessionPath ||
				sessionPath !== persisted.sessionPath
			) {
				// 没有原任务写权时，只报告本次请求失败，不能用排队快照覆盖新回执。
				emitBatchTaskEvent({
					type: "task.failed",
					projectId: project.id,
					taskId: task.id,
					error: mainT("runtime.batchUnavailable"),
				});
				return;
			}
			executionMode = persisted.executionMode ?? executionMode;
		}
		if (
			!(await isBatchSource(task.sourcePath)) ||
			dirname(task.cwd) !== project.id ||
			typeof (await inspectSessionPath(task.cwd, "directory")) === "string"
		)
			throw new Error("Invalid batch session binding");
		const config = await readDesktopConfig();
		if (cancelled()) return;
		const mode = resolveExecutionMode(project.executionMode, config.defaultExecutionMode);
		executionMode ??= mode;
		await assertSandboxAvailableForMode(mode, async () => mode);
		if (cancelled()) return;

		let runtime: DesktopRuntimeHost;
		if ("createDedicated" in job.runtime) {
			active.owned = await job.runtime.createDedicated();
			if (cancelled()) return;
			runtime = active.owned;
		} else runtime = job.runtime;
		const parent = join(project.id, ".pi-square", "sessions");
		const sessionDir = runtime.resolveBatchDirectory(task.id, task.cwd, parent);
		if (
			(sessionDir !== parent && sessionDir !== join(parent, task.id)) ||
			(sessionDir === parent && (active.owned || (await hasBatchTaskRoot(project.id, task.id)))) ||
			(await inspectSessionPath(sessionDir, "directory")) === "unsafe"
		)
			throw new Error("Invalid batch session binding");
		if (isResume) {
			if (
				!isManagedBatchSessionPath(sessionPath, sessionDir) ||
				typeof (await inspectSessionPath(sessionPath, "file")) === "string"
			)
				throw new Error("Invalid batch session binding");
			const row = await runtime.resolveManagedSession(sessionPath);
			if (
				!row ||
				row.bound === false ||
				row.id !== task.id ||
				row.familyId !== task.id ||
				row.cwd !== task.cwd ||
				row.path !== sessionPath ||
				row.familyPath !== sessionPath ||
				!(await runtime.resolveSessionAccess(sessionPath))?.resume
			)
				throw new Error("Invalid batch session binding");
		}
		if (cancelled()) return;
		const { agent, env } = batchSessionBinding(task);
		if ((await inspectSessionPath(env.TMPDIR, "directory")) === "unsafe") throw new Error("Invalid batch workspace");
		await mkdir(env.TMPDIR, { recursive: true });
		if (cancelled()) return;
		const result = await runtime.createSession({
			...(isResume && { sessionId, sessionPath }),
			cwd: task.cwd,
			sessionDir,
			agent,
			executionMode: mode,
			env,
		});
		const path = runtime.getSessionPath(result.sessionId);
		if (
			result.sessionId !== task.id ||
			!isManagedBatchSessionPath(path, sessionDir) ||
			(isResume && path !== sessionPath)
		)
			throw new Error("Invalid batch session binding");
		sessionId = result.sessionId;
		sessionPath = path;
		if (cancelled()) {
			// 创建已跨进程提交。先保留原身份，再允许停止方检查能否清理。
			if (!isResume)
				await pauseTask({
					projectId: project.id,
					taskId: task.id,
					sessionId,
					sessionPath,
					executionMode: mode,
					startedAt: Date.now(),
				});
			await runtime.abort(sessionId);
			return;
		}
		monitorRuntimeSession(runtime, sessionId, "batch");
		runtime.assertManagedBatchSelection(sessionId, task.sourcePath, project.modelKey, project.skill?.name);
		const startedAt = Date.now();
		const timeoutMs = resolveTaskTimeoutMs(project);
		const timeoutHandle = scheduleTimeout(task.id, runtime, timeoutMs);
		const executing: ExecutingTask = {
			projectId: project.id,
			taskId: task.id,
			cwd: task.cwd,
			artifactPatterns: project.artifactPatterns,
			disableNotifications: "createDedicated" in job.runtime && !!job.runtime.disableNotifications,
			sessionId,
			sessionPath,
			executionMode: mode,
			abortController,
			timeoutHandle,
			timeoutMs,
			timedOut: false,
			startedAt,
			modelKey: project.modelKey,
			runtime,
		};
		executingTasks.set(task.id, executing);
		active.startup = undefined;
		log.info(`Session ${isResume ? "resumed" : "created"}: ${sessionId}, path=${sessionPath}`);

		if (!isResume) {
			await runtime.renameSessionById(sessionId, `${project.name}: ${task.name}`);
			if (!isCurrent(executing)) return;
		}

		const runningState: BatchTaskState = {
			taskId: task.id,
			status: "running",
			sessionId,
			sessionPath,
			executionMode: mode,
			startedAt,
			lastModified: startedAt,
		};
		await saveTaskState(project.id, task.id, runningState);
		if (!isCurrent(executing)) return;

		emitBatchTaskEvent({
			type: "task.started",
			projectId: project.id,
			taskId: task.id,
			sessionId,
			sessionPath,
			executionMode: mode,
		});
		recordBatchRunStarted();
		log.info(`task.started emitted: ${task.id}`);

		if (!isCurrent(executing)) return;

		let receipt: RuntimeTurnPromptOutcome;
		if (resume?.kind === "after-failure") {
			log.info(`Resuming session ${sessionId} after its failed reply`);
			receipt = await retryManagedTask(runtime, sessionId);
		} else {
			const promptText = resume ? resume.text : project.prompt;
			log.info(
				`Sending prompt for session ${sessionId}, model=${project.modelKey ?? "(session default)"}, resume=${isResume}`,
			);
			const request = {
				text: promptText,
				...(!isResume && project.skill
					? {
							promptRef: {
								kind: "skill" as const,
								name: project.skill.name,
							},
						}
					: {}),
				...(project.modelKey ? { modelKey: project.modelKey } : {}),
			};
			// Desktop 在准入前异步补齐提示词；停止时 Worker 可能尚无活动 Turn 可中止。
			receipt = await runtime.promptWhenAvailable(sessionId, request, abortController.signal);
		}
		log.info(`prompt returned, finalizing task ${task.id}`);

		await finalizeTask(executing, receipt);
	} catch (error) {
		if (abortController.signal.aborted) {
			// 尚未交接给执行阶段时，不能把开库或暂停回执失败伪装成可清理。
			if (active.startup) throw error;
			return;
		}
		const errorMessage = error instanceof Error ? error.message : String(error);
		log.error(`runTask failed for task ${task.id}: ${errorMessage}`);
		const executing = executingTasks.get(task.id);
		if (executing) clearTimeout(executing.timeoutHandle);
		const failedAt = Date.now();
		const state: BatchTaskState = {
			taskId: task.id,
			status: "failed",
			error: errorMessage,
			sessionId: executing?.sessionId ?? sessionId,
			sessionPath: executing?.sessionPath ?? sessionPath,
			executionMode: executing?.executionMode ?? executionMode,
			completedAt: failedAt,
			lastModified: failedAt,
		};
		try {
			await saveTaskState(project.id, task.id, state);
		} catch (persistError) {
			log.error(`Failed to persist terminal batch state for ${task.id}`, persistError);
		}
		if (abortController.signal.aborted) return;
		const capturedStartedAt = executing?.startedAt;
		const capturedModelKey = executing?.modelKey ?? project.modelKey;
		executingTasks.delete(task.id);
		emitBatchTaskEvent({ type: "task.failed", projectId: project.id, taskId: task.id, error: errorMessage });
		if (!("createDedicated" in job.runtime && job.runtime.disableNotifications))
			await maybeNotifyTaskFinished(
				project.id,
				task.id,
				{ kind: "failed", error: errorMessage },
				capturedStartedAt,
				failedAt,
				capturedModelKey,
			);
	}
}

/**
 * 中断一个任务的执行：从队列里撤销（如尚未启动）或 abort runtime 会话（如运行中）。
 * 受管会话的删除另需授权，停止后先记为可恢复的暂停；仅在删除成功时由调用方清理。
 */
export async function abortTask(projectId: string, taskId: string): Promise<void> {
	log.info(`abortTask: project=${projectId}, task=${taskId}`);
	if (removeFromPending(projectId, taskId)) return;
	const active = activeJobs.get(taskId);
	if (active && active.projectId !== projectId) throw new Error("Invalid batch task owner");
	if (active?.closeFailed) {
		active.closeFailed = false;
		active.done = releaseSlot(taskId, active);
		return active.done;
	}
	if (active?.stopping) return active.stopping;
	if (active?.startup) {
		active.startup.abort();
		await active.done;
		return;
	}
	const executing = executingTasks.get(taskId);
	if (!executing) {
		if (active?.owned) return active.done;
		log.warn(`abortTask: task ${taskId} not found in executingTasks`);
		return;
	}

	// 必须在等待 Runtime 中止之前同步撤销本次执行，旧改名或派发返回后也不能复活。
	executing.abortController.abort();
	executingTasks.delete(taskId);
	clearTimeout(executing.timeoutHandle);
	const stopping = executing.runtime.abort(executing.sessionId).then(async () => {
		await pauseTask(executing);
		log.debug(`Abort called for session ${executing.sessionId}`);
	});
	if (active) active.stopping = stopping;
	await stopping;
}

export async function shutdownBatchTaskExecutor(): Promise<void> {
	acceptingJobs = false;
	if (shutdownPromise) return await shutdownPromise;
	shutdownPromise = (async () => {
		for (const [projectId, queue] of pendingByProject) {
			for (const job of queue) {
				emitBatchTaskEvent({ type: "task.dequeued", projectId, taskId: job.task.id });
			}
		}
		pendingByProject.clear();

		const jobs = [...activeJobs];
		const stopped = await Promise.allSettled(jobs.map(([id, active]) => abortTask(active.projectId, id)));
		const released = await Promise.allSettled(jobs.map(([, active]) => active.done));
		const failures = [...stopped, ...released].flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length) throw new AggregateError(failures, "Batch shutdown unconfirmed");
		runningByProject.clear();
		pendingByProject.clear();
	})();
	return await shutdownPromise;
}

/** 终态已发布但独占实例尚未交锁时，停止方仍须等待原槽；普通续问可以先排队。 */
export function hasBatchTaskSlot(projectId: string, taskId: string): boolean {
	return activeJobs.get(taskId)?.projectId === projectId;
}

export function isTaskRunning(taskId: string): boolean {
	const active = activeJobs.get(taskId);
	return executingTasks.has(taskId) || !!active?.startup || !!active?.closeFailed;
}

// 项目 ID 就是任务目录的父路径。不能只看执行中的轮次，关闭未确认时槽仍归原任务。
export function occupiedBatchProjects(): string[] {
	return [...new Set([...activeJobs.values()].map((job) => job.projectId))];
}

export function getExecutingTaskIds(): string[] {
	return Array.from(executingTasks.keys());
}

export function getBatchTaskExecutorState(): {
	readonly acceptingJobs: boolean;
	readonly shutdownStarted: boolean;
	readonly activeTasks: Array<{
		readonly projectId: string;
		readonly taskId: string;
		readonly sessionId: string;
		readonly sessionPath: string | undefined;
	}>;
	readonly queuedTaskIds: string[];
} {
	return {
		acceptingJobs,
		shutdownStarted: shutdownPromise !== undefined,
		activeTasks: [...executingTasks.values()].map((executing) => ({
			projectId: executing.projectId,
			taskId: executing.taskId,
			sessionId: executing.sessionId,
			sessionPath: executing.sessionPath,
		})),
		queuedTaskIds: getQueuedTaskIds(),
	};
}
