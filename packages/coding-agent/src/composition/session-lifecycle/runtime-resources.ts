import type { Api, Model } from "@pi-square/ai";
import type { RuntimeResources } from "@pi-square/runtime-core";
import { createRuntimeSessionExtensionHost } from "@pi-square/runtime-core";

import type { SessionExtensionComposition } from "@pi-square/runtime-core/session-extensions";
import { CODING_AGENT_BACKGROUND_WORK_RUNTIME_OWNER } from "../../execution/background/background-work-session-extension.js";
import { CodingAgentBackgroundWorkController } from "../../execution/background/work-controller.js";
import type { CodingAgentSessionExecutionRuntime } from "../../execution/session/runtime.js";
import type { CodingAgentExtensionToolRuntime } from "../../extensions/runtime/extension-tool-runtime.js";
import {
	CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME,
	type CodingAgentAskUserQuestionExtensionRuntime,
} from "../../features/ask-user-question/index.js";
import type { CodingAgentSessionConfigurationState } from "../../host/session-configuration/configuration-state.js";
import type { CodingAgentMemoryRolloverRuntime } from "../../memory/index.js";
import type { CodingAgentPluginConfigurationRuntime } from "../../plugins/runtime/plugin-configuration-runtime.js";
import { CODING_AGENT_PLUGIN_CONFIGURATION_RUNTIME_OWNER } from "../../plugins/runtime/plugin-configuration-session-extension.js";
import {
	type CodingAgentContextRuntime,
	type CodingAgentRuntimeToolRegistration,
	type CodingAgentToolActivation,
	type CodingAgentToolDisclosurePort,
	selectCodingAgentToolRegistrations,
} from "../../runtime-contracts/index.js";
import { AssistantTurnTimingParticipant } from "../../sessions/timing/assistant-turn-timing-participant.js";
import type { TurnFileChangesParticipant } from "../../sessions/turn-changes/turn-file-changes-participant.js";
import type { CodingToolsRuntimeComposition } from "../tool-surface/runtime-tools-composition.js";
import type { CodingAgentTurnCapabilitySessionAssembly } from "../turn/capability-session-assembly.js";
import { registerProjectControlOwner } from "./managed-project-controls.js";

export interface CodingAgentSessionConversationResources {
	resolveConversationPath(sessionId: string): string;
	resolveSessionDirectory(sessionId: string): string | undefined;
	resolveSessionPath(sessionId: string): string | undefined;
}

export type CodingAgentSessionModelRuntimePort = Omit<RuntimeResources["modelRuntime"], "readCurrentModel"> & {
	readCurrentModel(): Model<Api>;
};

export interface CodingAgentSessionRuntimeResourcesOptions {
	readonly session: {
		readonly initialSessionId: string;
		readonly readSessionId: () => string;
		readonly cwd: string;
		readonly parentSessionPath?: string;
		readonly parentEntryId?: string;
	};
	readonly conversation: CodingAgentSessionConversationResources;
	readonly turnCapabilityAssembly: CodingAgentTurnCapabilitySessionAssembly;
	/** RuntimeAgentSession 提供的唯一能力 generation 来源。 */
	readonly capabilitySnapshotProvider: RuntimeResources["snapshotProvider"];
	readonly modelRuntime: CodingAgentSessionModelRuntimePort;
	readonly sessionExtensions: SessionExtensionComposition;
	readonly turnFileChangesParticipant?: TurnFileChangesParticipant;
	readonly contextRuntime: CodingAgentContextRuntime;
	readonly executionRuntime: CodingAgentSessionExecutionRuntime;
	readonly configurationState: CodingAgentSessionConfigurationState;
	readonly pluginConfigurationRuntime: CodingAgentPluginConfigurationRuntime;
	readonly extensionToolRuntime?: CodingAgentExtensionToolRuntime;
	readonly codingTools: CodingToolsRuntimeComposition;
	readonly specializedToolRegistrations: readonly CodingAgentRuntimeToolRegistration[];
	readonly todoToolRegistration: CodingAgentRuntimeToolRegistration;
	readonly todoEnabled: boolean;
	readonly memoryRuntime?: CodingAgentMemoryRolloverRuntime;
	readonly toolDisclosure: CodingAgentToolDisclosurePort;
	readonly activation: CodingAgentToolActivation;
	readonly knowledgeAvailable: boolean;
	readonly backgroundTasksAvailable: boolean;
	readonly askUserQuestionRuntime: CodingAgentAskUserQuestionExtensionRuntime;
}

/** 将产品 Session runtime 投影为 runtime-core 的 RuntimeResources 合同。 */
export function createCodingAgentSessionRuntimeResources(
	options: CodingAgentSessionRuntimeResourcesOptions,
): RuntimeResources {
	const stateActivation = createStateActivation(options);
	const memory = options.memoryRuntime;
	const backgroundWorkController = new CodingAgentBackgroundWorkController(options.executionRuntime.backgroundService);
	options.sessionExtensions.services
		.require(CODING_AGENT_BACKGROUND_WORK_RUNTIME_OWNER)
		.attach(backgroundWorkController);
	options.sessionExtensions.services
		.require(CODING_AGENT_PLUGIN_CONFIGURATION_RUNTIME_OWNER)
		.attach(options.pluginConfigurationRuntime);
	const extensionHost = createRuntimeSessionExtensionHost({
		endpoints: options.sessionExtensions,
		readInitialObservations: () => options.sessionExtensions.readInitialObservations(),
	});
	registerProjectControlOwner(extensionHost, options.sessionExtensions.services, options.session.readSessionId);
	return {
		sessionId: options.session.initialSessionId,
		promptAdapter: options.turnCapabilityAssembly.promptAdapter,
		snapshotProvider: options.capabilitySnapshotProvider,
		modelRuntime: options.modelRuntime,
		documentParticipants: [
			...options.sessionExtensions.documentParticipants,
			new AssistantTurnTimingParticipant(),
			// 只记入本次挂接后的提交事件。重开恢复文档时不得重放日志副作用。
			...(memory
				? [
						{
							initialize() {},
							onDocumentChanged() {},
							onSessionEvent: memory.observe.bind(memory),
						},
					]
				: []),
			...(options.turnFileChangesParticipant ? [options.turnFileChangesParticipant] : []),
			options.contextRuntime,
		],
		extensionHost,
		toolController: {
			readActiveToolNames: () => {
				const override = options.configurationState.readActiveToolNamesOverride();
				if (override) {
					return override.filter((toolName) => options.turnCapabilityAssembly.readAvailableTools().has(toolName));
				}
				const base = [
					...options.executionRuntime.projectExecutionNames(
						readActiveToolNames(
							options.codingTools,
							stateActivation,
							options.knowledgeAvailable,
							options.activation,
							options.toolDisclosure,
						),
						stateActivation,
					),
					...(options.extensionToolRuntime?.readActiveToolNames(
						stateActivation,
						options.session.readSessionId(),
					) ?? []),
				];
				return options.turnCapabilityAssembly.projectIdleActiveToolNames
					? [...options.turnCapabilityAssembly.projectIdleActiveToolNames(base, stateActivation)]
					: base;
			},
			readAvailableTools: () => options.turnCapabilityAssembly.readAvailableTools(),
			setActiveToolNames: (toolNames) => options.configurationState.setActiveToolNamesOverride(toolNames),
		},
		contextRuntime: options.contextRuntime,
		identity: {
			cwd: options.session.cwd,
			sessionDirectory: options.conversation.resolveSessionDirectory(options.session.initialSessionId),
			sessionPath: options.conversation.resolveSessionPath(options.session.initialSessionId),
			parentSessionPath: options.session.parentSessionPath,
			parentEntryId: options.session.parentEntryId,
		},
		stateSource: {
			read: () => readSessionState(options, stateActivation),
			readCompactionEligibility: (document) =>
				options.contextRuntime.readCompactionEligibility?.(document) ?? { status: "unknown" },
		},
	};
}

function readSessionState(
	options: CodingAgentSessionRuntimeResourcesOptions,
	stateActivation: CodingAgentToolActivation,
) {
	const pluginTurnActiveToolNames = options.turnCapabilityAssembly.readPluginActiveToolNames();
	const baseToolNames =
		pluginTurnActiveToolNames ??
		readActiveToolNames(
			options.codingTools,
			stateActivation,
			options.knowledgeAvailable,
			options.activation,
			options.toolDisclosure,
		);
	const activeToolNames = [
		...options.executionRuntime.projectExecutionNames(
			baseToolNames,
			pluginTurnActiveToolNames ? { mode: "explicit", toolNames: baseToolNames } : stateActivation,
		),
		...selectCodingAgentToolRegistrations(options.specializedToolRegistrations, stateActivation).map(
			({ tool }) => tool.name,
		),
		...(options.todoEnabled ? [options.todoToolRegistration.tool.name] : []),
		...(options.memoryRuntime ? [options.memoryRuntime.toolRegistration.tool.name] : []),
		...(options.askUserQuestionRuntime.isEnabled() ? [CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME] : []),
		...(options.extensionToolRuntime?.readActiveToolNames(stateActivation, options.session.readSessionId()) ?? []),
	];
	const projectedActiveToolNames =
		pluginTurnActiveToolNames === undefined && options.turnCapabilityAssembly.projectIdleActiveToolNames
			? options.turnCapabilityAssembly.projectIdleActiveToolNames(activeToolNames, stateActivation)
			: activeToolNames;
	const contextWindow = options.modelRuntime.readCurrentModel().contextWindow;
	const contextUsage = options.contextRuntime.readUsage(contextWindow);
	const override = options.configurationState.readActiveToolNamesOverride();
	return {
		contextTokens: contextUsage.tokens,
		contextPercent: contextUsage.percent,
		contextWindow,
		...(contextUsage.composition ? { contextComposition: contextUsage.composition } : {}),
		activeToolNames: override
			? override.filter((toolName) => options.turnCapabilityAssembly.readAvailableTools().has(toolName))
			: [...new Set(projectedActiveToolNames)],
	};
}

function readActiveToolNames(
	tools: CodingToolsRuntimeComposition,
	activation: CodingAgentToolActivation,
	knowledgeAvailable: boolean,
	baseActivation: CodingAgentToolActivation,
	toolDisclosure: CodingAgentToolDisclosurePort,
): readonly string[] {
	const declarations = tools.registry
		.snapshot()
		.registrations.map(({ tool }) => tools.readToolDeclaration(tool.name))
		.filter((registration): registration is CodingAgentRuntimeToolRegistration => registration !== undefined);
	const selected = selectCodingAgentToolRegistrations(
		declarations.filter(
			({ availabilityPolicy }) =>
				availabilityPolicy !== "knowledge-runtime" ||
				(knowledgeAvailable && baseActivation.mode === "scope" && baseActivation.scope === "kb-processing"),
		),
		activation,
	).map(({ tool }) => tool.name);
	return toolDisclosure.selectListedToolNames({ activation, eligibleNames: selected });
}

function createStateActivation(options: CodingAgentSessionRuntimeResourcesOptions): CodingAgentToolActivation {
	if (options.activation.mode !== "scope") return options.activation;
	return {
		...options.activation,
		capabilities: new Set([
			...(options.activation.capabilities ?? []),
			...(options.backgroundTasksAvailable ? ["bg-tasks"] : []),
			...(options.knowledgeAvailable && options.activation.scope === "kb-processing" ? ["knowledge"] : []),
		]),
	};
}
