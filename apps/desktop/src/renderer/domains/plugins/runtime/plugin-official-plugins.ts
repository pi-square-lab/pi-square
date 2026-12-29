import type { PluginOfficialApi, PluginOfficialPluginSummary } from "@pi-square-lab/plugin-sdk";
import type { InstalledPlugin } from "@preload/api";

function summarizePlugin(plugin: InstalledPlugin): PluginOfficialPluginSummary {
	return {
		id: plugin.id,
		name: plugin.name,
		version: plugin.version,
		activeVersion: plugin.activeVersion,
		pendingVersion: plugin.pendingVersion,
		enabled: plugin.enabled,
		required: plugin.required,
		source: plugin.source,
		permissions: plugin.grantedPermissions,
		description: plugin.description,
		rootPath: plugin.rootPath,
		devWatch: plugin.devWatch,
	};
}

export function createOfficialPluginsApi(
	assertOfficial: () => void,
	capabilitySessionId: string,
): PluginOfficialApi["plugins"] {
	const pluginSystem = window.piSquare.plugins.internalCapabilities.pluginSystem;
	return {
		hostApiVersion: async () => {
			assertOfficial();
			return pluginSystem.hostApiVersion(capabilitySessionId);
		},
		list: async () => {
			assertOfficial();
			return (await pluginSystem.list(capabilitySessionId)).map(summarizePlugin);
		},
		get: async (id) => {
			assertOfficial();
			const plugin = (await pluginSystem.list(capabilitySessionId)).find((item) => item.id === id);
			if (!plugin) throw new Error(`Plugin not found: ${id}`);
			return summarizePlugin(plugin);
		},
		setEnabled: async (id, enabled) => {
			assertOfficial();
			return summarizePlugin(await pluginSystem.setEnabled(capabilitySessionId, id, enabled));
		},
		installFromUrl: async (url, options) => {
			assertOfficial();
			return summarizePlugin(await pluginSystem.installFromUrl(capabilitySessionId, url, options));
		},
		installFromPath: async (path, options) => {
			assertOfficial();
			return summarizePlugin(await pluginSystem.installFromPath(capabilitySessionId, path, options));
		},
		uninstall: async (id) => {
			assertOfficial();
			await pluginSystem.uninstall(capabilitySessionId, id);
		},
		reload: async (id) => {
			assertOfficial();
			return summarizePlugin(await pluginSystem.reload(capabilitySessionId, id));
		},
		grantPermissions: async (id, permissions) => {
			assertOfficial();
			const plugin = (await pluginSystem.list(capabilitySessionId)).find((item) => item.id === id);
			if (!plugin) throw new Error(`Plugin not found: ${id}`);
			assertOfficial();
			return summarizePlugin(await window.piSquare.plugins.grantPermissions(id, permissions, plugin.entryUrl));
		},
		startDevWatch: async (id, projectDir) => {
			assertOfficial();
			return summarizePlugin(await window.piSquare.plugins.startDevWatch(capabilitySessionId, id, projectDir));
		},
		stopDevWatch: async (id) => {
			assertOfficial();
			await window.piSquare.plugins.stopDevWatch(capabilitySessionId, id);
		},
		onChanged: (handler) => {
			assertOfficial();
			return window.piSquare.plugins.onPluginsChanged(handler);
		},
	};
}
