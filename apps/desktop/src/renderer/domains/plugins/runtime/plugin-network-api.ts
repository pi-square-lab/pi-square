import type { PluginNetworkApi } from "@pi-square-lab/plugin-sdk";
import type { InstalledPlugin } from "@preload/api";
import { normalizePluginNetworkRequest } from "./plugin-network-request";
import { createPluginPermissionApi } from "./plugin-permissions";

export function createPluginNetworkApi(plugin: InstalledPlugin, capabilitySessionId: string): PluginNetworkApi {
	const permissions = createPluginPermissionApi(plugin);
	return {
		request: (request) => {
			permissions.require("network.fetch");
			return window.piSquare.plugins.networkRequest(capabilitySessionId, normalizePluginNetworkRequest(request));
		},
	};
}
