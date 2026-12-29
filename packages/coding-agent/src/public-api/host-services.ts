/**
 * Coding Agent 的宿主侧状态服务适配器。
 *
 * Runtime 只通过窄 Port 消费这些资源；Desktop Composition Root
 * 可以在进程边界创建并持有具体实现。
 */
import type { RuntimeSharedModelController } from "@pi-square/runtime-core";
import {
	CodingAgentSharedModelController,
	type CodingAgentSharedModelSource,
} from "../adapters/runtime-core/shared-model-controller.js";
import { AuthStorage, type CodingAgentAuthRuntime, createCodingAgentAuthRuntime } from "../auth/index.js";
import { type CodingAgentHtmlExportRuntime, createCodingAgentHtmlExportRuntime } from "../export-html/index.js";
import { createHostBashExecutor } from "../host/command-execution/index.js";
import { createCodingAgentNodeExtensionFactoryLoader } from "../host/extensions/node-extension-factory-loader.js";
import { createCodingAgentNodeSettingsRuntime } from "../host/node-state-services.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../host/tool-environment/node/node-session-execution-environment.js";
import { createCodingAgentNodeToolEnvironment } from "../host/tool-environment/node/node-tool-environment.js";
import {
	type CodingAgentMcpRuntimeToolSourceOptions,
	createCodingAgentMcpRuntimeToolSource,
} from "../mcp/runtime/tool-source.js";
import {
	type CodingAgentModelRuntime,
	createCodingAgentModelRuntime,
	type LocalModelConfigIssue,
} from "../models/index.js";
import {
	type CodingAgentPluginMcpCompositionOptions,
	type CodingAgentPluginMcpRuntimeOptions,
	type CodingAgentPluginMcpToolSurface,
	createCodingAgentPluginMcpRuntime,
} from "../plugins/runtime/mcp-runtime.js";
import type {
	CodingAgentConfigurationValueResolver,
	CodingAgentPluginRuntimeSource,
	CodingAgentRuntimeModelSource,
} from "../runtime-contracts/index.js";
import { SettingsRuntime } from "../settings/index.js";

export {
	AuthStorage,
	createCodingAgentAuthRuntime,
	createCodingAgentHtmlExportRuntime,
	createCodingAgentMcpRuntimeToolSource,
	createCodingAgentModelRuntime,
	createCodingAgentNodeExtensionFactoryLoader,
	createCodingAgentNodeSettingsRuntime,
	createCodingAgentNodeToolEnvironment,
	createCodingAgentNodeSessionExecutionEnvironment,
	createCodingAgentPluginMcpRuntime,
	createHostBashExecutor,
	SettingsRuntime,
};
export type { HostBashExecutor } from "../host/command-execution/index.js";
export {
	type CreateCodingAgentProductSessionOptions,
	createCodingAgentProductSession,
} from "../host/sdk-session/product-session.js";
export { migrateLegacyModelTransport } from "../models/configuration/endpoint-transport.js";
export { resolveActiveToolNames } from "../profiles/index.js";
export { isCodingAgentSessionExecutionToolName } from "../tool-policy/platform-tool-declarations.js";
export type {
	CodingAgentAuthRuntime,
	CodingAgentConfigurationValueResolver,
	CodingAgentHtmlExportRuntime,
	CodingAgentMcpRuntimeToolSourceOptions,
	CodingAgentModelRuntime,
	CodingAgentPluginMcpCompositionOptions,
	CodingAgentPluginMcpRuntimeOptions,
	CodingAgentPluginMcpToolSurface,
	CodingAgentPluginRuntimeSource,
	CodingAgentRuntimeModelSource,
	CodingAgentSharedModelSource,
	LocalModelConfigIssue,
};

export function createCodingAgentSharedModelController(
	models: CodingAgentSharedModelSource,
): RuntimeSharedModelController {
	return new CodingAgentSharedModelController(models);
}
