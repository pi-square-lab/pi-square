import type { InstalledPlugin } from "@preload/api";

export function installedPluginFixture(id: string): InstalledPlugin {
	return {
		id,
		name: id,
		version: "1.0.0",
		activeVersion: "1.0.0",
		pluginApiVersion: "^2.0.0",
		entryUrl: `pi-square-plugin://${id}/dist/mf-manifest.json?v=1.0.0&reload=first`,
		moduleFederation: { remoteName: id, expose: "./plugin" },
		styleUrls: [],
		permissions: ["workspace.read", "agent.command.run"],
		grantedPermissions: ["workspace.read", "agent.command.run"],
		declaredCommands: ["git"],
		grantedCommandNames: ["git"],
		allowedNetworkHosts: [],
		allowedBrowserHosts: [],
		defaultLocale: "en",
		locales: {},
		enabled: true,
		required: false,
		installedAt: "",
		updatedAt: "",
		source: "remote",
		trustLevel: "community",
		marketplaceOrigin: {
			kind: "github-marketplace",
			sourceId: "pi-square-official",
			marketplace: "pi-square-marketplace",
			marketplaceVersion: "1",
			repository: "https://github.com/pi-square-lab/pi-square-marketplace",
			ref: "gh-pages",
		},
		rootPath: `/plugins/${id}`,
	};
}
