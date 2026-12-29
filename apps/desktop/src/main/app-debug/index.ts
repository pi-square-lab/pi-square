import { streamSimple } from "@pi-square/ai";
import { app } from "electron";
import { getOrCreateSharedModelRuntime } from "../agent-runtime/host-services.js";
import { getDesktopProviderObservationRuntime } from "../agent-runtime/provider-observation.js";
import { getBatchTaskExecutorState } from "../batch-tasks/batch-task-executor.js";
import { getDesktopBatchTaskService } from "../batch-tasks/batch-task-service.js";
import { getApplicationCacheService } from "../cache/application-cache-service.js";
import { readDesktopConfig } from "../config/desktop-config-store.js";
import { getDesktopConversationService } from "../conversations/desktop-conversation-service.js";
import { DEFAULT_CONVERSATION_CWD } from "../ipc/fs.js";
import { getDesktopModelCredentialStore } from "../models/model-credential-store.js";
import { onDesktopModelSettingsChanged } from "../models/model-settings-host.js";
import { readModelsConfigSync } from "../models/model-settings-service.js";
import { getDesktopSchedulerService } from "../scheduler/scheduler-service.js";
import { getSchedulerTaskExecutorState } from "../scheduler/task-executor.js";
import { AppDebugCatalog } from "./catalog.js";
import { createConversationDebugDefinitions } from "./conversation/definitions.js";
import { createDebugInfoDefinition } from "./debug-info.js";
import { createLifecycleDebugDefinitions } from "./lifecycle/definitions.js";
import { createProviderDebugDefinitions } from "./provider/definitions.js";
import { createManagedDefinition, isManagedDebugProfile } from "./provider/managed-definition.js";
import { AppDebugRuntime } from "./runtime.js";
import { createRuntimeCanaryConsumerDefinitions } from "./runtime-canary/consumer-definitions.js";
import { createUiDebugDefinitions } from "./ui/definitions.js";
import type { RendererCdpConfiguration } from "./ui/renderer-cdp.js";

export interface AppDebugRuntimeOptions {
	rendererCdp: RendererCdpConfiguration;
	requestQuit: () => void;
}

export function createAppDebugRuntime(options: AppDebugRuntimeOptions): AppDebugRuntime {
	const catalog = new AppDebugCatalog();
	catalog.register(createDebugInfoDefinition());
	for (const definition of createConversationDebugDefinitions(getDesktopConversationService())) {
		catalog.register(definition);
	}
	for (const definition of createLifecycleDebugDefinitions(options.requestQuit)) {
		catalog.register(definition);
	}
	if (isManagedDebugProfile(app.isPackaged, process.env)) {
		for (const multi of [false, true])
			catalog.register(
				createManagedDefinition(
					{
						cache: getApplicationCacheService().namespace("managed-model-probe"),
						provider(id) {
							const { providers } = readModelsConfigSync();
							return Object.hasOwn(providers, id) ? providers[id] : undefined;
						},
						credential: (ref) => getDesktopModelCredentialStore().get(ref),
						proxy: async () => (await readDesktopConfig()).proxy,
						watch: onDesktopModelSettingsChanged,
					},
					multi,
				),
			);
	}
	const providerObservationRuntime = getDesktopProviderObservationRuntime();
	for (const definition of createProviderDebugDefinitions({
		models: getOrCreateSharedModelRuntime(),
		streamFn:
			providerObservationRuntime?.streamFn ??
			((model, context, streamOptions) => streamSimple(model, context, streamOptions)),
	})) {
		catalog.register(definition);
	}
	for (const definition of createRuntimeCanaryConsumerDefinitions({
		scheduler: getDesktopSchedulerService(),
		batch: getDesktopBatchTaskService(),
		readSchedulerState: getSchedulerTaskExecutorState,
		readBatchState: getBatchTaskExecutorState,
		conversationCwd: DEFAULT_CONVERSATION_CWD,
	})) {
		catalog.register(definition);
	}
	for (const definition of createUiDebugDefinitions(options.rendererCdp)) {
		catalog.register(definition);
	}
	return new AppDebugRuntime(catalog);
}

export { AppDebugRuntime } from "./runtime.js";
export type { DebugContext, DebugDefinition, DebugMetadata, DebugSearchResult, JsonValue } from "./types.js";
export { DebugError } from "./types.js";
