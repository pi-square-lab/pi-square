import type { Message } from "@pi-square/ai";
import { createEcosystemHookRuntime, type EcosystemHookRuntime } from "@pi-square/ecosystem-adapter";
import {
	type InitializationRollbackTask,
	RuntimeModel,
	type RuntimeObservationPublisher,
	type RuntimeResourceContext,
} from "@pi-square/runtime-core";
import type { CodingAgentRuntimeModelAdapter } from "../../adapters/runtime-core/model-runtime-adapter.js";
import { allowsAgentResource } from "../../agent-configuration/resource-selection.js";
import { AGENT_SESSION_CONFIGURATION } from "../../agent-configuration/session-configuration-extension.js";
import { createDefaultCodingAgentContextRuntime } from "../../compaction/runtime/index.js";
import type { CodingAgentExtensionRunBridge } from "../../extensions/runtime/extension-run-bridge.js";
import { CodingAgentSessionAssistanceRuntime } from "../../features/session-assistance/session-assistance-runtime.js";
import { CODING_AGENT_SESSION_ASSISTANCE_RUNTIME_OWNER } from "../../features/session-assistance/session-assistance-session-extension.js";
import { type CodingAgentMemoryController, CodingAgentSessionMemoryController } from "../../memory/index.js";
import { gateImageTextRecognizer } from "../../model-context/image-text-recognition.js";
import {
	type CodingAgentImageTextProjection,
	createCodingAgentImageTextProjection,
} from "../../model-context/model-call-message-finalizer.js";
import type { ConversationScenario } from "../../profiles/index.js";
import type { CodingAgentContextRuntime } from "../../runtime-contracts/index.js";
import { getCodingAgentOcrExecutionGate } from "../../tool-policy/ocr-execution-gate.js";
import type { CodingAgentRuntimeSessionOptions } from "../contracts/index.js";
import type { CodingAgentSessionPeripheralAssembly } from "./peripheral-assembly.js";
import type { CodingAgentSessionInitializationProfile } from "./profile.js";

export interface CodingAgentSessionContextAssemblyOptions {
	readonly profile: CodingAgentSessionInitializationProfile;
	readonly sessionOptions: CodingAgentRuntimeSessionOptions;
	readonly sessionCwd: string;
	readonly scenario: ConversationScenario;
	readonly resourceContext: RuntimeResourceContext;
	readonly peripherals: CodingAgentSessionPeripheralAssembly;
	readonly modelAdapter: CodingAgentRuntimeModelAdapter;
	readonly extensionEvents: CodingAgentExtensionRunBridge;
	readonly readSessionId: () => string;
	readonly resolveConversationPath: (sessionId: string) => string;
	readonly readConversationModelMessages: (sessionId: string) => Promise<readonly Message[]>;
	readonly deferRollback: (task: InitializationRollbackTask) => void;
	readonly observationPublisher?: RuntimeObservationPublisher;
}

export interface CodingAgentSessionContextAssembly {
	readonly modelRuntime: RuntimeModel;
	readonly memoryController?: CodingAgentMemoryController;
	readonly hookRuntime: EcosystemHookRuntime;
	readonly contextRuntime: CodingAgentContextRuntime;
	/** 会话内唯一的图片转文字状态：finalizer 投影与拒图恢复共享同一份识别器、缓存与"不收图"记录。 */
	readonly imageTextProjection: CodingAgentImageTextProjection;
}

/** 组装 Session Model、Hook、Context/Compaction 等上下文能力。 */
export function createCodingAgentSessionContextAssembly(
	options: CodingAgentSessionContextAssemblyOptions,
): CodingAgentSessionContextAssembly {
	const { peripherals, profile, sessionOptions } = options;
	const modelRuntime = new RuntimeModel({
		initialModel: sessionOptions.model ?? profile.initialModel,
		initialThinkingLevel: sessionOptions.thinkingLevel ?? profile.initialThinkingLevel,
		catalog: options.modelAdapter,
		credentials: options.modelAdapter,
	});
	peripherals.sessionExtensions.services.require(CODING_AGENT_SESSION_ASSISTANCE_RUNTIME_OWNER).attach(
		new CodingAgentSessionAssistanceRuntime({
			models: modelRuntime,
			readSessionId: options.readSessionId,
			readPreference: profile.readSessionAssistancePreference,
			observationPublisher: options.observationPublisher,
		}),
	);
	const memoryController = peripherals.memoryRuntime
		? new CodingAgentSessionMemoryController({
				runtime: peripherals.memoryRuntime,
				readMessages: () => options.readConversationModelMessages(options.readSessionId()),
				readModel: () => modelRuntime.readCurrentModel(),
				resolveApiKey: (model) => modelRuntime.resolveApiKey(model),
			})
		: undefined;
	const hookRuntime = createEcosystemHookRuntime({
		host: {
			cwd: options.sessionCwd,
			getSessionId: options.readSessionId,
			getTranscriptPath: () => options.resolveConversationPath(options.readSessionId()),
			getModelId: () => modelRuntime.readCurrentModel().id,
			getPermissionMode: () => peripherals.planModeRuntime.readPermissionMode(),
			abortCurrentRun: options.resourceContext.abortCurrentRun,
			recordAdditionalContexts: (contexts) => {
				options.resourceContext.contextAppender.append(
					contexts.map((content) => ({
						type: "ecosystem-hook-context",
						content: [{ type: "text", text: content }],
						modelVisible: true,
						display: false,
					})),
				);
			},
		},
		initialSessionStartSource: options.resourceContext.operation === "create" ? "startup" : "resume",
		additionalAdapterFactories: [
			...(profile.additionalHookAdapterFactories ?? []),
			...(profile.createSessionHookAdapterFactories?.({
				sessionId: options.readSessionId(),
				isPluginEnabled: (pluginId) =>
					allowsAgentResource(
						peripherals.sessionExtensions.services.require(AGENT_SESSION_CONFIGURATION).readAdmitted().plugins,
						pluginId,
					),
			}) ?? []),
		],
		configLayers: profile.hookConfigLayers,
		maxStopContinuations: profile.maxStopHookContinuations,
	});
	const imageTextProjection = createCodingAgentImageTextProjection(
		profile.imageTextRecognizer &&
			gateImageTextRecognizer(profile.imageTextRecognizer, getCodingAgentOcrExecutionGate(profile.ocrMaxConcurrent)),
	);
	const contextRuntime = (profile.createContextRuntime ?? createDefaultCodingAgentContextRuntime)({
		imageTextProjection,
		hookRuntime,
		resolveApiKey: (model) => modelRuntime.resolveApiKey(model),
		resolveSettings: profile.resolveCompactionSettings,
		generateCompaction: profile.generateCompaction,
		extensionRuntime: profile.createCompactionExtensionRuntime?.(sessionOptions),
		memoryRollover: peripherals.memoryRuntime,
		transformAgentContext: (messages) => options.extensionEvents.transformContext(messages),
		bindTransformAgentContext: (context) => {
			const bound = options.extensionEvents.bindAdapterForTurn(context);
			return {
				transform: (messages) => bound.transformContext(messages),
				release: () => bound.releaseTurnBinding(),
			};
		},
		bindPinnedModelContext: sessionOptions.bindPinnedModelContext,
		readCompactionWorkState: () => ({
			todos: peripherals.todoRuntime.getAll().map((item) => ({ ...item })),
			backgroundTasks: peripherals.executionRuntime.backgroundService.list().map((task) => ({
				id: task.id,
				command: task.command,
				status: task.status,
				outputFile: task.outputFile,
				...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
			})),
		}),
		observationPublisher: options.observationPublisher,
	});
	options.deferRollback({
		id: "context-runtime",
		rollback: () => contextRuntime.dispose(),
	});
	return {
		modelRuntime,
		memoryController,
		hookRuntime,
		contextRuntime,
		imageTextProjection,
	};
}
