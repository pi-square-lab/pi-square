import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { PLUGIN_CAPABILITY_CHANNELS } from "../../../shared/plugin-capability-ipc.js";
import {
	canaryProviderFailureSchema,
	RUNTIME_CANARY_BATCH_PROMPT,
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_QUESTION,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
	RUNTIME_CANARY_SECOND_PROMPT,
	type RuntimeCanaryHostState,
	type RuntimeCanaryRestartReport,
	runtimeCanaryBatchSchema,
	runtimeCanaryKnowledgeContractSchema,
	runtimeCanaryPlanSchema,
	runtimeCanarySchedulerSchema,
} from "./contracts.js";

const scanFailureSchema = z
	.object({
		ok: z.literal(false),
		error: z
			.object({
				code: z.literal("PLUGIN_ACTION_FAILED"),
				// HTTP 状态仅由回环端点证明，历史只含脱敏的传输错误码。
				message: z
					.string()
					.refine(
						(value) =>
							/^[^'\r\n]*'([^']+)': CapabilityError: [^\r\n]+$/.exec(value)?.[1] ===
							PLUGIN_CAPABILITY_CHANNELS.KNOWLEDGE_PROCESSING_SCAN,
					),
			})
			.strict(),
	})
	.strict();

const outcomes = ["success", "aborted", "providerFailure", "noPage"] as const;
const evidence = z.array(z.strictObject({ id: z.uuid(), kind: z.enum(outcomes) })).max(4);

export async function knowledgeRounds(invoke: RuntimeCanaryDebugInvoker, previous: readonly string[]) {
	const rows = evidence.parse(await invoke("runtime-canary.evidence", { kind: "knowledge" }));
	const ids = outcomes.slice(0, rows.length).map((kind) => rows.find((row) => row.kind === kind)?.id);
	if (
		rows.length !== previous.length + 1 ||
		new Set(ids).size !== ids.length ||
		previous.some((id, i) => ids[i] !== id)
	)
		throw new Error("Unexpected Canary knowledge round sequence");
	return z.array(z.uuid()).parse(ids);
}

export function verifyKnowledgeProviderFailure(
	result: { code: number; stdout: string; stderr: string },
	injection: unknown,
	penalizedFiles: number,
) {
	if (result.code !== 4 || result.stderr !== "") throw new Error("Expected Runtime Canary Knowledge CLI failure");
	const { error } = scanFailureSchema.parse(JSON.parse(result.stdout));
	const { statusCode } = canaryProviderFailureSchema.parse(injection);
	return runtimeCanaryKnowledgeContractSchema.shape.scans.shape.providerFailure.parse({
		exitCode: result.code,
		code: error.code,
		statusCode,
		failureCode: "AI_TRANSPORT_FAILED",
		penalizedFiles,
	});
}

const completedOperationSchema = z
	.object({
		operationId: z.uuid(),
		sessionId: z.string().min(1),
		sessionPath: z.string().min(1),
		cwd: z.string().min(1),
		status: z.literal("completed"),
		assistantText: z.string(),
		messageCount: z.number().int().nonnegative(),
	})
	.loose();

const inputRequiredOperationSchema = z
	.object({
		operationId: z.uuid(),
		sessionId: z.string().min(1),
		sessionPath: z.string().min(1),
		cwd: z.string().min(1),
		status: z.literal("input_required"),
		interaction: z
			.object({
				id: z.uuid(),
				type: z.literal("ask_user_question"),
				questions: z.array(z.object({ question: z.string() }).loose()).min(1),
			})
			.loose(),
	})
	.loose();

const terminalOperationSchema = z.discriminatedUnion("status", [
	z
		.object({
			operationId: z.uuid(),
			sessionPath: z.string().min(1),
			status: z.literal("aborted"),
		})
		.loose(),
	completedOperationSchema,
]);
const resumableOperationSchema = z.discriminatedUnion("status", [
	completedOperationSchema,
	inputRequiredOperationSchema,
]);

const sessionSummarySchema = z.object({ sessionPath: z.string().min(1), cwd: z.string().min(1) }).loose();
const quitResultSchema = z.object({ status: z.literal("scheduled"), delayMs: z.number().int().positive() }).strict();

export type RuntimeCanaryDebugInvoker = (debugId: string, input: unknown) => Promise<unknown>;

export interface RuntimeCanaryConversationResult {
	readonly sessionId: string;
	readonly sessionPath: string;
	readonly questionOperationId: string;
}

export interface RuntimeCanaryPendingQuestion {
	readonly operationId: string;
	readonly sessionPath: string;
}

export interface RuntimeCanaryRestartResult {
	readonly sessionId: string;
	readonly sessionPath: string;
	readonly messageCount: number;
}

export async function runRuntimeCanaryConversation(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: { readonly cwd: string; readonly modelKey: string },
): Promise<RuntimeCanaryConversationResult> {
	const common = {
		executionMode: "sandbox" as const,
		modelKey: options.modelKey,
		timeoutMs: 30_000,
	};
	const created = completedOperationSchema.parse(
		await invokeDebug("conversation.create", {
			cwd: options.cwd,
			prompt: RUNTIME_CANARY_FIRST_PROMPT,
			...common,
		}),
	);
	if (created.assistantText !== "DESKTOP_PROCESS_CANARY_FIRST") {
		throw new Error(`Unexpected first Runtime Canary response: ${created.assistantText}`);
	}

	const continued = completedOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: created.sessionPath,
			prompt: RUNTIME_CANARY_SECOND_PROMPT,
			...common,
		}),
	);
	if (
		continued.sessionId !== created.sessionId ||
		continued.sessionPath !== created.sessionPath ||
		continued.assistantText !== "DESKTOP_PROCESS_CANARY_SECOND"
	) {
		throw new Error("Runtime Canary continuation did not preserve the session identity and response");
	}

	const sessions = z
		.array(sessionSummarySchema)
		.parse(await invokeDebug("conversation.list", { cwd: options.cwd, limit: 20 }));
	if (!sessions.some((session) => session.sessionPath === created.sessionPath && session.cwd === options.cwd)) {
		throw new Error("Runtime Canary session was not returned by conversation.list");
	}

	const question = await startRuntimeCanaryQuestion(invokeDebug, {
		sessionPath: created.sessionPath,
		modelKey: options.modelKey,
		timeoutMs: common.timeoutMs,
	});

	const terminal = terminalOperationSchema.parse(
		await invokeDebug("conversation.abort", { operationId: question.operationId }),
	);
	if (terminal.operationId !== question.operationId || terminal.sessionPath !== created.sessionPath) {
		throw new Error("Runtime Canary abort did not preserve the operation and session identity");
	}

	return {
		sessionId: created.sessionId,
		sessionPath: created.sessionPath,
		questionOperationId: question.operationId,
	};
}

export async function runRuntimeCanaryRestartedConversation(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: {
		readonly sessionId: string;
		readonly sessionPath: string;
		readonly cwd: string;
		readonly modelKey: string;
	},
): Promise<RuntimeCanaryRestartResult> {
	const common = {
		executionMode: "sandbox" as const,
		modelKey: options.modelKey,
		timeoutMs: 30_000,
	};
	const restartAttempt = resumableOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: options.sessionPath,
			prompt: RUNTIME_CANARY_RESTART_PROMPT,
			...common,
		}),
	);
	if (
		restartAttempt.status === "input_required" &&
		!restartAttempt.interaction.questions.some((item) => item.question === RUNTIME_CANARY_QUESTION)
	) {
		throw new Error("Restarted Runtime Canary recovered an unexpected pending interaction");
	}
	const restarted =
		restartAttempt.status === "input_required"
			? completedOperationSchema.parse(
					await invokeDebug("conversation.answer", {
						operationId: restartAttempt.operationId,
						interactionId: restartAttempt.interaction.id,
						cancelled: true,
					}),
				)
			: restartAttempt;
	if (
		restarted.sessionId !== options.sessionId ||
		restarted.sessionPath !== options.sessionPath ||
		restarted.cwd !== options.cwd ||
		restarted.assistantText !== "DESKTOP_PROCESS_CANARY_RESTARTED"
	) {
		throw new Error("Runtime Canary process restart did not preserve the session identity, cwd and response");
	}

	const mcp = completedOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: options.sessionPath,
			prompt: RUNTIME_CANARY_MCP_PROMPT,
			...common,
		}),
	);
	if (
		mcp.sessionId !== options.sessionId ||
		mcp.sessionPath !== options.sessionPath ||
		mcp.assistantText !== "DESKTOP_PROCESS_CANARY_MCP"
	) {
		throw new Error("Runtime Canary MCP continuation did not preserve the restarted session identity and response");
	}

	const sessions = z
		.array(sessionSummarySchema)
		.parse(await invokeDebug("conversation.list", { cwd: options.cwd, limit: 20 }));
	if (!sessions.some((session) => session.sessionPath === options.sessionPath && session.cwd === options.cwd)) {
		throw new Error("Restarted Runtime Canary session was not returned by conversation.list");
	}

	return {
		sessionId: mcp.sessionId,
		sessionPath: mcp.sessionPath,
		messageCount: mcp.messageCount,
	};
}

export async function startRuntimeCanaryQuestion(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: { readonly sessionPath: string; readonly modelKey: string; readonly timeoutMs?: number },
): Promise<RuntimeCanaryPendingQuestion> {
	const question = inputRequiredOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: options.sessionPath,
			prompt: RUNTIME_CANARY_QUESTION_PROMPT,
			executionMode: "sandbox",
			modelKey: options.modelKey,
			timeoutMs: options.timeoutMs ?? 30_000,
		}),
	);
	if (
		question.sessionPath !== options.sessionPath ||
		!question.interaction.questions.some((item) => item.question === RUNTIME_CANARY_QUESTION)
	) {
		throw new Error("Runtime Canary did not receive the expected ask_user_question interaction");
	}
	return { operationId: question.operationId, sessionPath: question.sessionPath };
}

export function verifyRuntimeCanaryRestart(
	previous: RuntimeCanaryHostState,
	candidate: RuntimeCanaryHostState,
	seenPids: readonly number[],
	report: RuntimeCanaryRestartReport,
) {
	if (
		report.desktopExitCode !== 0 ||
		report.desktopPid !== previous.desktopPid ||
		!report.endpointRemoved ||
		!report.sessionLocksReleased ||
		!report.knowledgeRawsUnlocked ||
		candidate.hostPid !== previous.hostPid ||
		candidate.workspaceId !== previous.workspaceId ||
		candidate.desktopGeneration !== previous.desktopGeneration + 1 ||
		seenPids.includes(candidate.desktopPid) ||
		!isDeepStrictEqual(candidate.runtimeCanary, previous.runtimeCanary)
	)
		throw new Error("Unverified Runtime Canary restart");
}

type CanaryPhase = "conversation" | "scheduler" | "batch";
export type CanarySession = { id: string; path: string };

/** 首代只登记计划。每次交锁成功后才能取得下一代的调用入口，最后一代才恢复原会话。 */
export async function runRuntimeCanaryConsumers(
	invoke: RuntimeCanaryDebugInvoker,
	options: { workspace: string; modelKey: string; conversation: CanarySession },
	restart: (phase: CanaryPhase, sessions: readonly CanarySession[]) => Promise<RuntimeCanaryDebugInvoker>,
	waitForRequest: (prompt: string) => Promise<void>,
) {
	const common = { workspace: options.workspace, modelKey: options.modelKey };
	const debugId = "runtime-canary.consumers.start";
	const plan = runtimeCanaryPlanSchema.parse(await invoke(debugId, { ...common, phase: "prepare" }));
	const schedulerHost = await restart("conversation", [options.conversation]);
	const scheduler = runtimeCanarySchedulerSchema.parse(
		await schedulerHost(debugId, { ...common, phase: "scheduler" }),
	);
	await waitForRequest(RUNTIME_CANARY_SCHEDULER_PROMPT);
	const projectSessions = [
		options.conversation,
		{ id: scheduler.schedulerSessionId, path: scheduler.schedulerSessionPath },
	];
	const batchHost = await restart("scheduler", projectSessions);
	const batch = runtimeCanaryBatchSchema.parse(await batchHost(debugId, { ...common, phase: "batch", plan }));
	if (
		batch.batchProjectId !== plan.batchProjectId ||
		batch.batchActiveTaskId !== plan.taskIds[0] ||
		batch.batchSessionId !== plan.taskIds[0] ||
		batch.batchQueuedTaskId !== plan.taskIds[1]
	)
		throw new Error("Unexpected Canary batch receipt");
	await waitForRequest(RUNTIME_CANARY_BATCH_PROMPT);
	const sessions = [...projectSessions, { id: batch.batchSessionId, path: batch.batchSessionPath }];
	const resumed = await restart("batch", sessions);
	return { resumed, sessions, consumers: { ...scheduler, ...batch } };
}

export async function scheduleRuntimeCanaryQuit(invokeDebug: RuntimeCanaryDebugInvoker): Promise<number> {
	const result = quitResultSchema.parse(await invokeDebug("lifecycle.quit", {}));
	return result.delayMs;
}
