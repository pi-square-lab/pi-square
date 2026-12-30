import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeCanaryConsumerDefinitions } from "./consumer-definitions.js";
import {
	RUNTIME_CANARY_BATCH_NAME,
	RUNTIME_CANARY_BATCH_PROMPT,
	RUNTIME_CANARY_MODEL_KEY,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
} from "./contracts.js";
import { type RuntimeCanaryDebugInvoker, runRuntimeCanaryConsumers } from "./runner.js";

const workspace = join("fixture", "workspace");
const options = { workspace, modelKey: RUNTIME_CANARY_MODEL_KEY };
const projectId = join(workspace, RUNTIME_CANARY_BATCH_NAME);
const taskIds = ["batch-task-first", "batch-task-second"];
const plan = { batchProjectId: projectId, taskIds };
const conversation = { id: "conversation", path: "conversation.pi/session.sqlite" };
const folders = ["batch-source-one", "batch-source-two"].map((name) => join(dirname(workspace), name));

function fixture() {
	const project = {
		id: projectId,
		name: RUNTIME_CANARY_BATCH_NAME,
		prompt: RUNTIME_CANARY_BATCH_PROMPT,
		modelKey: RUNTIME_CANARY_MODEL_KEY,
		concurrency: 1,
		executionMode: "sandbox" as const,
		tasks: taskIds.map((id, i) => ({
			id,
			name: id,
			cwd: join(projectId, id),
			createdAt: 1,
			updatedAt: 1,
			sourcePath: folders[i],
			status: "pending" as const,
		})),
		createdAt: 1,
		updatedAt: 1,
	};
	const pending = new Set<string>();
	let observed!: () => void;
	const reading = new Promise<void>((resolve) => {
		observed = resolve;
	});
	const scheduler = {
		abort: async (taskId: string) => {
			pending.delete(taskId);
			return { status: "accepted" as const, taskId };
		},
		createTask: vi.fn(async () => ({
			id: "scheduler-task",
			name: "Runtime Canary Scheduler",
			prompt: RUNTIME_CANARY_SCHEDULER_PROMPT,
			schedule: { kind: "custom" as const, cron: "0 0 1 1 *" },
			runTarget: { mode: "new-session" as const, projectCwd: workspace },
			enabled: false,
			createdAt: 1,
			updatedAt: 1,
			lastRunAt: null,
			lastRunStatus: null,
		})),
		runNow: vi.fn(async () => ({ status: "accepted" as const, taskId: "scheduler-task" })),
	};
	const batch = {
		createProject: vi.fn(async () => project),
		getProject: vi.fn(async () => project),
		startProject: vi.fn(async () => ({
			status: "accepted" as const,
			projectId,
			affectedTaskIds: taskIds,
			queuedTaskIds: [taskIds[1]],
		})),
	};
	const queuedTaskIds = [taskIds[1]];
	function host(...scopes: string[]): RuntimeCanaryDebugInvoker {
		const [definition] = createRuntimeCanaryConsumerDefinitions(
			{
				workspace,
				scheduler,
				batch,
				readSchedulerState: () => {
					observed();
					return {
						activeTasks: [
							pending.has("scheduler-task")
								? { taskId: "scheduler-task" }
								: {
										taskId: "scheduler-task",
										sessionId: "scheduler",
										sessionPath: "scheduler.pi/session.sqlite",
									},
						],
					};
				},
				readBatchState: () => ({
					activeTasks: [
						{ projectId, taskId: taskIds[0], sessionId: taskIds[0], sessionPath: "batch.pi/session.sqlite" },
					],
					queuedTaskIds,
				}),
			},
			scopes.map((name) => `--pi-square-managed-${name}`),
		);
		return async (id, input) => {
			expect(id).toBe(definition.id);
			return definition.run(definition.validateInput(input), { source: "local-server" });
		};
	}
	return { scheduler, batch, project, host, queuedTaskIds, pending, reading };
}

const debugId = "runtime-canary.consumers.start";
describe("Runtime Canary consumer definitions", () => {
	it.each([true, false])("等待操作员授权，超时只撤销本次未派发的任务：%s", async (approved) => {
		const { host, pending, reading } = fixture();
		pending.add("scheduler-task");
		pending.add("unrelated");
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const started = host("automation")(debugId, { ...options, phase: "scheduler" });
			const outcome = started.catch((error: Error) => error.message);
			await reading;
			clock.mockReturnValue(now + (approved ? 11_000 : 181_000));
			if (approved) pending.delete("scheduler-task");
			if (approved) expect(await outcome).toMatchObject({ schedulerSessionId: "scheduler" });
			else expect(await outcome).toMatch(/Timed out/);
			expect([...pending]).toEqual(["unrelated"]);
		} finally {
			clock.mockRestore();
		}
	});
	it("prepares only, then starts separately approved consumers, proving each dispatch before handoff", async () => {
		const { host } = fixture();
		const first = host("knowledge");
		const trace: string[] = [];
		const { consumers, sessions } = await runRuntimeCanaryConsumers(
			first,
			{ ...options, conversation },
			async (phase, active) => {
				trace.push(`${phase}:${active.map(({ id }) => id).join(",")}`);
				if (phase === "conversation") return host("automation");
				if (phase === "scheduler") return host("batch");
				return host("knowledge");
			},
			async (prompt) => {
				trace.push(prompt);
			},
		);
		expect(trace).toEqual([
			"conversation:conversation",
			RUNTIME_CANARY_SCHEDULER_PROMPT,
			"scheduler:conversation,scheduler",
			RUNTIME_CANARY_BATCH_PROMPT,
			"batch:conversation,scheduler,batch-task-first",
		]);
		expect(consumers).toMatchObject({
			schedulerSessionId: "scheduler",
			batchActiveTaskId: taskIds[0],
			batchQueuedTaskId: taskIds[1],
		});
		expect(sessions[2].path).toBe("batch.pi/session.sqlite");
		await expect(first(debugId, { ...options, phase: "prepare" })).rejects.toThrow("already started");
	});

	it("rejects implicit, combined, mismatched or foreign scopes before any effect", async () => {
		const { host, scheduler, batch } = fixture();
		await expect(host("automation")(debugId, { ...options, batchSourceDirectories: folders })).rejects.toThrow(
			"input is invalid",
		);
		for (const flags of [[], ["automation", "batch"], ["batch"]])
			await expect(host(...flags)(debugId, { ...options, phase: "scheduler" })).rejects.toThrow("Separate managed");
		await expect(host("knowledge")(debugId, { ...options, phase: "prepare", workspace: "foreign" })).rejects.toThrow(
			"Unexpected Canary project",
		);
		expect(scheduler.createTask).not.toHaveBeenCalled();
		expect(batch.createProject).not.toHaveBeenCalled();
	});

	it("refuses a changed plan, foreign queued job and denied service authorization", async () => {
		const { host, batch, queuedTaskIds } = fixture();
		const input = { ...options, phase: "batch", plan };
		await expect(
			host("batch")(debugId, { ...input, plan: { ...plan, taskIds: [...taskIds].reverse() } }),
		).rejects.toThrow("plan changed");
		expect(batch.startProject).not.toHaveBeenCalled();
		batch.startProject.mockRejectedValueOnce(new Error("authorization denied"));
		await expect(host("batch")(debugId, input)).rejects.toThrow("authorization denied");
		queuedTaskIds[0] = "another-project";
		await expect(host("batch")(debugId, input)).rejects.toThrow("Unexpected Canary batch execution");
	});

	it("stops before Batch if Scheduler dispatch was not observed", async () => {
		const { host, batch } = fixture();
		await expect(
			runRuntimeCanaryConsumers(
				host("knowledge"),
				{ ...options, conversation },
				async () => host("automation"),
				async () => {
					throw new Error("no dispatch");
				},
			),
		).rejects.toThrow("no dispatch");
		expect(batch.startProject).not.toHaveBeenCalled();
	});
});
