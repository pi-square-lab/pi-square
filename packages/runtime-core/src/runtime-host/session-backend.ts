import type { SessionConfig, SessionExecutionMode } from "../contracts.js";
import type {
	RuntimeSessionConfigurationController,
	RuntimeSessionContextController,
	RuntimeSessionContextDeliveryController,
	RuntimeSessionContextUsageView,
	RuntimeSessionConversationController,
	RuntimeSessionConversationView,
	RuntimeSessionCorePorts,
	RuntimeSessionExecutionController,
	RuntimeSessionExecutionObservationStream,
	RuntimeSessionExtensionHost,
	RuntimeSessionHistoryController,
	RuntimeSessionHistoryReader,
	RuntimeSessionIdentityLifecycle,
	RuntimeSessionMetadataController,
	RuntimeSessionModelController,
	RuntimeSessionModelView,
	RuntimeSessionQueueController,
	RuntimeSessionToolController,
	RuntimeSessionWorkspaceView,
} from "./session-ports.js";

/** RuntimeHost 到 Session Backend 的实现无关创建请求。 */
export interface RuntimeSessionCreateRequest {
	readonly agent?: SessionConfig["agent"];
	readonly sessionId?: SessionConfig["sessionId"];
	readonly cwd?: SessionConfig["cwd"];
	readonly agentDir?: SessionConfig["agentDir"];
	readonly sessionPath?: SessionConfig["sessionPath"];
	readonly sessionDir?: SessionConfig["sessionDir"];
	readonly model?: SessionConfig["model"];
	readonly thinkingLevel?: SessionConfig["thinkingLevel"];
	readonly executionMode: SessionExecutionMode;
	readonly env?: SessionConfig["env"];
	readonly serverUrl?: string;
	readonly sandboxHostPath?: string;
	readonly linuxBubblewrapPath?: string;
	readonly macosSandboxExecPath?: string;
	readonly getSessionId: () => string | undefined;
}

export interface RuntimeHostSessionAssembly {
	readonly lifecycle: RuntimeSessionIdentityLifecycle;
	readonly historyReader: RuntimeSessionHistoryReader;
	readonly historyController: RuntimeSessionHistoryController;
	readonly executionController: RuntimeSessionExecutionController;
	readonly workspaceView: RuntimeSessionWorkspaceView;
	readonly extensionHost?: RuntimeSessionExtensionHost;
	readonly configurationController: RuntimeSessionConfigurationController;
	readonly modelController: RuntimeSessionModelController;
	readonly modelView: RuntimeSessionModelView;
	readonly corePorts: RuntimeSessionCorePorts;
	/** 可选的 Session 上下文控制面；缺失时宿主不暴露手动压缩能力。 */
	readonly contextController?: RuntimeSessionContextController;
	readonly contextDeliveryController?: RuntimeSessionContextDeliveryController;
	readonly contextUsageView?: RuntimeSessionContextUsageView;
	readonly conversationView?: RuntimeSessionConversationView;
	readonly conversationController?: RuntimeSessionConversationController;
	readonly executionObservationStream?: RuntimeSessionExecutionObservationStream;
	readonly toolController?: RuntimeSessionToolController;
	/** 可选能力（ADR-0060）：缺失时 RuntimeHost 相应功能静默降级，不做 no-op 伪造。 */
	readonly queueController?: RuntimeSessionQueueController;
	readonly metadataController?: RuntimeSessionMetadataController;
}

export const RUNTIME_HOST_SESSION_PORT_NAMES = [
	"lifecycle",
	"historyReader",
	"historyController",
	"executionController",
	"workspaceView",
	"configurationController",
	"modelController",
	"modelView",
	"corePorts",
] as const satisfies readonly (keyof RuntimeHostSessionAssembly)[];

export type RuntimeHostSessionPortName = (typeof RUNTIME_HOST_SESSION_PORT_NAMES)[number];

export type RuntimeHostSessionAssemblyCandidate = Partial<RuntimeHostSessionAssembly>;

export type RuntimeHostSessionAssemblyAssessment =
	| {
			readonly ready: true;
			readonly assembly: RuntimeHostSessionAssembly;
			readonly missingPorts: readonly [];
	  }
	| {
			readonly ready: false;
			readonly missingPorts: readonly RuntimeHostSessionPortName[];
	  };

/**
 * 检查组合根是否交付了 RuntimeHost 所需的完整 Session Port。
 *
 * 这是受信任进程内对象的组合完整性门禁，不负责解析外部 JSON，也不替代各 Port
 * 自身的行为合同。
 */
export function assessRuntimeHostSessionAssembly(
	candidate: RuntimeHostSessionAssemblyCandidate,
): RuntimeHostSessionAssemblyAssessment {
	const missingPorts = RUNTIME_HOST_SESSION_PORT_NAMES.filter((name) => candidate[name] === undefined);
	if (missingPorts.length > 0) return { ready: false, missingPorts };
	return {
		ready: true,
		assembly: candidate as RuntimeHostSessionAssembly,
		missingPorts: [],
	};
}

/** RuntimeHost 的组合根合同：一次创建同时交付外围句柄与基础能力 Port。 */
export interface RuntimeHostSessionBackend {
	createAssembly(request: RuntimeSessionCreateRequest): Promise<RuntimeHostSessionAssembly>;
	/** 仅在 Backend 由 RuntimeHost 的 factory 创建并拥有时由 Host 调用。 */
	dispose?(): Promise<void>;
}
