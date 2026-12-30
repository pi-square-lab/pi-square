import { z } from "zod";

export const RUNTIME_CANARY_GENERATIONS = 5;
export const RUNTIME_CANARY_MODEL_PROVIDER = "runtime-canary";
export const RUNTIME_CANARY_MODEL_ID = "runtime-canary-model";
export const RUNTIME_CANARY_MODEL_KEY = `${RUNTIME_CANARY_MODEL_PROVIDER}/${RUNTIME_CANARY_MODEL_ID}`;
export const RUNTIME_CANARY_FIRST_PROMPT = "Reply with exactly DESKTOP_PROCESS_CANARY_FIRST.";
export const RUNTIME_CANARY_SECOND_PROMPT = "Reply with exactly DESKTOP_PROCESS_CANARY_SECOND.";
export const RUNTIME_CANARY_RESTART_PROMPT = "Reply with exactly DESKTOP_PROCESS_CANARY_RESTARTED.";
export const RUNTIME_CANARY_MCP_PROMPT = "Call the Runtime Canary MCP echo tool with value restart.";
export const RUNTIME_CANARY_MCP_RESULT = "RUNTIME_CANARY_MCP_RESULT:restart";
export const RUNTIME_CANARY_SKILL_MARKER = "RUNTIME_CANARY_HOST_SKILL_MARKER";
export const RUNTIME_CANARY_QUESTION_PROMPT = "Call ask_user_question for the Desktop process canary.";
export const RUNTIME_CANARY_QUESTION = "Should the Desktop process canary continue?";
export const RUNTIME_CANARY_SCHEDULER_PROMPT = "Hold the Desktop process Scheduler runtime canary open.";
export const RUNTIME_CANARY_BATCH_PROMPT = "Hold the Desktop process Batch runtime canary open.";
export const RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH = "runtime-canary/source.md";
export const RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH = "runtime-canary/pending.md";
export const RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH = "runtime-canary/failure.md";
export const RUNTIME_CANARY_KNOWLEDGE_PROVIDER_FAILURE = "Runtime Canary Knowledge provider failure";
export const RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH = "runtime-canary/no-page.md";
export const RUNTIME_CANARY_KNOWLEDGE_NO_PAGE = "DESKTOP_PROCESS_CANARY_KNOWLEDGE_NO_PAGE";
export const RUNTIME_CANARY_KNOWLEDGE_COMPLETE = "DESKTOP_PROCESS_CANARY_KNOWLEDGE_COMPLETE";

export const runtimeCanaryProcessingRecordFormatSchema = z.literal("pi-durable-sqlite");
export const canaryProviderFailureSchema = z.strictObject({
	statusCode: z.literal(500),
	source: z.literal(RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH),
	message: z.literal(RUNTIME_CANARY_KNOWLEDGE_PROVIDER_FAILURE),
});

const runtimeCanaryKnowledgeScanSchema = z
	.object({
		operation: z.literal("scan-now"),
		skipped: z.literal(false),
	})
	.strict();

export const runtimeCanaryKnowledgeNotificationSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("processing"), value: z.boolean() }).strict(),
	z.object({ type: z.literal("statuses") }).strict(),
]);

const processingStarted = z.object({ type: z.literal("processing"), value: z.literal(true) }).strict();
const processingEnded = z.object({ type: z.literal("processing"), value: z.literal(false) }).strict();
const statuses = z.object({ type: z.literal("statuses") }).strict();
// 失败也要重建派生索引并通知一次；仅正常完成后再做整轮对账并通知。
const failedRound = [processingStarted, statuses, processingEnded] as const;
const completedRound = [processingStarted, statuses, statuses, processingEnded] as const;
export const providerFailureNotifications = z.tuple(failedRound);
export const noPageNotifications = z.tuple(completedRound);

export const runtimeCanaryKnowledgeContractSchema = z
	.object({
		scans: z
			.object({
				success: runtimeCanaryKnowledgeScanSchema,
				aborted: runtimeCanaryKnowledgeScanSchema,
				providerFailure: z
					.object({
						exitCode: z.literal(4),
						code: z.literal("PLUGIN_ACTION_FAILED"),
						statusCode: z.literal(500),
						failureCode: z.literal("AI_TRANSPORT_FAILED"),
						penalizedFiles: z.literal(0),
					})
					.strict(),
				noPage: runtimeCanaryKnowledgeScanSchema,
			})
			.strict(),
		artifacts: z
			.object({
				path: z.string().min(1),
				source: z.string().min(1),
				sourcePath: z.string().min(1),
				sourceHash: z.string().min(1),
				tags: z.array(z.string()),
				title: z.string().min(1),
				summary: z.string().min(1),
				body: z.string().min(1),
				orphaned: z.boolean(),
				manifestPageCount: z.number().int().nonnegative(),
				indexedSourcePaths: z.array(z.string()),
			})
			.strict(),
		failure: z
			.object({
				sourcePath: z.literal(RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH),
				attempts: z.literal(1),
				quarantined: z.literal(false),
			})
			.strict(),
		monitor: z
			.object({
				processingInputTokens: z.number().positive(),
				processingOutputTokens: z.number().positive(),
				processingRounds: z.literal(4),
				filesProcessed: z.literal(1),
				filesFailed: z.literal(0),
				manualScanCount: z.literal(4),
			})
			.strict(),
		notifications: z.tuple([...failedRound, ...completedRound]),
		processingRecordCount: z.literal(4),
		lifecycle: z
			.object({
				desktopRestarted: z.literal(true),
				sessionLocksReleased: z.literal(true),
				rawsUnlocked: z.literal(true),
				endpointRemoved: z.literal(true),
				providerStopped: z.literal(true),
				desktopExitCode: z.literal(0),
			})
			.strict(),
	})
	.strict();

export const RUNTIME_CANARY_BATCH_NAME = "Runtime Canary Batch";
const taskId = z.string().regex(/^batch-task-[a-zA-Z0-9-]+$/);
export const runtimeCanaryPlanSchema = z.strictObject({
	batchProjectId: z.string().min(1),
	taskIds: z.tuple([taskId, taskId]).refine(([first, second]) => first !== second),
});
export const runtimeCanarySchedulerSchema = z.strictObject({
	schedulerTaskId: z.string().min(1),
	schedulerSessionId: z.string().min(1),
	schedulerSessionPath: z.string().min(1),
});
export const runtimeCanaryBatchSchema = z.strictObject({
	batchProjectId: z.string().min(1),
	batchActiveTaskId: taskId,
	batchQueuedTaskId: taskId,
	batchSessionId: taskId,
	batchSessionPath: z.string().min(1),
});

export const runtimeCanarySuccessEnvelopeSchema = z.strictObject({
	ok: z.literal(true),
	result: z.looseObject({
		processingRecordFormat: runtimeCanaryProcessingRecordFormatSchema,
		knowledgeContract: runtimeCanaryKnowledgeContractSchema,
		...runtimeCanarySchedulerSchema.shape,
		...runtimeCanaryBatchSchema.shape,
		projectSessionId: z.string().min(1),
		questionOperationId: z.uuid(),
		pendingQuestionOperationId: z.uuid(),
		desktopProcessIds: z
			.array(z.number().int().positive())
			.length(RUNTIME_CANARY_GENERATIONS)
			.refine((ids) => new Set(ids).size === RUNTIME_CANARY_GENERATIONS),
	}),
});

export const runtimeCanaryFixtureSchema = z
	.object({
		piSquareHome: z.string().min(1),
		agentDir: z.string().min(1),
		workspace: z.string().min(1),
		providerBaseUrl: z.url(),
		requestLogPath: z.string().min(1),
		installedCliPath: z.string().min(1),
		modelKey: z.literal(RUNTIME_CANARY_MODEL_KEY),
		batchSourceDirectories: z.tuple([z.string().min(1), z.string().min(1)]),
		knowledgeRoot: z.string().min(1),
		knowledgeSourceHash: z.string().min(1),
	})
	.strict();

export const runtimeCanaryHostStateSchema = z
	.object({
		workspaceId: z.string().min(1),
		hostPid: z.number().int().positive(),
		desktopPid: z.number().int().positive(),
		desktopGeneration: z.number().int().positive().max(RUNTIME_CANARY_GENERATIONS),
		cdpPort: z.number().int().positive(),
		runtimeCanary: runtimeCanaryFixtureSchema.extend({
			providerPid: z.number().int().positive(),
			exitReportPath: z.string().min(1),
			restartRequestPath: z.string().min(1),
			restartReportPath: z.string().min(1),
		}),
	})
	.loose();

export const runtimeCanaryRestartReportSchema = z
	.object({
		desktopExitCode: z.number().int(),
		desktopPid: z.number().int().positive(),
		endpointRemoved: z.boolean(),
		sessionLocksReleased: z.boolean(),
		knowledgeRawsUnlocked: z.boolean(),
	})
	.strict();

export const runtimeCanaryExitReportSchema = z
	.object({
		desktopExitCode: z.number().int(),
		desktopExitCodes: z.array(z.number().int()).min(1),
		desktopProcessIds: z.array(z.number().int().positive()).min(1),
		restartCount: z.number().int().nonnegative(),
		knowledgeRawsUnlocked: z.boolean(),
		endpointRemoved: z.boolean(),
		providerStopped: z.boolean(),
	})
	.strict();

export type RuntimeCanaryFixture = z.infer<typeof runtimeCanaryFixtureSchema>;
export type RuntimeCanaryHostState = z.infer<typeof runtimeCanaryHostStateSchema>;
export type RuntimeCanaryRestartReport = z.infer<typeof runtimeCanaryRestartReportSchema>;
export type RuntimeCanaryExitReport = z.infer<typeof runtimeCanaryExitReportSchema>;
export type RuntimeCanaryProcessingRecordFormat = z.infer<typeof runtimeCanaryProcessingRecordFormatSchema>;
export type RuntimeCanaryKnowledgeContract = z.infer<typeof runtimeCanaryKnowledgeContractSchema>;
