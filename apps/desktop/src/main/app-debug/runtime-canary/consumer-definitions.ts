import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { BatchTaskService } from "../../batch-tasks/batch-task-service.js";
import type { BatchProject } from "../../batch-tasks/batch-task-storage.js";
import type { SchedulerService } from "../../scheduler/scheduler-service.js";
import { type DebugDefinition, DebugError } from "../types.js";
import {
	RUNTIME_CANARY_BATCH_NAME,
	RUNTIME_CANARY_BATCH_PROMPT,
	RUNTIME_CANARY_MODEL_KEY,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
	runtimeCanaryBatchSchema,
	runtimeCanaryPlanSchema,
	runtimeCanarySchedulerSchema,
} from "./contracts.js";

const common = { workspace: z.string().min(1), modelKey: z.literal(RUNTIME_CANARY_MODEL_KEY) };
const inputSchema = z.discriminatedUnion("phase", [
	z.strictObject({ ...common, phase: z.literal("prepare") }),
	z.strictObject({ ...common, phase: z.literal("scheduler") }),
	z.strictObject({ ...common, phase: z.literal("batch"), plan: runtimeCanaryPlanSchema }),
]);

export interface RuntimeCanaryConsumerDependencies {
	readonly scheduler: Pick<SchedulerService, "createTask" | "runNow" | "abort">;
	readonly batch: Pick<BatchTaskService, "createProject" | "getProject" | "startProject">;
	readonly readSchedulerState: () => {
		activeTasks: Array<{ taskId: string; sessionId?: string; sessionPath?: string }>;
	};
	readonly workspace: string;
	readonly readBatchState: () => {
		activeTasks: Array<{ projectId: string; taskId: string; sessionId: string; sessionPath?: string }>;
		queuedTaskIds: string[];
	};
}

const flags = {
	prepare: "--pi-square-managed-knowledge",
	scheduler: "--pi-square-managed-automation",
	batch: "--pi-square-managed-batch",
};

export function createRuntimeCanaryConsumerDefinitions(
	dependencies: RuntimeCanaryConsumerDependencies,
	argv: readonly string[] = process.argv,
): DebugDefinition[] {
	const { workspace, scheduler, batch, readSchedulerState, readBatchState } = dependencies;
	const scopes = argv.filter((arg) => arg.startsWith("--pi-square-managed-"));
	const folders = ["batch-source-one", "batch-source-two"].map((name) => join(dirname(workspace), name));
	const projectId = join(workspace, RUNTIME_CANARY_BATCH_NAME);
	function plan(project: BatchProject) {
		if (
			project.id !== projectId ||
			project.prompt !== RUNTIME_CANARY_BATCH_PROMPT ||
			project.modelKey !== RUNTIME_CANARY_MODEL_KEY ||
			project.executionMode !== "sandbox" ||
			project.concurrency !== 1 ||
			project.notifyEnabled ||
			project.skill ||
			project.artifactPatterns ||
			project.tasks.some(
				(task, i) =>
					task.sourcePath !== folders[i] || task.status !== "pending" || task.sessionId || task.sessionPath,
			)
		)
			throw new Error("Unexpected Canary batch project");
		return runtimeCanaryPlanSchema.parse({
			batchProjectId: project.id,
			taskIds: project.tasks.map((task) => task.id),
		});
	}
	let started = false;
	return [
		{
			id: "runtime-canary.consumers.start",
			category: "runtime-canary",
			title: "Run one Runtime Canary phase",
			summary: "Prepare an isolated project, run Scheduler, or run a separately authorized Batch project.",
			keywords: ["runtime", "canary", "scheduler", "batch", "shutdown"],
			inputSchema: {
				description: "Phase, isolated workspace, model key and, for Batch, the original project plan.",
			},
			examples: [],
			validateInput(input) {
				const parsed = inputSchema.safeParse(input);
				if (!parsed.success)
					throw new DebugError("DEBUG_INVALID_INPUT", "runtime-canary.consumers.start input is invalid.");
				return parsed.data;
			},
			async run(input, context) {
				const parsed = inputSchema.parse(input);
				if (
					parsed.workspace !== workspace ||
					(parsed.phase === "batch" && parsed.plan.batchProjectId !== projectId)
				)
					throw new DebugError("DEBUG_INVALID_INPUT", "Unexpected Canary project");
				// 启动参数只限定可探测的阶段；任务仍由实际服务确认授权，不能通过调试请求扩大范围。
				if (scopes.length !== 1 || scopes[0] !== flags[parsed.phase])
					throw new DebugError("DEBUG_INVALID_INPUT", "Separate managed Canary scope required");
				if (started) throw new DebugError("RUNTIME_CANARY_ALREADY_STARTED", "Canary phase already started");
				context.signal?.throwIfAborted();
				started = true;
				if (parsed.phase === "prepare") {
					return plan(
						await batch.createProject({
							name: RUNTIME_CANARY_BATCH_NAME,
							prompt: RUNTIME_CANARY_BATCH_PROMPT,
							modelKey: parsed.modelKey,
							folders,
							concurrency: 1,
							executionMode: "sandbox",
							notifyEnabled: false,
						}),
					);
				}
				if (parsed.phase === "scheduler") {
					const task = await scheduler.createTask({
						name: "Runtime Canary Scheduler",
						prompt: RUNTIME_CANARY_SCHEDULER_PROMPT,
						schedule: { kind: "custom", cron: "0 0 1 1 *" },
						runTarget: { mode: "new-session", projectCwd: workspace },
						model: { key: parsed.modelKey },
						enabled: false,
					});
					context.signal?.throwIfAborted();
					const command = await scheduler.runNow(task.id);
					if (command.status !== "accepted" || command.taskId !== task.id)
						throw new Error("Canary Scheduler not accepted");
					// runNow 只确认登记；此时操作员可能仍在核对原生授权框。
					try {
						return await waitForState(
							context.signal,
							() => {
								const active = readSchedulerState().activeTasks.find((item) => item.taskId === task.id);
								if (!active) throw new Error("Canary Scheduler stopped before dispatch");
								if (!active.sessionPath) return;
								return runtimeCanarySchedulerSchema.parse({
									schedulerTaskId: task.id,
									schedulerSessionId: active.sessionId,
									schedulerSessionPath: active.sessionPath,
								});
							},
							180_000,
						);
					} catch (error) {
						try {
							await scheduler.abort(task.id);
						} catch (cleanup) {
							throw new AggregateError([error, cleanup], "Canary Scheduler cancellation failed");
						}
						throw error;
					}
				}
				if (!isDeepStrictEqual(plan(await batch.getProject(projectId)), parsed.plan))
					throw new Error("Canary batch plan changed");
				context.signal?.throwIfAborted();
				const command = await batch.startProject(projectId);
				if (
					command.status !== "accepted" ||
					command.projectId !== projectId ||
					!isDeepStrictEqual(command.affectedTaskIds, parsed.plan.taskIds)
				)
					throw new Error("Canary Batch not accepted");
				const [first, queued] = parsed.plan.taskIds;
				return waitForState(context.signal, () => {
					const state = readBatchState();
					const active = state.activeTasks.find((item) => item.projectId === projectId);
					if (!active?.sessionPath) return;
					if (
						active.taskId !== first ||
						active.sessionId !== first ||
						!isDeepStrictEqual(state.queuedTaskIds, [queued]) ||
						state.activeTasks.length !== 1
					)
						throw new Error("Unexpected Canary batch execution");
					return runtimeCanaryBatchSchema.parse({
						batchProjectId: projectId,
						batchActiveTaskId: first,
						batchQueuedTaskId: queued,
						batchSessionId: active.sessionId,
						batchSessionPath: active.sessionPath,
					});
				});
			},
		},
	];
}

async function waitForState<T>(signal: AbortSignal | undefined, read: () => T | undefined, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		signal?.throwIfAborted();
		const result = read();
		if (result !== undefined) return result;
		await delay(25, undefined, { signal });
	}
	throw new Error("Timed out waiting for authorized Runtime Canary task");
}
