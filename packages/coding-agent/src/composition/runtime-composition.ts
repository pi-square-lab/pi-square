import {
	InitializationRollbackScope,
	type RuntimeAgentSessionResourcesOptions,
	type RuntimeSessionCreateRequest,
} from "@pi-square/runtime-core";
import { selectConversationDocumentModelMessages } from "@pi-square/runtime-core/conversation";
import type { McpRuntimeToolView } from "@pi-square/runtime-mcp";
import { CodingAgentRuntimeModelAdapter } from "../adapters/runtime-core/model-runtime-adapter.js";
import { CodingAgentExtensionToolRuntime } from "../extensions/runtime/extension-tool-runtime.js";
import { CodingAgentConversationContextOverlay } from "../sessions/projection/conversation-context-overlay.js";
import { CodingAgentConversationContextProjector } from "../sessions/projection/conversation-context-projector.js";
import type { CodingAgentRuntimeComposition, CodingAgentRuntimeCompositionOptions } from "./contracts/index.js";

export {
	CODING_AGENT_BUILTIN_SOURCE,
	publishCodingAgentExecutionRuntimeDefinition,
} from "./agent-runtime/composition-agent-runtime.js";
export {
	type CodingAgentExecutionRuntimeDefinitionOptions,
	createCodingAgentExecutionRuntimeDefinition,
} from "./agent-runtime/execution-definition.js";
export { parseCodingAgentRuntimeSessionConfiguration } from "./contracts/index.js";
export {
	type CodingAgentRuntimeHostSessionOverrides,
	createCodingAgentRuntimeHostSessionConfig,
	createCodingAgentRuntimeSessionAgentSelection,
	createCodingAgentRuntimeSessionSelection,
	createIsolatedCodingAgentRuntimeHostSession,
	type IsolatedCodingAgentRuntimeHostSessionOptions,
} from "./runtime-host-session-config.js";

import {
	type CodingAgentCompositionAgentRuntimeScope,
	createCodingAgentCompositionAgentRuntimeScope,
} from "./agent-runtime/composition-agent-runtime.js";

export type { CodingAgentRuntimeToolRegistration } from "../runtime-contracts/index.js";
export type {
	CodingAgentInitialTodoLockSource,
	CodingAgentObservationHubOptions,
	CodingAgentObservationRoute,
	CodingAgentPromptRuntimeSourceContext,
	CodingAgentPromptRuntimeSources,
	CodingAgentRuntimeAgentIdentity,
	CodingAgentRuntimeAgentOptions,
	CodingAgentRuntimeAgentReference,
	CodingAgentRuntimeComposition,
	CodingAgentRuntimeCompositionOptions,
	CodingAgentRuntimeExtensionControls,
	CodingAgentRuntimeSessionConfiguration,
	CodingAgentRuntimeSessionControls,
	CodingAgentRuntimeSessionHookLifecycle,
	CodingAgentRuntimeSessionOptions,
	CodingAgentRuntimeToolAccess,
} from "./contracts/index.js";

import {
	type CodingAgentObservationRuntime,
	createCodingAgentObservationRuntime,
} from "./observability/observation-runtime.js";

import { createCodingAgentSessionInitializationProfile } from "./session-initialization/profile.js";
import { createCodingAgentSessionInitializationTransaction } from "./session-initialization/transaction.js";
import { createCodingAgentCompositionShutdown } from "./session-lifecycle/composition-shutdown.js";
import { createCodingAgentRuntimeExtensionControls } from "./session-lifecycle/extension-controls.js";
import { CodingAgentCompositionResourceRegistry } from "./session-lifecycle/resource-registry.js";
import { createCodingAgentRuntimeSessionControls } from "./session-lifecycle/session-controls.js";
import { readCodingAgentSessionOptions, selectCodingAgentSession } from "./session-selection.js";
import { createCodingAgentRuntimeToolSurface } from "./tool-surface/runtime-tool-surface.js";
import { CodingAgentImageSettingsSnapshotRouter } from "./turn/image-settings-snapshot-router.js";
import {
	type CodingAgentProductBackendFactory,
	createProductBackend,
	type ProductTurnBindings,
} from "./turn/product-backend.js";

/**
 * Coding Agent Runtime 的共享组合入口。
 *
 * 它组合 Coding Agent 产品能力；平台持久化必须由宿主显式注入。
 */
export async function createCodingAgentRuntimeComposition(
	options: CodingAgentRuntimeCompositionOptions,
	productBackend: CodingAgentProductBackendFactory,
): Promise<CodingAgentRuntimeComposition> {
	if (typeof productBackend !== "function") throw new Error("A managed product backend is required");
	if (
		"conversationOwnershipManager" in options ||
		"runtimeHostRetrySettings" in options ||
		options.enableSubagents ||
		"streamFn" in options
	) {
		throw new Error("The selected product backend owns storage, retries and child execution");
	}
	const observationRuntime = createCodingAgentObservationRuntime({
		publisher: options.observationPublisher,
		hub: options.observationHub,
	});
	const rollback = new InitializationRollbackScope();
	rollback.defer({ id: "observation-hub", rollback: () => observationRuntime.hub.close() });
	try {
		const agentRuntimeScope = createCodingAgentCompositionAgentRuntimeScope({
			configuration: options.agentRuntime,
			observationPublisher: observationRuntime.publisher,
		});
		rollback.defer({ id: "agent-runtime", rollback: () => agentRuntimeScope.close() });
		const composition = await assembleCodingAgentRuntimeComposition(
			options,
			observationRuntime,
			agentRuntimeScope,
			productBackend,
			rollback,
		);
		rollback.commit();
		return composition;
	} catch (error) {
		return rollback.rollback(error, "Coding Agent Composition assembly and rollback failed");
	}
}

async function assembleCodingAgentRuntimeComposition(
	options: CodingAgentRuntimeCompositionOptions,
	observationRuntime: CodingAgentObservationRuntime,
	agentRuntimeScope: CodingAgentCompositionAgentRuntimeScope,
	productBackend: CodingAgentProductBackendFactory,
	rollback: InitializationRollbackScope,
): Promise<CodingAgentRuntimeComposition> {
	const observationPublisher = observationRuntime.publisher;
	const cwd = options.cwd ?? ".";
	const scenario = options.scenario ?? "cli";
	const sessionInitializationProfile = createCodingAgentSessionInitializationProfile(options);
	const extensionToolRuntime = new CodingAgentExtensionToolRuntime(options.extensionTools ?? []);
	const resourceRegistry = new CodingAgentCompositionResourceRegistry();
	const imageSettingsSnapshots = new CodingAgentImageSettingsSnapshotRouter(observationPublisher);
	const toolSurface = await createCodingAgentRuntimeToolSurface({
		cwd,
		agentDir: options.agentDir,
		scenario,
		activation: options.activation,
		knowledgeRuntime: options.knowledgeRuntime,
		inheritedMcpView: EMPTY_MCP_TOOL_VIEW,
		mcpSource: options.mcpSource,
		indexes: resourceRegistry.indexes,
		tokenBudget: options.tokenBudget,
		reservedOutputTokens: options.reservedOutputTokens,
		createToolEnvironment: options.createToolEnvironment,
		resultPolicy: options.codingToolResultPolicy,
		configurationSource: imageSettingsSnapshots,
		observationPublisher,
	});
	const {
		activation: effectiveActivation,
		backgroundTasksAvailable,
		knowledgeAvailable,
		mcpCoordinator,
		tools,
	} = toolSurface;
	rollback.defer({ id: "coding-tools", rollback: () => tools.dispose() });
	if (mcpCoordinator.sharedRuntimeAvailable) {
		rollback.defer({ id: "mcp-synchronizer", rollback: () => mcpCoordinator.dispose() });
	}
	const persistence = await options.createConversationPersistence({
		conversationDir: options.conversationDir,
	});
	rollback.defer({ id: "history-view", rollback: () => persistence.dispose() });
	const baseConversationContextProjector = new CodingAgentConversationContextProjector();
	const conversationContextOverlay = new CodingAgentConversationContextOverlay(baseConversationContextProjector);
	const modelAdapter = new CodingAgentRuntimeModelAdapter(options.modelRegistry);
	const productTurns: ProductTurnBindings = new WeakMap();
	const sessionInitialization = createCodingAgentSessionInitializationTransaction({
		productTurns,
		profile: sessionInitializationProfile,
		cwd,
		scenario,
		activation: effectiveActivation,
		knowledgeAvailable,
		backgroundTasksAvailable,
		codingTools: tools,
		registry: resourceRegistry,
		mcpCoordinator,
		conversation: persistence,
		readConversationModelMessages: async (sessionId) =>
			selectConversationDocumentModelMessages(await persistence.documentStore.readDocument(sessionId)),
		conversationContextOverlay,
		modelAdapter,
		extensionToolRuntime,
		resolveActivation: toolSurface.resolveActivation,
		imageSettingsSnapshots,
	});
	const agentSelection = agentRuntimeScope.createSelection((agentSessionContext, request) =>
		sessionInitialization.prepare(request.options, request.resourceContext, agentSessionContext),
	);
	const resourceOptions: RuntimeAgentSessionResourcesOptions = {
		runtime: agentRuntimeScope.runtime,
		observationPublisher,
		identity: {
			resolve: (request) => ({ sessionId: readCodingAgentSessionOptions(request).sessionId }),
		},
		sessionConfiguration: {
			resolve: ({ request, resourceContext }) => ({
				options: readCodingAgentSessionOptions(request),
				resourceContext,
			}),
		},
	};
	const runtimeAgentBackend = createProductBackend(productBackend, resourceOptions, productTurns);
	rollback.defer({ id: "product-backend", rollback: () => runtimeAgentBackend.dispose() });
	const runtimeHostBackend = {
		createAssembly: (request: RuntimeSessionCreateRequest) => {
			selectCodingAgentSession(request, agentRuntimeScope.agentId, scenario);
			return runtimeAgentBackend.createAssembly({
				...request,
				agent: {
					...agentSelection,
					definitionRevisionId: request.agent?.definitionRevisionId,
					sessionConfiguration: request.agent?.sessionConfiguration,
				},
			});
		},
	};
	const compositionShutdown = createCodingAgentCompositionShutdown({
		registry: resourceRegistry,
		clearConversationContextOverlay: () => conversationContextOverlay.clearAll(),
		closeConversationRepository: () => persistence.dispose(),
		disposeMcpSynchronizer: mcpCoordinator.sharedRuntimeAvailable ? () => mcpCoordinator.dispose() : undefined,
		disposeCodingTools: () => tools.dispose(),
		closeAgentRuntime: async () => {
			await runtimeAgentBackend.dispose();
			await agentRuntimeScope.close();
		},
		closeObservationHub: () => observationRuntime.hub.close(),
	});
	const sessionControls = createCodingAgentRuntimeSessionControls({
		indexes: resourceRegistry.indexes,
		readAgentIdentity: (sessionId) => agentRuntimeScope.runtime.getSession(sessionId),
		readConversationDocument: (sessionId) => persistence.documentStore.readDocument(sessionId),
		projectConversationContext: (document) => conversationContextOverlay.project(document),
		projectConversationSeed: (document) => baseConversationContextProjector.project(document),
		preserveConversationContext: (targetSessionId, source, targetSeed) =>
			conversationContextOverlay.preserve(targetSessionId, source, targetSeed),
		clearConversationContext: (sessionId) => conversationContextOverlay.clear(sessionId),
		reloadMcp: (sessionId) => mcpCoordinator.refreshSession(sessionId, false),
	});
	const extensionControls = createCodingAgentRuntimeExtensionControls({
		indexes: resourceRegistry.indexes,
		extensionToolRuntime,
	});
	return {
		runtimeHostBackend,
		tools,
		agentRuntime: {
			agentId: agentRuntimeScope.agentId,
		},
		observations: observationRuntime.hub,
		scenario,
		...sessionControls,
		...extensionControls,
		async dispose() {
			await compositionShutdown.dispose();
		},
	};
}

const EMPTY_MCP_TOOL_VIEW: McpRuntimeToolView = Object.freeze({ tools: Object.freeze([]) });
