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
	runRuntimeCanaryConversation,
	runRuntimeCanaryRestartedConversation,
	scheduleRuntimeCanaryQuit,
	startRuntimeCanaryConsumers,
	startRuntimeCanaryQuestion,
	verifyKnowledgeNoPageTurn,
	verifyKnowledgeProviderFailure,
} from "./runner.js";

const sessionId = "00000000-0000-4000-8000-000000000001";
const createOperationId = "00000000-0000-4000-8000-000000000002";
const continueOperationId = "00000000-0000-4000-8000-000000000003";
const questionOperationId = "00000000-0000-4000-8000-000000000004";
const interactionId = "00000000-0000-4000-8000-000000000005";
const cwd = "C:/runtime-canary/workspace";
const sessionPath = `${cwd}/.pi-square/sessions/session.jsonl`;

describe("Runtime Canary runner", () => {
	it("requires both the specific failed action and its own 500 processing turn before the no-page scan", () => {
		const message = "500 Runtime Canary Knowledge provider failure";
		const code = "AI_TRANSPORT_FAILED";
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
		const turn = (source: string, assistant: object, terminal: object) =>
			[
				{ type: "turn.started" },
				{
					type: "message.appended",
					message: { role: "user", content: [{ type: "text", text: `Process runtime-canary/${source}.md` }] },
				},
				{
					type: "message.appended",
					message: { role: "assistant", model: "runtime-canary-model", provider: "runtime-canary", ...assistant },
				},
				terminal,
			]
				.map((event) => JSON.stringify({ event: { turnId: "original", ...event } }))
				.join("\n");
		const provider = turn(
			"failure",
			{ stopReason: "error", errorMessage: message, failure: { code, message, statusCode: 500 } },
			{ type: "turn.failed", error: { code, message, details: { statusCode: 500 } } },
		);
		const noPage = turn(
			"no-page",
			{ stopReason: "stop", content: [{ type: "text", text: "DESKTOP_PROCESS_CANARY_KNOWLEDGE_NO_PAGE" }] },
			{ type: "turn.completed" },
		);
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
			noPage,
			provider.replace("failure.md", "other.md"),
			provider.replace("original", "other"),
			provider.replace("500 Runtime", "503 Runtime"),
			provider.replace("turn.failed", "turn.completed"),
		]) {
			expect(() => verifyKnowledgeProviderFailure(failed, record, 0)).toThrow();
		}
		expect(() => verifyKnowledgeProviderFailure(failed, provider, 1)).toThrow();
		expect(() => verifyKnowledgeNoPageTurn(noPage)).not.toThrow();
		expect(() => verifyKnowledgeNoPageTurn(provider)).toThrow();
		expect(() => verifyKnowledgeNoPageTurn(noPage.replace("turn.completed", "turn.cancelled"))).toThrow();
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
		const notifications = [start, end, start, statuses, statuses, end];
		expect(shape.notifications.parse(notifications)).toEqual(notifications);
		expect(shape.notifications.safeParse([start, statuses, end, start, statuses, end]).success).toBe(false);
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
				schedulerSessionPath: "C:/sessions/scheduler.jsonl",
				batchProjectId: "batch-project",
				batchActiveTaskId: "batch-active",
				batchQueuedTaskId: "batch-queued",
				batchSessionId: "batch-session",
				batchSessionPath: "C:/sessions/batch.jsonl",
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
