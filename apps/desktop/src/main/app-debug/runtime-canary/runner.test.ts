import { describe, expect, it, vi } from "vitest";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_QUESTION,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SECOND_PROMPT,
	runtimeCanaryKnowledgeContractSchema,
} from "./contracts.js";
import {
	knowledgeRounds,
	runRuntimeCanaryConversation,
	runRuntimeCanaryRestartedConversation,
	scheduleRuntimeCanaryQuit,
	startRuntimeCanaryConsumers,
	startRuntimeCanaryQuestion,
	verifyKnowledgeProviderFailure,
} from "./runner.js";

const sessionId = "00000000-0000-4000-8000-000000000001";
const createOperationId = "00000000-0000-4000-8000-000000000002";
const continueOperationId = "00000000-0000-4000-8000-000000000003";
const questionOperationId = "00000000-0000-4000-8000-000000000004";
const interactionId = "00000000-0000-4000-8000-000000000005";
const cwd = "C:/runtime-canary/workspace";
const sessionPath = `${cwd}/.pi-square/sessions/fixture.pi/session.sqlite`;

describe("Runtime Canary runner", () => {
	it("requires both the specific failed action and its own 500 processing turn before the no-page scan", () => {
		const provider = {
			source: "runtime-canary/failure.md",
			statusCode: 500,
			message: "Runtime Canary Knowledge provider failure",
		};
		const failed = {
			code: 4,
			stderr: "",
			stdout: JSON.stringify({
				ok: false,
				error: {
					code: "PLUGIN_ACTION_FAILED",
					message:
						"Error invoking remote method 'pi-square:plugins:capabilities:knowledge:processing:scan': CapabilityError: rejected",
				},
			}),
		};
		expect(verifyKnowledgeProviderFailure(failed, provider, 0)).toMatchObject({
			exitCode: 4,
			statusCode: 500,
			penalizedFiles: 0,
		});
		for (const result of [
			{ ...failed, code: 0 },
			{ ...failed, stderr: "unexpected" },
			{ ...failed, stdout: failed.stdout.replace("scan'", "other'") },
			{ ...failed, stdout: failed.stdout.replace("CapabilityError", "TimeoutError") },
			{ ...failed, stdout: failed.stdout.replace("PLUGIN_ACTION_FAILED", "OTHER_FAILURE") },
		]) {
			expect(() => verifyKnowledgeProviderFailure(result, provider, 0)).toThrow();
		}
		for (const record of [
			{ ...provider, statusCode: 503 },
			{ ...provider, source: "other" },
			{ ...provider, message: "other" },
			"old record",
		]) {
			expect(() => verifyKnowledgeProviderFailure(failed, record, 0)).toThrow();
		}
		expect(() => verifyKnowledgeProviderFailure(failed, provider, 1)).toThrow();
	});

	it("matches each managed round by ID, not scan order or text from a prior run", async () => {
		const rows = [
			{ id: sessionId, kind: "success" },
			{ id: createOperationId, kind: "aborted" },
			{ id: continueOperationId, kind: "providerFailure" },
		];
		const previous = [sessionId, createOperationId];
		await expect(knowledgeRounds(async () => [...rows].reverse(), previous)).resolves.toEqual([
			...previous,
			continueOperationId,
		]);
		for (const invalid of [
			rows.slice(0, 2),
			[...rows, rows[2]],
			[rows[0], rows[1], { ...rows[2], id: sessionId }],
			[rows[0], rows[1], { ...rows[2], kind: "noPage" }],
		]) {
			await expect(knowledgeRounds(async () => invalid, previous)).rejects.toThrow();
		}
		await expect(knowledgeRounds(async () => rows, previous.reverse())).rejects.toThrow();
	});

	it("distinguishes an HTTP failure from a completed round with one unprocessed file", () => {
		const scan = { operation: "scan-now", skipped: false };
		const scans = {
			success: scan,
			aborted: scan,
			providerFailure: {
				exitCode: 4,
				code: "PLUGIN_ACTION_FAILED",
				statusCode: 500,
				failureCode: "AI_TRANSPORT_FAILED",
				penalizedFiles: 0,
			},
			noPage: scan,
		};
		const { shape } = runtimeCanaryKnowledgeContractSchema;
		const lifecycle = {
			desktopRestarted: true,
			sessionLocksReleased: true,
			rawsUnlocked: true,
			endpointRemoved: true,
			providerStopped: true,
			desktopExitCode: 0,
		};
		expect(shape.lifecycle.parse(lifecycle)).toEqual(lifecycle);
		for (const field of Object.keys(lifecycle)) {
			expect(
				shape.lifecycle.safeParse({ ...lifecycle, [field]: field === "desktopExitCode" ? 1 : false }).success,
			).toBe(false);
		}
		expect(shape.scans.parse(scans)).toEqual(scans);
		expect(shape.scans.safeParse({ ...scans, providerFailure: scan }).success).toBe(false);
		expect(shape.processingRecordCount.safeParse(3).success).toBe(false);
		expect(shape.processingRecordCount.parse(4)).toBe(4);
		const failure = { sourcePath: "runtime-canary/no-page.md", attempts: 1, quarantined: false };
		expect(shape.failure.parse(failure)).toEqual(failure);
		expect(shape.failure.safeParse({ ...failure, attempts: 2 }).success).toBe(false);
		expect(shape.failure.safeParse({ ...failure, sourcePath: "runtime-canary/failure.md" }).success).toBe(false);
		const metrics = {
			processingRounds: 4,
			manualScanCount: 4,
			filesFailed: 0,
			filesProcessed: 1,
			processingInputTokens: 1,
			processingOutputTokens: 1,
		};
		expect(shape.monitor.parse(metrics)).toEqual(metrics);
		expect(shape.monitor.safeParse({ ...metrics, filesFailed: 1 }).success).toBe(false);
		expect(shape.monitor.safeParse({ ...metrics, manualScanCount: 3 }).success).toBe(false);
		const start = { type: "processing", value: true };
		const end = { type: "processing", value: false };
		const statuses = { type: "statuses" };
		const notifications = [start, statuses, end, start, statuses, statuses, end];
		expect(shape.notifications.parse(notifications)).toEqual(notifications);
		expect(shape.notifications.safeParse([start, end, start, statuses, statuses, end]).success).toBe(false);
		expect(shape.notifications.safeParse([start, end, start, end]).success).toBe(false);
	});

	it("drives create, continue, list, question and abort through existing Debug capabilities", async () => {
		const invokeDebug = vi.fn(async (debugId: string, input: unknown) => {
			if (debugId === "conversation.create") {
				return completed(createOperationId, "DESKTOP_PROCESS_CANARY_FIRST", 2);
			}
			if (debugId === "conversation.list") return [{ sessionPath, cwd }];
			if (debugId === "conversation.abort") {
				return { operationId: questionOperationId, sessionPath, status: "aborted" };
			}
			const prompt = (input as { prompt?: string }).prompt;
			if (prompt === RUNTIME_CANARY_SECOND_PROMPT) {
				return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_SECOND", 4);
			}
			if (prompt === RUNTIME_CANARY_QUESTION_PROMPT) {
				return {
					operationId: questionOperationId,
					sessionId,
					sessionPath,
					cwd,
					status: "input_required",
					interaction: {
						id: interactionId,
						type: "ask_user_question",
						questions: [{ question: RUNTIME_CANARY_QUESTION }],
					},
				};
			}
			throw new Error(`Unexpected Debug call: ${debugId}`);
		});

		await expect(
			runRuntimeCanaryConversation(invokeDebug, {
				cwd,
				modelKey: "runtime-canary/runtime-canary-model",
			}),
		).resolves.toEqual({ sessionId, sessionPath, questionOperationId });
		expect(invokeDebug).toHaveBeenCalledTimes(5);
		expect(invokeDebug.mock.calls[0]?.[1]).toMatchObject({ prompt: RUNTIME_CANARY_FIRST_PROMPT });
		for (const [id, input] of invokeDebug.mock.calls) {
			if (id === "conversation.create" || id === "conversation.continue")
				expect(input).toMatchObject({ executionMode: "sandbox" });
		}
	});

	it("validates the graceful quit acknowledgement", async () => {
		const invokeDebug = vi.fn(async () => ({ status: "scheduled", delayMs: 75 }));
		await expect(scheduleRuntimeCanaryQuit(invokeDebug)).resolves.toBe(75);
	});

	it("continues the same session and MCP tool loop after a Desktop process restart", async () => {
		const invokeDebug = vi.fn(async (debugId: string, input: unknown) => {
			if (debugId === "conversation.list") return [{ sessionPath, cwd }];
			const prompt = (input as { prompt?: string }).prompt;
			if (prompt === RUNTIME_CANARY_RESTART_PROMPT) {
				return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_RESTARTED", 6);
			}
			if (prompt === RUNTIME_CANARY_MCP_PROMPT) {
				return completed(questionOperationId, "DESKTOP_PROCESS_CANARY_MCP", 10);
			}
			throw new Error(`Unexpected Debug call: ${debugId}`);
		});

		await expect(
			runRuntimeCanaryRestartedConversation(invokeDebug, {
				sessionId,
				sessionPath,
				cwd,
				modelKey: "runtime-canary/runtime-canary-model",
			}),
		).resolves.toEqual({ sessionId, sessionPath, messageCount: 10 });
		expect(invokeDebug).toHaveBeenCalledTimes(3);
		expect(invokeDebug.mock.calls[0]?.[1]).toMatchObject({
			prompt: RUNTIME_CANARY_RESTART_PROMPT,
			executionMode: "sandbox",
		});
	});

	it("resolves a pending question recovered from the first Desktop process before continuing", async () => {
		const invokeDebug = vi.fn(async (debugId: string, input: unknown) => {
			if (debugId === "conversation.answer") {
				return completed(questionOperationId, "DESKTOP_PROCESS_CANARY_RESTARTED", 8);
			}
			if (debugId === "conversation.list") return [{ sessionPath, cwd }];
			const prompt = (input as { prompt?: string }).prompt;
			if (prompt === RUNTIME_CANARY_RESTART_PROMPT) {
				return {
					operationId: questionOperationId,
					sessionId,
					sessionPath,
					cwd,
					status: "input_required",
					interaction: {
						id: interactionId,
						type: "ask_user_question",
						questions: [{ question: RUNTIME_CANARY_QUESTION }],
					},
				};
			}
			if (prompt === RUNTIME_CANARY_MCP_PROMPT) {
				return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_MCP", 12);
			}
			throw new Error(`Unexpected Debug call: ${debugId}`);
		});

		await expect(
			runRuntimeCanaryRestartedConversation(invokeDebug, {
				sessionId,
				sessionPath,
				cwd,
				modelKey: "runtime-canary/runtime-canary-model",
			}),
		).resolves.toEqual({ sessionId, sessionPath, messageCount: 12 });
		expect(invokeDebug).toHaveBeenCalledTimes(4);
		expect(invokeDebug.mock.calls[1]).toEqual([
			"conversation.answer",
			{ operationId: questionOperationId, interactionId, cancelled: true },
		]);
	});

	it("accepts completion when question cancellation wins the abort race", async () => {
		const invokeDebug = createCompletedAbortInvoker();
		await expect(
			runRuntimeCanaryConversation(invokeDebug, {
				cwd,
				modelKey: "runtime-canary/runtime-canary-model",
			}),
		).resolves.toMatchObject({ sessionId, sessionPath, questionOperationId });
	});

	it("starts a pending interaction and background consumers without bypassing Debug CLI contracts", async () => {
		const invokeDebug = vi.fn(async (debugId: string) => {
			if (debugId === "conversation.continue") {
				return {
					operationId: questionOperationId,
					sessionId,
					sessionPath,
					cwd,
					status: "input_required",
					interaction: {
						id: interactionId,
						type: "ask_user_question",
						questions: [{ question: RUNTIME_CANARY_QUESTION }],
					},
				};
			}
			return {
				schedulerTaskId: "scheduler-task",
				schedulerSessionId: "scheduler-session",
				schedulerSessionPath: "C:/sessions/scheduler.pi/session.sqlite",
				batchProjectId: "batch-project",
				batchActiveTaskId: "batch-active",
				batchQueuedTaskId: "batch-queued",
				batchSessionId: "batch-session",
				batchSessionPath: "C:/sessions/batch.pi/session.sqlite",
			};
		});

		await expect(
			startRuntimeCanaryQuestion(invokeDebug, {
				sessionPath,
				modelKey: "runtime-canary/runtime-canary-model",
			}),
		).resolves.toEqual({ operationId: questionOperationId, sessionPath });
		await expect(
			startRuntimeCanaryConsumers(invokeDebug, {
				workspace: cwd,
				modelKey: "runtime-canary/runtime-canary-model",
				batchSourceDirectories: ["C:/source-one", "C:/source-two"],
			}),
		).resolves.toMatchObject({
			schedulerSessionId: "scheduler-session",
			batchSessionId: "batch-session",
			batchQueuedTaskId: "batch-queued",
		});
		expect(invokeDebug).toHaveBeenCalledTimes(2);
	});
});

function completed(operationId: string, assistantText: string, messageCount: number) {
	return {
		operationId,
		sessionId,
		sessionPath,
		cwd,
		status: "completed",
		stopReason: "stop",
		assistantText,
		messageCount,
	};
}

function createCompletedAbortInvoker() {
	return vi.fn(async (debugId: string, input: unknown) => {
		if (debugId === "conversation.create") {
			return completed(createOperationId, "DESKTOP_PROCESS_CANARY_FIRST", 2);
		}
		if (debugId === "conversation.list") return [{ sessionPath, cwd }];
		if (debugId === "conversation.abort") return completed(questionOperationId, "", 6);
		const prompt = (input as { prompt?: string }).prompt;
		if (prompt === RUNTIME_CANARY_SECOND_PROMPT) {
			return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_SECOND", 4);
		}
		if (prompt === RUNTIME_CANARY_QUESTION_PROMPT) {
			return {
				operationId: questionOperationId,
				sessionId,
				sessionPath,
				cwd,
				status: "input_required",
				interaction: {
					id: interactionId,
					type: "ask_user_question",
					questions: [{ question: RUNTIME_CANARY_QUESTION }],
				},
			};
		}
		throw new Error(`Unexpected Debug call: ${debugId}`);
	});
}
