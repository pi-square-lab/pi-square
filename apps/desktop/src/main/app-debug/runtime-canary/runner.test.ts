import { describe, expect, it, vi } from "vitest";
import {
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_QUESTION,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SECOND_PROMPT,
	runtimeCanaryKnowledgeContractSchema,
	runtimeCanarySuccessEnvelopeSchema,
} from "./contracts.js";
import {
	abortRuntimeCanaryQuestion,
	knowledgeRounds,
	runRuntimeCanaryConversation,
	runRuntimeCanaryRestartedConversation,
	scheduleRuntimeCanaryQuit,
	startRuntimeCanaryQuestion,
	verifyKnowledgeProviderFailure,
	verifyRuntimeCanaryRestart,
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

	it("only continues an attested window session, never grants Debug the right to create it", async () => {
		const invokeDebug = vi.fn(async (debugId: string, input: unknown) => {
			if (debugId === "runtime-canary.evidence") {
				expect(input).toEqual({ kind: "initial" });
				return [{ id: sessionId, path: sessionPath, kind: "initial" }];
			}
			if (debugId === "conversation.list") return [{ sessionPath, cwd }];
			if (debugId === "conversation.continue") {
				expect(input).toEqual({
					sessionPath,
					prompt: RUNTIME_CANARY_SECOND_PROMPT,
					modelKey: "runtime-canary/runtime-canary-model",
					executionMode: "sandbox",
					timeoutMs: 30_000,
				});
				return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_SECOND", 4);
			}
			throw new Error(`Unexpected Debug call: ${debugId}`);
		});
		const options = { cwd, modelKey: "runtime-canary/runtime-canary-model" };
		await expect(runRuntimeCanaryConversation(invokeDebug, options)).resolves.toEqual({ sessionId, sessionPath });
		await expect(runRuntimeCanaryConversation(async () => [], options)).rejects.toThrow();
		await expect(
			runRuntimeCanaryConversation(async () => [{ id: sessionId, path: sessionPath, kind: "skill" }], options),
		).rejects.toThrow();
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

	const options = { cwd, sessionId, sessionPath, modelKey: "runtime-canary/runtime-canary-model" };

	it("第五代遇到待答必须停下，不代答、取消或继续请求 MCP", async () => {
		const actions: string[] = [];
		const invoke = async (id: string) => {
			actions.push(id);
			if (id === "conversation.answer") return completed(questionOperationId, "DESKTOP_PROCESS_CANARY_RESTARTED", 8);
			if (id === "conversation.list") return [{ sessionPath, cwd }];
			if (actions.length > 1) return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_MCP", 12);
			return pending;
		};
		await expect(runRuntimeCanaryRestartedConversation(invoke, options)).rejects.toThrow();
		expect(actions).toEqual(["conversation.continue"]);
	});

	it("第五代 MCP 回执必须仍属于原工作区", async () => {
		const invoke = async (id: string, input: unknown) => {
			if (id === "conversation.list") return [{ sessionPath, cwd }];
			if ((input as { prompt: string }).prompt === RUNTIME_CANARY_MCP_PROMPT) {
				return { ...completed(questionOperationId, "DESKTOP_PROCESS_CANARY_MCP", 10), cwd: "other" };
			}
			return completed(continueOperationId, "DESKTOP_PROCESS_CANARY_RESTARTED", 6);
		};
		await expect(runRuntimeCanaryRestartedConversation(invoke, options)).rejects.toThrow("MCP continuation");
	});

	it("第四代只有原操作和原项目会话的 aborted 才能证明中止", async () => {
		await expect(abortRuntimeCanaryQuestion(questionInvoker(), options)).resolves.toEqual(pending);
		for (const terminal of [
			completed(questionOperationId, "", 6),
			{ ...aborted, operationId: createOperationId },
			{ ...aborted, sessionPath: "other" },
			{ ...aborted, sessionId: "other" },
			{ ...aborted, cwd: "other" },
		]) {
			await expect(abortRuntimeCanaryQuestion(questionInvoker({ terminal }), options)).rejects.toThrow();
		}
	});

	it("第四代交接前须只读复核原待答，不能采信已完成、换题或错会话的旧凭据", async () => {
		await expect(startRuntimeCanaryQuestion(questionInvoker(), options)).resolves.toEqual(pending);
		for (const observed of [
			completed(questionOperationId, "", 6),
			aborted,
			{ ...pending, operationId: createOperationId },
			{ ...pending, interaction: { ...pending.interaction, id: continueOperationId } },
			{ ...pending, sessionId: "other" },
			{ ...pending, sessionPath: "other" },
			{ ...pending, cwd: "other" },
		]) {
			await expect(startRuntimeCanaryQuestion(questionInvoker({ observed }), options)).rejects.toThrow();
		}
	});

	it("交接准备后待答变化时不发送退出请求，仍是原题才允许退出", async () => {
		const actions: string[] = [];
		let current: unknown = pending;
		const invoke = async (id: string, input: unknown) => {
			actions.push(id);
			if (id === "lifecycle.quit") return { status: "scheduled", delayMs: 75 };
			return questionInvoker({ observed: current })(id, input);
		};
		const question = await startRuntimeCanaryQuestion(invoke, options);
		for (const changed of [
			aborted,
			{ ...pending, interaction: { ...pending.interaction, id: continueOperationId } },
		]) {
			current = changed;
			await expect(scheduleRuntimeCanaryQuit(invoke, question)).rejects.toThrow();
		}
		expect(actions).not.toContain("lifecycle.quit");
		current = pending;
		await expect(scheduleRuntimeCanaryQuit(invoke, question)).resolves.toBe(75);
		expect(actions.slice(-2)).toEqual(["conversation.wait", "lifecycle.quit"]);
	});

	it("拒绝其他会话的相同问题及夹带的额外问题", async () => {
		await expect(startRuntimeCanaryQuestion(questionInvoker(), { ...options, sessionId: "foreign" })).rejects.toThrow(
			"expected ask_user_question",
		);
		const extra = {
			...pending,
			interaction: { ...pending.interaction, questions: [...pending.interaction.questions, { question: "other" }] },
		};
		await expect(startRuntimeCanaryQuestion(async () => extra, options)).rejects.toThrow();
	});

	it("only continues after the original host confirms the previous process exited and released its locks", () => {
		const before = {
			workspaceId: "workspace",
			hostPid: 1,
			desktopPid: 3,
			desktopGeneration: 2,
			cdpPort: 3000,
			runtimeCanary: {
				piSquareHome: "home",
				agentDir: "agent",
				workspace: cwd,
				providerBaseUrl: "http://127.0.0.1:1234",
				requestLogPath: "requests",
				installedCliPath: "cli",
				modelKey: "runtime-canary/runtime-canary-model" as const,
				batchSourceDirectories: ["a", "b"] as [string, string],
				knowledgeRoot: "knowledge",
				knowledgeSourceHash: "source",
				providerPid: 8,
				exitReportPath: "exit",
				restartRequestPath: "request",
				restartReportPath: "report",
			},
		};
		const next = { ...before, desktopPid: 4, desktopGeneration: 3 };
		const report = {
			desktopPid: 3,
			desktopExitCode: 0,
			endpointRemoved: true,
			sessionLocksReleased: true,
			knowledgeRawsUnlocked: true,
		};
		const verify = (candidate = next, audit = report) => verifyRuntimeCanaryRestart(before, candidate, [2, 3], audit);
		expect(() => verify()).not.toThrow();
		const pids = runtimeCanarySuccessEnvelopeSchema.shape.result.shape.desktopProcessIds;
		expect(pids.parse([2, 3, 4, 5, 6])).toEqual([2, 3, 4, 5, 6]);
		expect(pids.safeParse([2, 3, 4, 5]).success).toBe(false);
		expect(pids.safeParse([2, 3]).success).toBe(false);
		expect(pids.safeParse([2, 3, 4, 5, 2]).success).toBe(false);
		for (const patch of [
			{ desktopPid: 2 },
			{ hostPid: 5 },
			{ desktopGeneration: 4 },
			{ runtimeCanary: { ...before.runtimeCanary, piSquareHome: "other" } },
		])
			expect(() => verify({ ...next, ...patch })).toThrow("Unverified");
		for (const patch of [
			{ desktopPid: 2 },
			{ desktopExitCode: 1 },
			{ endpointRemoved: false },
			{ sessionLocksReleased: false },
			{ knowledgeRawsUnlocked: false },
		])
			expect(() => verify(next, { ...report, ...patch })).toThrow("Unverified");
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

const aborted = { operationId: questionOperationId, sessionId, sessionPath, cwd, status: "aborted" };
const pending = {
	...aborted,
	status: "input_required",
	interaction: { id: interactionId, type: "ask_user_question", questions: [{ question: RUNTIME_CANARY_QUESTION }] },
};

function questionInvoker({ observed = pending, terminal = aborted }: { observed?: unknown; terminal?: unknown } = {}) {
	return async (debugId: string, input: unknown) => {
		if (debugId === "conversation.continue") {
			expect(input).toMatchObject({ sessionPath, prompt: RUNTIME_CANARY_QUESTION_PROMPT });
			return pending;
		}
		expect(input).toEqual({ operationId: questionOperationId });
		if (debugId === "conversation.wait") return observed;
		if (debugId === "conversation.abort") return terminal;
		throw new Error(`Unexpected Debug call: ${debugId}`);
	};
}
