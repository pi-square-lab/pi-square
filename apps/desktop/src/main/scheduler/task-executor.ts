import { isDeepStrictEqual } from "node:util";
import { CODING_AGENT_UNATTENDED_TURN_METADATA_KEY } from "@pi-square/coding-agent/function-extensions";
import type { PromptRequest, RuntimeHost } from "@pi-square/runtime-core";
import { prepareInputPrompt } from "../../renderer/shared/lib/input-tokens/prepare.js";
import type { AutomationSuspendReason, ScheduledTask, TaskExecutionRecord } from "../../shared/automation.js";
import { formatScheduleSessionName } from "../../shared/scheduled-session.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import type { ManagedAutomation } from "../agent-runtime/durable-automation.js";
import { recordAutomationRunStarted } from "../app-monitor/app-monitor-service.js";
import {
	type DesktopConversationSession,
	getDesktopConversationService,
} from "../conversations/desktop-conversation-service.js";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";
import { isConversationCwd } from "../conversations/session-paths.js";
import { mainT } from "../i18n/index.js";
import { readDesktopConfig } from "../ipc/fs.js";
import { emitTaskEvent } from "../ipc/scheduler.js";
import { getAppLogger } from "../logger.js";
import { getDesktopModelSettingsService } from "../models/model-settings-host.js";
import { recordSessionAttention } from "../notifications/index.js";
import { sameProjectPath } from "../projects/project-path.js";
import { generateId, loadTasks, updateTask, updateTaskLastRun, writeRecord } from "./task-storage.js";

const log = getAppLogger("scheduler");

interface ExecutingTask {
	sessionId?: string;
	runtime: RuntimeHost;
	readonly controller: AbortController;
}

const executingTasks = new Map<string, ExecutingTask>();
const activeExecutions = new Set<Promise<void>>();
let acceptingExecutions = true;
let shutdownPromise: Promise<void> | undefined;

export type AutomationTrigger = "schedule" | "manual";

export interface ExecuteTaskOptions {
	readonly trigger: AutomationTrigger;
	/** 任务配置被执行器改写（暂停、停用、回写绑定会话）后通知调度层同步。 */
	readonly onTaskChanged?: (task: ScheduledTask) => void;
}

export class AutomationAlreadyRunningError extends Error {
	constructor(readonly taskId: string) {
		super(`Scheduled task is already running: ${taskId}`);
		this.name = "AutomationAlreadyRunningError";
	}
}

export function executeTask(task: ScheduledTask, runtime: RuntimeHost, options: ExecuteTaskOptions): Promise<void> {
	if (!acceptingExecutions) {
		return Promise.reject(new Error("Scheduler task executor is shutting down"));
	}
	const execution = executeTaskInner(task, runtime, options);
	activeExecutions.add(execution);
	void execution.then(
		() => activeExecutions.delete(execution),
		() => activeExecutions.delete(execution),
	);
	return execution;
}

function baseRecord(task: ScheduledTask, startedAt: number): TaskExecutionRecord {
	return {
		id: generateId(),
		taskId: task.id,
		mode: task.runTarget.mode,
		startedAt,
		completedAt: null,
		status: "running",
		prompt: task.prompt,
		responsePreview: "",
	};
}

async function executeTaskInner(task: ScheduledTask, runtime: RuntimeHost, options: ExecuteTaskOptions): Promise<void> {
	const startedAt = Date.now();
	if (isTaskRunning(task.id)) {
		if (options.trigger === "manual") throw new AutomationAlreadyRunningError(task.id);
		// 同一个自动化同时只跑一次：上次没结束，这次记为「已跳过」，不排队累积。
		await writeRecord({
			...baseRecord(task, startedAt),
			status: "skipped",
			reason: "previous-running",
			completedAt: startedAt,
		});
		emitTaskEvent({ type: "record.updated", taskId: task.id });
		return;
	}

	const executing: ExecutingTask = { runtime, controller: new AbortController() };
	executingTasks.set(task.id, executing);
	let record: TaskExecutionRecord = baseRecord(task, startedAt);
	const host: RuntimeHost &
		Partial<
			Pick<DesktopRuntimeHost, "managedAutomationFor" | "resolveManagedSession" | "selectManagedDesktopSession">
		> = runtime;
	let managed: ManagedAutomation | undefined;
	let expectedTask = task;
	try {
		const target = task.runTarget;
		const boundPath = target.mode === "same-session" ? target.sessionPath : undefined;
		const policy = host.managedAutomationFor?.(target.projectCwd);
		if (!policy) throw new Error(mainT("runtime.automationUnsupported"));
		const invalidTarget = await findInvalidTarget(task);
		if (invalidTarget) {
			await suspendTask(task, invalidTarget, options);
			throw new Error(mainT(`automation:suspended.${invalidTarget}`));
		}

		managed = await policy.prepare(
			{ task, recordId: record.id, trigger: options.trigger },
			executing.controller.signal,
			async () => {
				const current = (await loadTasks()).find((item) => item.id === task.id);
				return (
					isDeepStrictEqual(current, expectedTask) &&
					!!record.sessionPath &&
					!(await findInvalidTarget(expectedTask)) &&
					(await getDesktopConversationService().isUserSession(record.sessionPath))
				);
			},
			host.selectManagedDesktopSession?.(target.projectCwd, boundPath ?? undefined),
		);
		if (boundPath && (await host.resolveManagedSession?.(boundPath))?.id !== managed.family)
			throw new Error("Invalid automation session target");
		if (!boundPath && runtime.getSessionPath(managed.family)) throw new Error("Automation requires a new session");
		managed.signal.throwIfAborted();
		const session = await acquireSession(task, managed);
		if (
			session.sessionId !== managed.family ||
			session.cwd !== target.projectCwd ||
			(boundPath && session.sessionPath !== boundPath) ||
			runtime.getSessionPath(session.sessionId) !== session.sessionPath
		)
			throw new Error("Unexpected managed automation session");
		executing.sessionId = session.sessionId;
		record = { ...record, sessionId: session.sessionId, sessionPath: session.sessionPath, cwd: session.cwd };
		recordAutomationRunStarted();

		const isNewSession = task.runTarget.mode === "new-session" || task.runTarget.sessionPath === null;
		const sessionName = isNewSession
			? task.runTarget.mode === "new-session"
				? formatScheduleSessionName(task.name, startedAt)
				: task.name
			: undefined;
		if (sessionName) await runtime.renameSessionById(session.sessionId, sessionName);

		await writeRecord(record);
		// 受管库在开会话后就已落盘。先按原任务版本认领，取消后才能在同一族续跑。
		if (target.mode === "same-session" && target.sessionPath === null) {
			const bound = await bindCreatedSession(task, session.sessionPath, options);
			if (!bound) throw new Error("Automation target changed before submission");
			expectedTask = bound;
		}
		emitTaskEvent({
			type: "task.started",
			taskId: task.id,
			taskName: task.name,
			recordId: record.id,
			sessionId: session.sessionId,
			sessionPath: session.sessionPath,
			listCwd: session.listCwd,
			sessionName: sessionName ?? task.name,
			firstMessage: task.prompt.slice(0, 80),
			mode: task.runTarget.mode,
		});

		// 受管任务始终由原 Inbox 原子等待与领取，不先探测空闲再改会话模式。
		const outcome = await managed.submit(await buildPromptRequest(task), (request, signal) =>
			runtime.promptWhenAvailable(session.sessionId, request, signal),
		);
		const reply =
			outcome.status === "completed" ? readManagedReply(runtime, session.sessionId, record.id, outcome.turnId) : "";
		const completedAt = Date.now();
		record = {
			...record,
			status: outcome.status === "cancelled" ? "aborted" : outcome.status === "failed" ? "failed" : "success",
			...(outcome.status === "failed" && outcome.error ? { error: outcome.error.message } : {}),
			completedAt,
			durationMs: completedAt - startedAt,
			responsePreview: reply.slice(0, 500),
		};
	} catch (error) {
		const completedAt = Date.now();
		record = {
			...record,
			status: executing.controller.signal.aborted ? "aborted" : "failed",
			error: error instanceof Error ? error.message : String(error),
			completedAt,
			durationMs: completedAt - startedAt,
		};
		log.warn(`automation run failed: ${task.name} (${task.id})`, error);
	} finally {
		managed?.release?.();
		executingTasks.delete(task.id);
	}

	await writeRecord(record);
	// 自动化正常跑完不打扰；失败且留下了会话时计入 Dock 角标，打开该会话即消。
	if (record.status === "failed" && record.sessionPath) recordSessionAttention(record.sessionPath, "unread-result");
	await updateTaskLastRun(task.id, record.status === "success" ? "success" : "failed");
	if (record.status === "success" && managed?.onSuccess) {
		managed.onSuccess(expectedTask);
		options.onTaskChanged?.(expectedTask);
	}
	if (task.schedule.kind === "once" && options.trigger === "schedule") {
		const updated = await updateTask(task.id, (current) => ({ ...current, enabled: false, updatedAt: Date.now() }));
		if (updated) options.onTaskChanged?.(updated);
	}
	emitTaskEvent({ type: "record.updated", taskId: task.id });
	emitTaskEvent({ type: "tasks.changed" });
}

async function findInvalidTarget(task: ScheduledTask): Promise<AutomationSuspendReason | undefined> {
	const { projectCwd } = task.runTarget;
	if (!isConversationCwd(projectCwd)) {
		const config = await readDesktopConfig();
		const known = [...(config.projects ?? []), ...(config.archivedProjects ?? [])].some((project) =>
			sameProjectPath(project.path, projectCwd),
		);
		if (!known) return "project-removed";
	}
	if (task.runTarget.mode === "same-session" && task.runTarget.sessionPath) {
		const inspected = await inspectSessionPath(task.runTarget.sessionPath, "file");
		if (inspected === "unsafe") throw new Error(mainT("runtime.automationUnsupported"));
		if (inspected === "missing") return "session-deleted";
	}
	return undefined;
}

async function suspendTask(
	task: ScheduledTask,
	reason: AutomationSuspendReason,
	options: ExecuteTaskOptions,
): Promise<void> {
	const updated = await updateTask(task.id, (current) => ({
		...current,
		enabled: false,
		suspendedReason: reason,
		updatedAt: Date.now(),
	}));
	if (updated) options.onTaskChanged?.(updated);
}

async function bindCreatedSession(task: ScheduledTask, sessionPath: string, options: ExecuteTaskOptions) {
	if (typeof (await inspectSessionPath(sessionPath, "file")) === "string") return;
	let bound: ScheduledTask | undefined;
	await updateTask(task.id, (current) => {
		if (
			current.runTarget.mode !== "same-session" ||
			current.runTarget.sessionPath !== null ||
			!isDeepStrictEqual(current, task)
		)
			return current;
		bound = { ...current, runTarget: { ...current.runTarget, sessionPath } };
		return bound;
	});
	if (bound) options.onTaskChanged?.(bound);
	return bound;
}

async function acquireSession(task: ScheduledTask, managed: ManagedAutomation): Promise<DesktopConversationSession> {
	const conversations = getDesktopConversationService();
	const { runTarget } = task;
	const kind = isConversationCwd(runTarget.projectCwd) ? "conversation" : "other";
	if (runTarget.mode === "same-session" && runTarget.sessionPath) {
		return conversations.openSession(runTarget.sessionPath, "sandbox", "automation");
	}
	return await conversations.createSession(
		{
			cwd: runTarget.projectCwd,
			sessionId: managed.family,
			includeAgentSkills: false,
			executionMode: "sandbox",
			agentMode: "work",
			// 每次新建的会话只为这一轮存在，用 automation 场景：不提供提问与计划模式。
			// 「开启一个新会话」之后用户也会在里面手动聊天，保留普通场景，靠单轮否决兜底。
			...(runTarget.mode === "new-session" ? { scenario: "automation" as const } : {}),
		},
		kind,
		"automation",
	);
}

async function buildPromptRequest(task: ScheduledTask): Promise<PromptRequest> {
	const prepared = prepareInputPrompt(task.prompt);
	const modelKey = task.model?.key ?? (await getDesktopModelSettingsService().list()).defaultModel ?? undefined;
	return {
		text: prepared.text,
		...(modelKey ? { modelKey } : {}),
		...(task.model?.reasoning ? { reasoning: task.model.reasoning } : {}),
		metadata: { [CODING_AGENT_UNATTENDED_TURN_METADATA_KEY]: true, automationTaskId: task.id },
	};
}

// 后续用户轮次可能已接棒，绝不能从会话尾部猜测结果摘要，或用正常模型结束掩盖失败的文件操作。
function readManagedReply(runtime: RuntimeHost, sessionId: string, messageId: string, turnId?: string): string {
	if (!turnId) throw new Error("Missing automation turn");
	let owned = false;
	let reply: string | undefined;
	for (const entry of runtime.getFullHistory(sessionId)) {
		if (entry.type !== "message" || entry.turnId !== turnId) continue;
		const message = entry.message;
		if (message.role === "user") {
			if (owned || entry.messageId !== messageId) throw new Error("Unexpected automation input");
			owned = true;
		} else if (message.role === "toolResult" && message.isError) throw new Error("Automation operation failed");
		else if (message.role === "assistant" && message.stopReason === "stop")
			reply = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	}
	if (!owned || reply === undefined) throw new Error("Unconfirmed automation reply");
	return reply;
}

export async function abortTask(taskId: string): Promise<boolean> {
	const executing = executingTasks.get(taskId);
	if (!executing) return false;
	executing.controller.abort();
	return true;
}

export async function shutdownSchedulerTaskExecutor(): Promise<void> {
	acceptingExecutions = false;
	if (shutdownPromise) return await shutdownPromise;
	shutdownPromise = (async () => {
		await Promise.allSettled([...executingTasks.keys()].map((taskId) => abortTask(taskId)));
		await Promise.allSettled([...activeExecutions]);
	})();
	return await shutdownPromise;
}

export function isTaskRunning(taskId: string): boolean {
	return executingTasks.has(taskId);
}

export function getRunningTaskIds(): string[] {
	return [...executingTasks.keys()];
}

export function getSchedulerTaskExecutorState(): {
	readonly acceptingExecutions: boolean;
	readonly shutdownStarted: boolean;
	readonly activeTasks: Array<{
		readonly taskId: string;
		readonly sessionId: string | undefined;
		readonly sessionPath: string | undefined;
	}>;
} {
	return {
		acceptingExecutions,
		shutdownStarted: shutdownPromise !== undefined,
		activeTasks: [...executingTasks.entries()].map(([taskId, executing]) => ({
			taskId,
			sessionId: executing.sessionId,
			sessionPath: executing.sessionId ? executing.runtime.getSessionPath(executing.sessionId) : undefined,
		})),
	};
}
