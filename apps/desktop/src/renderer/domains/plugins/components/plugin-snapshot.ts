import type { InstalledPlugin } from "@preload/api";
import { type LoadedPlugin, pluginActivationKey } from "../runtime/plugin-local-contributions";

export async function loadPluginSnapshot(
	installedPlugins: readonly InstalledPlugin[],
	previousPlugins: readonly LoadedPlugin[],
	targetPluginIds: ReadonlySet<string> | undefined,
	loadPlugin: (plugin: InstalledPlugin) => Promise<LoadedPlugin>,
	onLoadError: (plugin: InstalledPlugin, error: unknown) => void,
): Promise<LoadedPlugin[]> {
	const previousById = new Map(previousPlugins.map((plugin) => [plugin.id, plugin]));
	const loadResults = await Promise.all(
		installedPlugins
			.filter((plugin) => plugin.enabled)
			.map(async (plugin) => {
				const previous = previousById.get(plugin.id);
				// 定向刷新也可能同时观察到其他插件撤权。排除失效实例，宿主发布后统一释放。
				const reusable = previous?.activationKey === pluginActivationKey(plugin) ? previous : undefined;
				if (targetPluginIds && !targetPluginIds.has(plugin.id) && reusable) return reusable;
				try {
					return await loadPlugin(plugin);
				} catch (error) {
					onLoadError(plugin, error);
					return reusable;
				}
			}),
	);
	return loadResults.filter((plugin) => plugin !== undefined);
}
