import { EventEmitter } from "node:events";
import type { PluginContext, PluginDefinition } from "@pi-square-lab/plugin-sdk";
import type { WebContents } from "electron";
import type {
	DesktopPluginsApi,
	InstalledPlugin,
	PluginAgentHookInvocationRequest,
	PluginAgentToolInvocationRequest,
	PluginContinuationInvocationRequest,
	PluginSystemPromptInvocationRequest,
} from "../../../preload/api-types/plugins.js";
import { createPluginAgentApi } from "../../../renderer/domains/plugins/runtime/plugin-agent-context.js";
import { installPluginHostBridge } from "../../../renderer/domains/plugins/runtime/plugin-host-bridge.js";
import { createPluginPermissionApi } from "../../../renderer/domains/plugins/runtime/plugin-permissions.js";
import { PLUGIN_CONTRIBUTION_CHANNELS as channels } from "../../../shared/plugin-ipc.js";
import * as catalog from "../plugin-catalog.js";
import { bindPluginContributionPage } from "../plugin-contribution-page.js";
import { PluginLifecycleService } from "../plugin-lifecycle-service.js";
import { getDesktopCodingAgentPluginRuntimeSource, refreshAgentPlugins } from "../plugin-runtime-service.js";

const contributions = catalog.pluginAgentContributionService;
const contents = Object.assign(new EventEmitter(), {
	mainFrame: {},
	isWaitingForResponse: () => false,
	isDestroyed: () => false,
	setBackgroundThrottling: () => {},
	send(channel: string, request: unknown) {
		if (!contents.emit(channel, structuredClone(request))) throw new Error("Missing renderer listener");
	},
});
const sender = () => ({
	sender: contents as unknown as WebContents,
	senderFrame: contents.mainFrame as WebContents["mainFrame"],
});
let page: ReturnType<typeof bindPluginContributionPage>;
export const renderer = {
	markLoading() {
		contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	},
	markReady() {
		contents.mainFrame = {};
		contents.emit("did-navigate");
		page.ready(sender());
	},
	nextToolResponse() {
		return new Promise<void>((resolve) => contents.once("tool-response", resolve));
	},
};
export const source = getDesktopCodingAgentPluginRuntimeSource();
const noop = () => {};
export const lifecycle = new PluginLifecycleService(
	{ clear: noop },
	{
		listPlugins: catalog.listPlugins,
		installFromArchive: catalog.installPluginFromArchive,
		installFromPath: catalog.installPluginFromPath,
		installFromUrl: async () => {
			throw new Error("Offline only");
		},
		grantPermissions: catalog.grantPluginPermissions,
		revokePermissions: catalog.revokePluginPermissions,
		grantCommands: catalog.grantPluginCommands,
		revokeCommands: catalog.revokePluginCommands,
		applySetup: catalog.applyPluginSetup,
		setEnabled: catalog.setPluginEnabled,
		reload: catalog.reloadPlugin,
		uninstall: catalog.uninstallPlugin,
		hardRevokeAgentHandlers: (...args) => contributions.hardRevokeHandlers(...args),
		refreshRuntime: () => {
			refreshAgentPlugins();
		},
		stopDevWatch: noop,
		stopSpawns: noop,
		ensureCliProviders: noop,
		stopCliProviders: noop,
		stopServices: noop,
		destroyOffscreenSessions: noop,
		recordEvent: noop,
		logInstallStarted: noop,
		logInstallFailed: noop,
	},
);

function channel<T>(name: string, kind: Parameters<typeof page.respond>[1]) {
	return {
		on(listener: (request: T) => void) {
			contents.on(name, listener);
			return () => {
				contents.off(name, listener);
			};
		},
		async respond(id: string, value: unknown) {
			page.respond(sender(), kind, id, structuredClone(value));
			if (kind === "tool") contents.emit("tool-response");
		},
	};
}

/** 使用生产页面绑定及 Renderer 回调，只替代 Electron 跨窗口传输。 */
export function connectRenderer() {
	page = bindPluginContributionPage(sender().sender);
	const tools = channel<PluginAgentToolInvocationRequest>(channels.TOOL_REQUEST, "tool");
	const hooks = channel<PluginAgentHookInvocationRequest>(channels.HOOK_REQUEST, "hook");
	const prompts = channel<PluginSystemPromptInvocationRequest>(channels.SYSTEM_PROMPT_REQUEST, "system-prompt");
	const continuations = channel<PluginContinuationInvocationRequest>(channels.CONTINUATION_REQUEST, "continuation");
	const idle = () => noop;
	let unsubscribe = () => {};
	const plugins = {
		registerAgentTool: async (id, tool) =>
			contributions.registerTool(id, { ...tool, scope_use: tool.scope_use?.slice() }),
		registerAgentHook: async (...args) => contributions.registerHook(...args),
		registerSystemPromptProvider: async (...args) => contributions.registerSystemPrompt(...args),
		unregisterAgentTool: async (...args) => contributions.unregisterTool(...args),
		unregisterAgentHook: async (...args) => contributions.unregisterHook(...args),
		unregisterSystemPromptProvider: async (...args) => contributions.unregisterSystemPrompt(...args),
		onAgentHandlerReleased(listener) {
			const tools = contributions.onAgentHandlerReleased(listener);
			const hooks = contributions.onHookHandlerReleased((item) => listener({ ...item, kind: "hook" }));
			unsubscribe = () => {
				tools();
				hooks();
			};
			return unsubscribe;
		},
		onAgentToolRequest: tools.on,
		respondAgentTool: tools.respond,
		onAgentHookRequest: hooks.on,
		respondAgentHook: hooks.respond,
		onSystemPromptRequest: prompts.on,
		respondSystemPrompt: prompts.respond,
		onAppActionRequest: idle,
		onAppActionCancel: idle,
		onContinuationRequest: continuations.on,
		respondContinuation: continuations.respond,
		onMediaProviderRequest: idle,
		onOcrProviderRequest: idle,
		onOcrProviderCancel: idle,
	} satisfies Partial<DesktopPluginsApi>;
	Object.defineProperty(window, "piSquare", { configurable: true, value: { plugins } });
	installPluginHostBridge();
	renderer.markReady();
	return () => {
		unsubscribe();
		page.dispose();
		contents.removeAllListeners();
		Reflect.deleteProperty(window, "piSquare");
	};
}

export async function activate(plugin: InstalledPlugin, definition: PluginDefinition, context: PluginContext) {
	const activationId = crypto.randomUUID();
	const pendingRuntimeRegistrations: Promise<void>[] = [];
	contributions.beginLoad(plugin.id, activationId);
	let cleanup: Awaited<ReturnType<PluginDefinition["activate"]>>;
	const release = async () => {
		contributions.clear(plugin.id, activationId);
		try {
			if (typeof cleanup === "function") await cleanup();
			else cleanup?.dispose();
		} finally {
			await definition.deactivate?.();
			refreshAgentPlugins();
		}
	};
	try {
		const { api } = createPluginAgentApi({
			plugin,
			activationId,
			pendingRuntimeRegistrations,
			toolCallSlots: [],
			fs: context.fs,
			conversation: context.conversation,
		});
		cleanup = await definition.activate({
			...context,
			plugin,
			agent: api,
			permissions: createPluginPermissionApi(plugin),
		});
		await Promise.all(pendingRuntimeRegistrations);
		contributions.commitLoad(plugin.id, activationId);
		refreshAgentPlugins();
		return release;
	} catch (error) {
		await Promise.allSettled(pendingRuntimeRegistrations);
		await release();
		throw error;
	}
}
