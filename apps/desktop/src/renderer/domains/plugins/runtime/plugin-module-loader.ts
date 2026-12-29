import {
	createInstance,
	type ModuleFederation,
	type ModuleFederationRuntimePlugin,
} from "@module-federation/enhanced/runtime";
import type { PluginDefinition } from "@pi-square-lab/plugin-sdk";
import type { InstalledPlugin } from "@preload/api";
import { isManagedMarketplacePlugin } from "@shared/lib/marketplace-plugin";
import { extractPluginReloadToken, normalizePluginModule } from "./plugin-module-contract";
import { createPluginRuntimeShared } from "./plugin-shared-modules";

let moduleFederationHost: ModuleFederation | undefined;
const registeredRemotes = new Map<string, { entry: string }>();
const remoteReloadTokens = new Map<string, string>();

/** Propagates the manifest reload token to the federation remote entry URL. */
function createReloadBustPlugin(): ModuleFederationRuntimePlugin {
	return {
		name: "pi-square-reload-bust",
		afterResolve(args) {
			const token = remoteReloadTokens.get(args.remoteInfo.name);
			if (token && args.remoteInfo.entry && !args.remoteInfo.entry.includes("reloadBust=")) {
				const separator = args.remoteInfo.entry.includes("?") ? "&" : "?";
				args.remoteInfo.entry = `${args.remoteInfo.entry}${separator}reloadBust=${encodeURIComponent(token)}`;
			}
			return args;
		},
	};
}

function getModuleFederationHost(): ModuleFederation {
	moduleFederationHost ??= createInstance({
		name: "pi_square_plugin_host",
		remotes: [],
		shared: createPluginRuntimeShared(),
		shareStrategy: "loaded-first",
		plugins: [createReloadBustPlugin()],
	});
	return moduleFederationHost;
}

async function assertPluginEntryFetchable(plugin: InstalledPlugin): Promise<void> {
	try {
		const response = await fetch(plugin.entryUrl, { cache: "no-store" });
		if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
		const contentType = response.headers.get("content-type") ?? "";
		if (!contentType.includes("json")) {
			throw new Error(`Unexpected content type: ${contentType || "unknown"}`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Plugin entry is not fetchable: ${plugin.entryUrl}; ${message}`);
	}
}

/**
 * Describes the Module Federation remote of an installed plugin.
 *
 * The plugin id must never become the remote alias: federation rejects a remote
 * whose alias is the prefix of another remote's name or alias at registration
 * time, so `alias: plugin.id` let a plugin such as `github-workbench` disable the
 * system `git` plugin. The alias is not needed for lookup either, since modules
 * are requested as `remoteName/expose`.
 */
export function createPluginFederationRemote(plugin: InstalledPlugin): { name: string; entry: string } {
	return { name: plugin.moduleFederation.remoteName, entry: plugin.entryUrl };
}

async function loadPluginModule(plugin: InstalledPlugin): Promise<unknown> {
	const moduleFederation = plugin.moduleFederation;
	const host = getModuleFederationHost();
	const remote = createPluginFederationRemote(plugin);
	const reloadToken = extractPluginReloadToken(plugin.entryUrl);
	if (reloadToken) remoteReloadTokens.set(remote.name, reloadToken);
	else remoteReloadTokens.delete(remote.name);
	const registeredRemote = registeredRemotes.get(remote.name);
	if (!registeredRemote || registeredRemote.entry !== remote.entry) {
		host.registerRemotes([remote], registeredRemote ? { force: true } : undefined);
		registeredRemotes.set(remote.name, { entry: remote.entry });
	}
	const expose = moduleFederation.expose.replace(/^\.\//, "");
	const loaded = await host.loadRemote<unknown>(`${moduleFederation.remoteName}/${expose}`, { from: "runtime" });
	if (loaded == null) {
		throw new Error(`Module Federation remote returned null: ${moduleFederation.remoteName}/${expose}`);
	}
	return loaded;
}

export async function loadPluginDefinition(plugin: InstalledPlugin): Promise<PluginDefinition> {
	const entry = URL.parse(plugin.entryUrl);
	if (
		!((plugin.source === "system" && plugin.trustLevel === "official") || isManagedMarketplacePlugin(plugin)) ||
		!plugin.enabled ||
		plugin.devWatch ||
		entry?.protocol !== "pi-square-plugin:" ||
		entry.host !== plugin.id ||
		entry.username ||
		entry.password ||
		entry.port ||
		entry.hash
	)
		throw new Error("Untrusted plugin entry");
	await assertPluginEntryFetchable(plugin);
	return normalizePluginModule(await loadPluginModule(plugin));
}
