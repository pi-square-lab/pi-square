import type { CodingAgentRuntimeCompositionOptions } from "../contracts/index.js";

export type CodingAgentSessionInitializationProfile = Pick<
	CodingAgentRuntimeCompositionOptions,
	| "additionalHookAdapterFactories"
	| "createSessionHookAdapterFactories"
	| "activation"
	| "agentDir"
	| "createCompactionExtensionRuntime"
	| "createContextRuntime"
	| "createMemoryRolloverRuntime"
	| "createPluginMcpRuntime"
	| "createPluginRuntime"
	| "createPromptRuntimeSources"
	| "createSessionExecutionEnvironment"
	| "createPromptResourceResolver"
	| "createSessionExtensionDefinitions"
	| "sessionExtensionFunctions"
	| "createSystemPromptOptionsResolver"
	| "createTodoRuntime"
	| "generateCompaction"
	| "hookConfigLayers"
	| "initialModel"
	| "initialThinkingLevel"
	| "knowledgeRuntime"
	| "maxStopHookContinuations"
	| "modelInputImageProcessor"
	| "imageTextRecognizer"
	| "ocrMaxConcurrent"
	| "promptResourceSource"
	| "promptSettingsSource"
	| "resolveCompactionSettings"
	| "resolveToolDisclosure"
	| "resolveCodemodeLevel"
	| "codemodeSandboxAssets"
	| "readSessionAssistancePreference"
	| "resolveModePrompt"
	| "resolvePromptResource"
	| "resolveSystemPromptOptions"
	| "systemPromptAdvertisedToolNames"
	| "toolDisclosure"
	| "turnSnapshotStore"
	| "workspaceFacts"
>;

export function createCodingAgentSessionInitializationProfile(
	options: CodingAgentRuntimeCompositionOptions,
): CodingAgentSessionInitializationProfile {
	if ((options.promptResourceSource === undefined) !== (options.promptSettingsSource === undefined)) {
		throw new Error("promptResourceSource and promptSettingsSource must be provided together");
	}

	return {
		additionalHookAdapterFactories: options.additionalHookAdapterFactories,
		createSessionHookAdapterFactories: options.createSessionHookAdapterFactories,
		activation: options.activation,
		agentDir: options.agentDir,
		createCompactionExtensionRuntime: options.createCompactionExtensionRuntime,
		createContextRuntime: options.createContextRuntime,
		createMemoryRolloverRuntime: options.createMemoryRolloverRuntime,
		createPluginMcpRuntime: options.createPluginMcpRuntime,
		createPluginRuntime: options.createPluginRuntime,
		createPromptRuntimeSources: options.createPromptRuntimeSources,
		createSessionExecutionEnvironment: options.createSessionExecutionEnvironment,
		createPromptResourceResolver: options.createPromptResourceResolver,
		createSessionExtensionDefinitions: options.createSessionExtensionDefinitions,
		sessionExtensionFunctions: options.sessionExtensionFunctions,
		createSystemPromptOptionsResolver: options.createSystemPromptOptionsResolver,
		createTodoRuntime: options.createTodoRuntime,
		generateCompaction: options.generateCompaction,
		hookConfigLayers: options.hookConfigLayers,
		initialModel: options.initialModel,
		initialThinkingLevel: options.initialThinkingLevel,
		knowledgeRuntime: options.knowledgeRuntime,
		maxStopHookContinuations: options.maxStopHookContinuations,
		modelInputImageProcessor: options.modelInputImageProcessor,
		imageTextRecognizer: options.imageTextRecognizer,
		ocrMaxConcurrent: options.ocrMaxConcurrent,
		promptResourceSource: options.promptResourceSource,
		promptSettingsSource: options.promptSettingsSource,
		resolveCompactionSettings: options.resolveCompactionSettings,
		resolveToolDisclosure: options.resolveToolDisclosure,
		resolveCodemodeLevel: options.resolveCodemodeLevel,
		codemodeSandboxAssets: options.codemodeSandboxAssets,
		readSessionAssistancePreference: options.readSessionAssistancePreference,
		resolveModePrompt: options.resolveModePrompt,
		resolvePromptResource: options.resolvePromptResource,
		resolveSystemPromptOptions: options.resolveSystemPromptOptions,
		systemPromptAdvertisedToolNames: options.systemPromptAdvertisedToolNames,
		toolDisclosure: options.toolDisclosure,
		turnSnapshotStore: options.turnSnapshotStore,
		workspaceFacts: options.workspaceFacts,
	};
}
