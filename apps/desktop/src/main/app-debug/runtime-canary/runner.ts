import { z } from "zod";
import { PLUGIN_CAPABILITY_CHANNELS } from "../../../shared/plugin-capability-ipc.js";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_PROVIDER_FAILURE,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_QUESTION,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SECOND_PROMPT,
	type RuntimeCanaryConsumers,
	runtimeCanaryConsumersSchema,
	runtimeCanaryKnowledgeContractSchema,
} from "./contracts.js";

const scanFailureSchema = z
	.object({
		ok: z.literal(false),
		error: z
			.object({
				code: z.literal("PLUGIN_ACTION_FAILED"),
				// 外层错误只认 IPC 方法与错误类型，HTTP 状态和注入原因以本轮持久记录为准。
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

const knowledgeRecordLine = z.object({
	event: z
		.object({ type: z.string(), turnId: z.string().min(1) })
		.loose()
		.optional(),
});
const knowledgeAssistant = z.object({
	role: z.literal("assistant"),
	provider: z.literal(RUNTIME_CANARY_MODEL_PROVIDER),
	model: z.literal(RUNTIME_CANARY_MODEL_ID),
});

// 只核验本轮新生成的处理记录；不能拿历史报错、用户提示或不同 turn 的终态作证。
function knowledgeTurn(record: string, source: string) {
	const events = record
		.trim()
		.split(/\r?\n/)
		.flatMap((line) => knowledgeRecordLine.parse(JSON.parse(line)).event ?? []);
	const [started, user] = events;
	const assistant = events.at(-2);
	const terminal = events.at(-1);
	if (
		started?.type !== "turn.started" ||
		user?.type !== "message.appended" ||
		assistant?.type !== "message.appended" ||
		!terminal ||
		events.some((event) => event.turnId !== started.turnId)
	) {
		throw new Error("Unexpected Runtime Canary Knowledge processing turn");
	}
	const prompt = z
		.object({ role: z.literal("user"), content: z.array(z.object({ type: z.literal("text"), text: z.string() })) })
		.parse(user.message);
	if (!prompt.content.some((item) => item.text.includes(source)))
		throw new Error("Wrong Runtime Canary Knowledge source");
	return { assistant: assistant.message, terminal };
}

export function verifyKnowledgeProviderFailure(
	result: { code: number; stdout: string; stderr: string },
	record: string,
	penalizedFiles: number,
) {
	if (result.code !== 4 || result.stderr !== "") throw new Error("Expected Runtime Canary Knowledge CLI failure");
	const { error } = scanFailureSchema.parse(JSON.parse(result.stdout));
	const { assistant, terminal } = knowledgeTurn(record, RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH);
	const message = z.literal(`500 ${RUNTIME_CANARY_KNOWLEDGE_PROVIDER_FAILURE}`);
	const code = z.literal("AI_TRANSPORT_FAILED");
	const { failure } = knowledgeAssistant
		.extend({
			stopReason: z.literal("error"),
			errorMessage: message,
			failure: z.object({ message, code, statusCode: z.literal(500) }),
		})
		.parse(assistant);
	z.object({
		type: z.literal("turn.failed"),
		error: z.object({ code, message, details: z.object({ statusCode: z.literal(500) }) }),
	}).parse(terminal);
	return runtimeCanaryKnowledgeContractSchema.shape.scans.shape.providerFailure.parse({
		exitCode: result.code,
		code: error.code,
		statusCode: failure.statusCode,
		failureCode: failure.code,
		penalizedFiles,
	});
}

export function verifyKnowledgeNoPageTurn(record: string) {
	const { assistant, terminal } = knowledgeTurn(record, RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH);
	knowledgeAssistant
		.extend({
			stopReason: z.literal("stop"),
			content: z.tuple([z.object({ type: z.literal("text"), text: z.literal(RUNTIME_CANARY_KNOWLEDGE_NO_PAGE) })]),
		})
		.parse(assistant);
	z.literal("turn.completed").parse(terminal.type);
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
		executionMode: "full-access" as const,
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
		executionMode: "full-access" as const,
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
			executionMode: "full-access",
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

export async function startRuntimeCanaryConsumers(
	invokeDebug: RuntimeCanaryDebugInvoker,
	options: {
		readonly workspace: string;
		readonly modelKey: string;
		readonly batchSourceDirectories: readonly [string, string];
	},
): Promise<RuntimeCanaryConsumers> {
	return runtimeCanaryConsumersSchema.parse(
		await invokeDebug("runtime-canary.consumers.start", {
			workspace: options.workspace,
			modelKey: options.modelKey,
			batchSourceDirectories: options.batchSourceDirectories,
		}),
	);
}

export async function scheduleRuntimeCanaryQuit(invokeDebug: RuntimeCanaryDebugInvoker): Promise<number> {
	const result = quitResultSchema.parse(await invokeDebug("lifecycle.quit", {}));
	return result.delayMs;
}
