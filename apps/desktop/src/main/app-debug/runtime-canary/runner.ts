import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { PLUGIN_CAPABILITY_CHANNELS } from "../../../shared/plugin-capability-ipc.js";
import {
	canaryProviderFailureSchema,
	RUNTIME_CANARY_BATCH_PROMPT,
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
import { verifyCanarySkillTurn } from "./skill-turn.js";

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

const operationIdentity = {
	operationId: z.uuid(),
	sessionId: z.string().min(1),
	sessionPath: z.string().min(1),
	cwd: z.string().min(1),
};
const completedOperationSchema = z.looseObject({
	...operationIdentity,
	status: z.literal("completed"),
	assistantText: z.string(),
	messageCount: z.number().int().nonnegative(),
});
const abortedOperationSchema = z.looseObject({ ...operationIdentity, status: z.literal("aborted") });
const inputRequiredOperationSchema = z.looseObject({
	...operationIdentity,
	status: z.literal("input_required"),
	interaction: z.looseObject({
		id: z.uuid(),
		type: z.literal("ask_user_question"),
		questions: z.tuple([z.looseObject({ question: z.literal(RUNTIME_CANARY_QUESTION) })]),
	}),
});

const sessionSummarySchema = z.object({ sessionPath: z.string().min(1), cwd: z.string().min(1) }).loose();
const quitResultSchema = z.object({ status: z.literal("scheduled"), delayMs: z.number().int().positive() }).strict();

export type RuntimeCanaryDebugInvoker = (debugId: string, input: unknown) => Promise<unknown>;

export interface RuntimeCanaryConversationResult {
	readonly sessionId: string;
	readonly sessionPath: string;
}

export type RuntimeCanaryPendingQuestion = z.infer<typeof inputRequiredOperationSchema>;

export interface RuntimeCanaryRestartResult {
	readonly sessionId: string;
	readonly sessionPath: string;
	readonly messageCount: number;
}

async function windowTurn(invoke: RuntimeCanaryDebugInvoker, kind: "initial" | "skill") {
	const receipt = z.tuple([z.strictObject({ kind: z.literal(kind), id: z.string().min(1), path: z.string().min(1) })]);
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const result = await invoke("runtime-canary.evidence", { kind });
		if (!z.strictObject({ pending: z.literal(true) }).safeParse(result).success) return receipt.parse(result)[0];
		await delay(250);
	}
	throw new Error("Unconfirmed Canary window turn");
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
	const { id, path } = await windowTurn(invokeDebug, "initial");
	const created = { sessionId: id, sessionPath: path };

	const continued = completedOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: created.sessionPath,
			prompt: RUNTIME_CANARY_SECOND_PROMPT,
			...common,
		}),
	);
	if (
		continued.cwd !== options.cwd ||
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

	return created;
}

export async function runRuntimeCanaryProject(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: { cwd: string; modelKey: string },
	requests: string,
) {
	verifyCanarySkillTurn(options.cwd, requests);
	const { id: sessionId, path: sessionPath } = await windowTurn(invokeDebug, "skill");
	const optionsForQuestion = { ...options, sessionId, sessionPath };
	const question = await abortRuntimeCanaryQuestion(invokeDebug, optionsForQuestion);
	const pending = await startRuntimeCanaryQuestion(invokeDebug, optionsForQuestion);
	if (pending.operationId === question.operationId) throw new Error("Reused Canary question");
	return {
		sessionId,
		sessionPath,
		questionOperationId: question.operationId,
		pending,
	};
}

export async function abortRuntimeCanaryQuestion(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: RuntimeCanaryConversationResult & { cwd: string; modelKey: string },
) {
	const question = await startRuntimeCanaryQuestion(invokeDebug, options);
	const terminal = abortedOperationSchema.parse(
		await invokeDebug("conversation.abort", { operationId: question.operationId }),
	);
	if (
		terminal.operationId !== question.operationId ||
		terminal.sessionPath !== options.sessionPath ||
		terminal.sessionId !== options.sessionId ||
		terminal.cwd !== options.cwd
	) {
		throw new Error("Runtime Canary abort did not preserve the operation and session identity");
	}
	return question;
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
	// 第五代只续问首代的 MCP 会话，不得代答或取消第四代普通项目的交互。
	const restarted = completedOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: options.sessionPath,
			prompt: RUNTIME_CANARY_RESTART_PROMPT,
			...common,
		}),
	);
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
		mcp.cwd !== options.cwd ||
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
	options: RuntimeCanaryConversationResult & { cwd: string; modelKey: string },
): Promise<RuntimeCanaryPendingQuestion> {
	const question = inputRequiredOperationSchema.parse(
		await invokeDebug("conversation.continue", {
			sessionPath: options.sessionPath,
			prompt: RUNTIME_CANARY_QUESTION_PROMPT,
			executionMode: "sandbox",
			modelKey: options.modelKey,
			timeoutMs: 30_000,
		}),
	);
	if (
		question.sessionId !== options.sessionId ||
		question.cwd !== options.cwd ||
		question.sessionPath !== options.sessionPath
	) {
		throw new Error("Runtime Canary did not receive the expected ask_user_question interaction");
	}
	await verifyPendingQuestion(invokeDebug, question);
	return question;
}

async function verifyPendingQuestion(invokeDebug: RuntimeCanaryDebugInvoker, question: RuntimeCanaryPendingQuestion) {
	const observed = inputRequiredOperationSchema.parse(
		await invokeDebug("conversation.wait", { operationId: question.operationId }),
	);
	if (!isDeepStrictEqual(observed, question)) throw new Error("Changed Runtime Canary pending interaction");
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

export type CanaryPhase = "conversation" | "scheduler" | "batch" | "project";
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
	const project = await restart("batch", sessions);
	return { project, sessions, consumers: { ...scheduler, ...batch } };
}

export async function scheduleRuntimeCanaryQuit(
	invokeDebug: RuntimeCanaryDebugInvoker,
	pending?: RuntimeCanaryPendingQuestion,
): Promise<number> {
	// 第四代交接文件落盘后再读一次；仅证明请求退出前的状态，不代表延迟退出瞬间。
	if (pending) await verifyPendingQuestion(invokeDebug, pending);
	const result = quitResultSchema.parse(await invokeDebug("lifecycle.quit", {}));
	return result.delayMs;
}
