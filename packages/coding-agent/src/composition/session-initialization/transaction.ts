import type { Message } from "@pi-square/ai";
import {
	InitializationRollbackScope,
	type RuntimeAgentSessionPlan,
	type RuntimeAgentSessionPreparationContext,
	type RuntimeObservationPublisher,
	type RuntimeResourceContext,
} from "@pi-square/runtime-core";
import type { ModelCallContributionContext } from "@pi-square/runtime-core/kernel";
import type { CodingAgentRuntimeModelAdapter } from "../../adapters/runtime-core/model-runtime-adapter.js";
import { selectAgentPlugins, validateAgentResourceSelection } from "../../agent-configuration/resource-selection.js";
import { AGENT_SESSION_CONFIGURATION } from "../../agent-configuration/session-configuration-extension.js";
import { CodingAgentExtensionRunBridge } from "../../extensions/runtime/extension-run-bridge.js";
import type { CodingAgentExtensionToolRuntime } from "../../extensions/runtime/extension-tool-runtime.js";
import { CODING_AGENT_GOAL_RUNTIME, supportsGoalMode } from "../../features/goal/goal-session-extension.js";
import { createGoalTools } from "../../features/goal/tools.js";
import { CodingAgentPluginConfigurationRuntime } from "../../plugins/runtime/plugin-configuration-runtime.js";
import { PluginToolEffectCommits } from "../../plugins/runtime/tool-effect-commits.js";
import type { ConversationScenario } from "../../profiles/index.js";
import type { CodingAgentToolActivation } from "../../runtime-contracts/index.js";
import type { CodingAgentConversationContextOverlay } from "../../sessions/projection/conversation-context-overlay.js";

import type { CodingAgentRuntimeSessionOptions } from "../contracts/index.js";
import type { CodingAgentSessionResourceIndexes } from "../session-lifecycle/resource-lifecycle.js";
import { createCodingAgentSessionResourceLifecycle } from "../session-lifecycle/resource-lifecycle.js";
import type { CodingAgentSessionConversationResources } from "../session-lifecycle/runtime-resources.js";
import type { CodingAgentMcpSessionCoordinator } from "../tool-surface/mcp-session-coordinator.js";
import type { CodingToolsRuntimeComposition } from "../tool-surface/runtime-tools-composition.js";
import {
	type CodingAgentTurnCapabilitySessionAssembly,
	createCodingAgentTurnCapabilitySessionAssembly,
} from "../turn/capability-session-assembly.js";
import type { CodingAgentImageSettingsSnapshotRouter } from "../turn/image-settings-snapshot-router.js";
import type { ProductTurnBindings } from "../turn/product-backend.js";
import { createCodingAgentSessionContextAssembly } from "./context-assembly.js";
import { createCodingAgentSessionInitializationTimeline } from "./initialization-timeline.js";
import { createCodingAgentSessionPeripheralAssembly } from "./peripheral-assembly.js";
import type { CodingAgentSessionInitializationProfile } from "./profile.js";

export interface CodingAgentSessionInitializationRegistry {
	readonly indexes: CodingAgentSessionResourceIndexes;
}

export interface CodingAgentSessionInitializationTransactionOptions {
	readonly profile: CodingAgentSessionInitializationProfile;
	readonly productTurns: ProductTurnBindings;
	readonly cwd: string;
	readonly scenario: ConversationScenario;
	readonly activation: CodingAgentToolActivation;
	readonly knowledgeAvailable: boolean;
	readonly backgroundTasksAvailable: boolean;
	readonly codingTools: CodingToolsRuntimeComposition;
	readonly registry: CodingAgentSessionInitializationRegistry;
	readonly mcpCoordinator: CodingAgentMcpSessionCoordinator;
	readonly conversation: CodingAgentSessionConversationResources;
	readonly readConversationModelMessages: (sessionId: string) => Promise<readonly Message[]>;
	readonly conversationContextOverlay: CodingAgentConversationContextOverlay;
	readonly modelAdapter: CodingAgentRuntimeModelAdapter;
	readonly extensionToolRuntime?: CodingAgentExtensionToolRuntime;
	readonly resolveActivation: (
		context: ModelCallContributionContext,
		activeToolNamesOverride?: readonly string[],
	) => CodingAgentToolActivation;
	readonly imageSettingsSnapshots: CodingAgentImageSettingsSnapshotRouter;
}

export interface CodingAgentSessionInitializationTransaction {
	prepare(
		sessionOptions: CodingAgentRuntimeSessionOptions,
		resourceContext: RuntimeResourceContext,
		agentSessionContext: RuntimeAgentSessionPreparationContext,
	): Promise<RuntimeAgentSessionPlan>;
}

/** 创建单个 Session 的完整对象图，并在提交前统一持有初始化失败回滚责任。 */
export function createCodingAgentSessionInitializationTransaction(
	options: CodingAgentSessionInitializationTransactionOptions,
): CodingAgentSessionInitializationTransaction {
	return {
		prepare: (sessionOptions, resourceContext, agentSessionContext) =>
			initializeSession(options, sessionOptions, resourceContext, agentSessionContext.observationPublisher),
	};
}

async function initializeSession(
	options: CodingAgentSessionInitializationTransactionOptions,
	sessionOptions: CodingAgentRuntimeSessionOptions,
	resourceContext: RuntimeResourceContext,
	agentSessionObservations: RuntimeObservationPublisher,
): Promise<RuntimeAgentSessionPlan> {
	const profile = options.profile;
	const activeSessionId = sessionOptions.sessionId;
	const timeline = createCodingAgentSessionInitializationTimeline({
		sessionId: sessionOptions.sessionId,
		operation: resourceContext.operation,
		observationPublisher: agentSessionObservations,
	});
	const rollback = new InitializationRollbackScope();
	const extensionEvents = new CodingAgentExtensionRunBridge(options.extensionToolRuntime?.runnerGenerations);
	try {
		options.registry.indexes.resourceContexts.set(activeSessionId, resourceContext);
		rollback.defer({
			id: "resource-context-binding",
			rollback: () => {
				if (options.registry.indexes.resourceContexts.get(activeSessionId) === resourceContext) {
					options.registry.indexes.resourceContexts.delete(activeSessionId);
				}
			},
		});
		rollback.defer({
			id: "conversation-context-overlay",
			rollback: () => options.conversationContextOverlay.clear(activeSessionId),
		});
		if (sessionOptions.sessionTools) {
			options.extensionToolRuntime?.replaceSessionTools(activeSessionId, sessionOptions.sessionTools);
			rollback.defer({
				id: "session-tool-overlay",
				rollback: () => options.extensionToolRuntime?.clearSessionTools(activeSessionId),
			});
		}
		const sessionCwd = sessionOptions.cwd ?? options.cwd;
		const peripherals = await timeline.measure("peripherals", () =>
			createCodingAgentSessionPeripheralAssembly({
				profile,
				sessionOptions,
				sessionCwd,
				scenario: options.scenario,
				activation: options.activation,
				codingTools: options.codingTools,
				indexes: options.registry.indexes,
				mcpCoordinator: options.mcpCoordinator,
				isExtensionTool: (toolName, sessionId) =>
					options.extensionToolRuntime?.hasTool(toolName, sessionId) === true,
				resourceContext,
				configurationSource: options.imageSettingsSnapshots,
				observationPublisher: agentSessionObservations,
				readSessionId: () => activeSessionId,
				resolveSessionKey: () =>
					options.conversation.resolveSessionPath(activeSessionId) ??
					options.conversation.resolveConversationPath(activeSessionId),
				resolveActivation: options.resolveActivation,
				deferRollback: (task) => {
					rollback.defer(task);
				},
			}),
		);
		const context = timeline.measureSync("context", () =>
			createCodingAgentSessionContextAssembly({
				profile,
				sessionOptions,
				sessionCwd,
				scenario: options.scenario,
				resourceContext,
				peripherals,
				modelAdapter: options.modelAdapter,
				extensionEvents,
				readSessionId: () => activeSessionId,
				resolveConversationPath: options.conversation.resolveConversationPath,
				readConversationModelMessages: options.readConversationModelMessages,
				observationPublisher: agentSessionObservations,
				deferRollback: (task) => {
					rollback.defer(task);
				},
			}),
		);
		const {
			baseCapabilities,
			askUserQuestionRuntime,
			configurationState,
			executionRuntime,
			memoryRuntime,
			planModeRuntime,
			pluginMcpRuntime,
			pluginRuntime,
			specializedToolFeature,
			specializedToolRegistrations,
			sessionExtensions,
			todoEnabled,
			todoRegistration,
			todoRuntime,
			toolDisclosure,
			turnFileChangesParticipant,
		} = peripherals;
		const { contextRuntime, hookRuntime, imageTextProjection, memoryController, modelRuntime } = context;
		const agentConfiguration = sessionExtensions.services.require(AGENT_SESSION_CONFIGURATION);
		// 目标工具按请求帧贡献，不在静态快照中；仅给受管后端补全声明上限，不开放直接调用。
		const goalTools = supportsGoalMode(options.scenario)
			? createGoalTools(sessionExtensions.services.require(CODING_AGENT_GOAL_RUNTIME))
			: [];
		configurationState.setPluginSelection((plugins) =>
			selectAgentPlugins(plugins, agentConfiguration.readAdmitted().plugins),
		);
		let attachedTurnCapabilityAssembly: CodingAgentTurnCapabilitySessionAssembly | undefined;
		let readCurrentActiveToolNames: (() => readonly string[]) | undefined;
		let lastReportedActiveToolNames: string | undefined;
		const reportActiveToolNames = async (activeToolNames: readonly string[]): Promise<void> => {
			const fingerprint = [...activeToolNames].sort().join("\0");
			if (fingerprint === lastReportedActiveToolNames) return;
			lastReportedActiveToolNames = fingerprint;
			await resourceContext.reportObservation({
				type: "active_tools_update",
				source: "agent",
				activeToolNames: [...activeToolNames],
			});
		};
		const pluginConfigurationRuntime = new CodingAgentPluginConfigurationRuntime({
			configurationState,
			source: pluginRuntime,
			observationPublisher: agentSessionObservations,
			apply: async (agentPlugins) => {
				await pluginMcpRuntime?.reconfigure(agentPlugins);
				if (!attachedTurnCapabilityAssembly) {
					throw new Error("Coding Agent Plugin configuration runtime is not attached to Turn capabilities");
				}
				await attachedTurnCapabilityAssembly.reconfigureAgentPluginSkills(agentPlugins);
			},
			onApplied: async (phase) => {
				if (phase !== "idle-apply") return;
				attachedTurnCapabilityAssembly?.invalidateIdlePluginActiveToolNames();
				if (!readCurrentActiveToolNames) return;
				try {
					await reportActiveToolNames(readCurrentActiveToolNames());
				} catch {
					// Session observation delivery is non-critical and cannot fail idle plugin reconfiguration.
				}
			},
		});
		const resourceLifecycleAssembly = createCodingAgentSessionResourceLifecycle({
			session: {
				initialSessionId: sessionOptions.sessionId,
				readSessionId: () => activeSessionId,
				cwd: sessionCwd,
				parentSessionPath: sessionOptions.parentSessionPath,
				parentEntryId: sessionOptions.parentEntryId,
			},
			conversation: options.conversation,
			resourceContext,
			indexes: options.registry.indexes,
			hookRuntime,
			extensionEvents,
			extensionToolRuntime: options.extensionToolRuntime,
			conversationContextOverlay: options.conversationContextOverlay,
			modelRuntime,
			contextRuntime,
			memoryRuntime,
			memoryController,
			sessionExtensions,
			turnFileChangesParticipant,
			todoToolRegistration: todoRegistration,
			todoEnabled,
			executionRuntime,
			configurationState,
			pluginConfigurationRuntime,
			pluginMcpRuntime,
			toolDisclosure,
			codingTools: options.codingTools,
			specializedToolRegistrations,
			activation: options.activation,
			knowledgeAvailable: options.knowledgeAvailable,
			backgroundTasksAvailable: options.backgroundTasksAvailable,
			askUserQuestionRuntime,
			observationPublisher: agentSessionObservations,
		});
		rollback.defer({
			id: "hook-session",
			rollback: () => resourceLifecycleAssembly.disposeHookSession(),
		});
		const createPromptRuntimeSources = profile.createPromptRuntimeSources;
		const effects = new PluginToolEffectCommits();
		const turnCapabilityAssembly = await timeline.measure("turn-capabilities", () =>
			createCodingAgentTurnCapabilitySessionAssembly({
				childToolCeiling:
					sessionOptions.parentSessionPath && options.activation.mode === "explicit"
						? options.activation.toolNames
						: undefined,
				agentConfiguration,
				readAllAgentPlugins: () => configurationState.readRawAgentPlugins(),
				session: {
					initialSessionId: activeSessionId,
					readSessionId: () => activeSessionId,
					cwd: sessionCwd,
					scenario: options.scenario,
					agentDir: profile.agentDir,
					includeAgentSkills: sessionOptions.includeAgentSkills,
					systemPromptAddon: sessionOptions.systemPromptAddon,
					systemPromptCachePrefixAddon: sessionOptions.systemPromptCachePrefixAddon,
					systemPromptVolatileAddon: sessionOptions.systemPromptVolatileAddon,
					promptCacheKey: sessionOptions.promptCacheKey,
				},
				activation: {
					resolve: (context) =>
						options.resolveActivation(context, configurationState.readActiveToolNamesOverride()),
					readAgentMode: () => configurationState.readAgentMode(),
					readAgentPlugins: () => configurationState.readAgentPlugins(),
					readActiveToolNamesOverride: () => configurationState.readActiveToolNamesOverride(),
					bindForTurn: () => {
						const revision = configurationState.captureRevision();
						return {
							resolve: (context) => options.resolveActivation(context, revision.activeToolNamesOverride),
							agentMode: revision.agentMode,
							agentPlugins: revision.agentPlugins,
							activeToolNamesOverride: revision.activeToolNamesOverride,
						};
					},
				},
				codemode: { readLevel: profile.resolveCodemodeLevel, sandboxAssets: profile.codemodeSandboxAssets },
				prompt: {
					runtimeSourceFactory: createPromptRuntimeSources
						? ({ runtimeSkillPaths }) =>
								createPromptRuntimeSources({
									sessionOptions,
									cwd: sessionCwd,
									agentDir: profile.agentDir,
									scenario: options.scenario,
									runtimeSkillPaths,
								})
						: undefined,
					systemPromptOptionsResolver:
						profile.createSystemPromptOptionsResolver?.(sessionOptions) ?? profile.resolveSystemPromptOptions,
					promptResourceResolver:
						profile.createPromptResourceResolver?.(sessionOptions, todoRuntime) ?? profile.resolvePromptResource,
					resourceSource: profile.promptResourceSource,
					settingsSource: profile.promptSettingsSource,
					systemPromptAdvertisedToolNames: profile.systemPromptAdvertisedToolNames,
					workspaceFacts: profile.workspaceFacts,
					resolveModePrompt: profile.resolveModePrompt,
				},
				baseCapabilities: { ...baseCapabilities, observationPublisher: agentSessionObservations },
				codingTools: options.codingTools,
				executionRuntime,
				specializedToolFeature,
				specializedToolRegistrations,
				continuationSources: sessionExtensions.continuationSources,
				toolEffectCommits: effects,
				todoRuntime,
				planModeRuntime,
				todoToolRegistration: todoEnabled ? todoRegistration : undefined,
				memoryRuntime,
				contextRuntime,
				conversationContextProjector: options.conversationContextOverlay,
				modelRuntime,
				modelInputImageProcessor: profile.modelInputImageProcessor,
				imageTextProjection,
				hookRuntime,
				pluginRuntime,
				pluginMcpRuntime,
				mcpCatalog: () => options.mcpCoordinator.readSessionCatalog(activeSessionId),
				toolDisclosure,
				extensionEvents,
				extensionToolRuntime: options.extensionToolRuntime,
				initializationTimeline: timeline,
				imageSettingsSnapshots: options.imageSettingsSnapshots,
				reportActiveToolNames,
			}),
		);
		attachedTurnCapabilityAssembly = turnCapabilityAssembly;
		rollback.defer({
			id: "capability-composition",
			rollback: () => turnCapabilityAssembly.dispose(),
		});
		const preparedResources = resourceLifecycleAssembly.prepareTurnCapabilityAssembly(turnCapabilityAssembly);
		rollback.defer({
			id: "session-bindings",
			rollback: () => resourceLifecycleAssembly.rollbackBindings(),
		});
		let activated = false;
		let appliedPluginSelection: string | undefined;
		return {
			definition: {
				capabilities: turnCapabilityAssembly.capabilityDefinition,
				modelBindingProvider: {
					bind: (context) => {
						const configuration = agentConfiguration.readAdmitted();
						if (!context) return modelRuntime.bind();
						const configured = configuration.modelKey !== null || configuration.thinkingLevel !== null;
						const requested = context.request?.model;
						// 产品后端单独管理会话默认选择。仅模型绑定预览，配置准入仍按原 Turn 提交。
						const binding =
							configured || requested?.key !== undefined || requested?.reasoning !== undefined
								? { ...context, reason: "preview" as const }
								: context;
						if (!configured) return modelRuntime.bind(binding);
						return modelRuntime.bind({
							...binding,
							request: {
								payload: context.request?.payload,
								displayText: context.request?.displayText ?? "",
								...context.request,
								model: {
									key: configuration.modelKey ?? undefined,
									reasoning: configuration.thinkingLevel ?? undefined,
									...context.request?.model,
								},
							},
						});
					},
				},
			},
			beforeSnapshotAcquire: (context) =>
				agentConfiguration.admit(
					context,
					async (configuration) => {
						const selection = JSON.stringify(configuration.plugins);
						if (selection !== appliedPluginSelection) pluginConfigurationRuntime.refreshSelection();
						await pluginConfigurationRuntime.synchronize("turn-apply");
						await options.mcpCoordinator.refreshSession(activeSessionId, context?.reason === "turn");
						await turnCapabilityAssembly.refreshConfigurationResources(context?.signal);
						validateAgentResourceSelection(configuration, agentConfiguration.readCatalog());
						appliedPluginSelection = selection;
					},
					"reject",
				),
			async activate(binding) {
				try {
					await timeline.measure("initial-system-prompt", () =>
						turnCapabilityAssembly.previewInitialSystemPrompt(binding.acquirePreviewSnapshot),
					);
					const resources = preparedResources.activate(binding);
					if (resourceContext.isIdle)
						pluginConfigurationRuntime.bindSession(() => resourceContext.isIdle?.() === true);
					options.productTurns.set(resources.snapshotProvider, {
						capabilities: resources.snapshotProvider,
						effects,
						hooks: hookRuntime,
						get available() {
							const declarations = new Map(turnCapabilityAssembly.readAvailableTools());
							for (const tool of goalTools) declarations.set(tool.name, tool);
							return declarations;
						},
						get plugins() {
							return configurationState.readAgentPlugins();
						},
					});
					readCurrentActiveToolNames = () => resources.stateSource.read().activeToolNames;
					rollback.commit();
					activated = true;
					timeline.finish("completed");
					return resources;
				} catch (error) {
					timeline.finish("failed");
					throw error;
				}
			},
			onFailure: () => timeline.finish("failed"),
			dispose: () =>
				activated
					? preparedResources.dispose()
					: rollback.dispose("Coding Agent Session initialization rollback failed"),
		};
	} catch (error) {
		try {
			return await rollback.rollback(error, "Session resource initialization and rollback failed");
		} finally {
			timeline.finish("failed");
		}
	}
}
