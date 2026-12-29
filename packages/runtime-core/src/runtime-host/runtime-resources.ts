import type { PromptRequest } from "../contracts.js";
import type {
	ManualContextCompactionRuntime,
	RuntimeInputRequestPreparer,
	RuntimeSessionContextAppender,
	RuntimeSnapshotProvider,
	SessionContextRecord,
	SessionInputQueueMode,
	SessionInputRequest,
} from "../kernel/index.js";
import type { RuntimeSessionObservationEvent } from "../session-observation.js";
import type { RuntimeDocumentParticipant } from "./runtime-document-participant.js";
import type { RuntimeModelRuntime } from "./runtime-model.js";
import type { RuntimeSessionIdentity, RuntimeStateSource } from "./runtime-session-projection.js";
import type {
	RuntimeSessionConfigurationController,
	RuntimeSessionExecutionController,
	RuntimeSessionExtensionHost,
	RuntimeSessionToolController,
} from "./session-ports.js";

export type RuntimeAssemblyOperation = "create" | "resume";

export interface RuntimePromptAdapter extends RuntimeInputRequestPreparer {
	createRequest(request: PromptRequest): SessionInputRequest;
}

export interface RuntimeResourceContext {
	readonly operation: RuntimeAssemblyOperation;
	/** 仅用于空闲刷新提示，不代替事务内授权与准入检查。 */
	isIdle?(): boolean;
	readonly contextAppender: RuntimeSessionContextAppender;
	/**
	 * 投递由后台工作产生的上下文：活动 Turn 期间以非打断方式注入当前 Turn，
	 * 空闲或错过本轮边界时按 continuation 语义唤醒 Session。
	 * 调用方不能直接操作 Pi Inbox。
	 */
	deliverAsyncContext(records: readonly SessionContextRecord[]): Promise<void>;
	abortCurrentRun(): void;
	reportObservation(observation: RuntimeSessionObservationEvent): Promise<void>;
}

export interface RuntimeResources {
	readonly sessionId: string;
	readonly promptAdapter: RuntimePromptAdapter;
	readonly snapshotProvider: RuntimeSnapshotProvider;
	readonly modelRuntime: RuntimeModelRuntime;
	readonly identity: RuntimeSessionIdentity;
	readonly stateSource: RuntimeStateSource;
	readonly documentParticipants?: readonly RuntimeDocumentParticipant[];
	readonly extensionHost?: RuntimeSessionExtensionHost;
	readonly executionController?: RuntimeSessionExecutionController;
	readonly configurationController?: RuntimeSessionConfigurationController;
	readonly toolController?: RuntimeSessionToolController;
	readonly contextRuntime?: ManualContextCompactionRuntime;
	readonly steeringMode?: SessionInputQueueMode;
	readonly followUpMode?: SessionInputQueueMode;
	dispose?(): Promise<void>;
}
