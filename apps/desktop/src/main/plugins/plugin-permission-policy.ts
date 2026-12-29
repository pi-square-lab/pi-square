import type { InstalledPlugin, PluginPermission } from "../../preload/api-types/plugins.js";
import type { DesktopPluginAgentHandlerKind } from "./coding-agent-handler-registry.js";

// 目录签发的快照必须仍在当前授权代次内；市场来源字段本身不是通行证。
const catalogSnapshots = new WeakMap<InstalledPlugin, () => boolean>();

export function markCatalogPlugin(plugin: InstalledPlugin, isCurrent: () => boolean) {
	catalogSnapshots.set(plugin, isCurrent);
}

export function isRuntimePlugin(plugin: InstalledPlugin) {
	if (plugin.devWatch) return false;
	const isCurrent = catalogSnapshots.get(plugin);
	return isCurrent ? isCurrent() : plugin.source === "system" && plugin.trustLevel === "official";
}

// 即使旧授权快照仍留在调用方，也不能仅凭同名命令运行本地或远端程序。
export function requireBundledCommand(
	plugin: InstalledPlugin,
	file: string,
	permission: "agent.command.run" | "agent.command.spawn",
): void {
	if (!isRuntimePlugin(plugin)) throw new Error("Only bundled or managed pi-square plugins can run commands");
	if (!plugin.enabled) throw new Error(`Plugin disabled: ${plugin.id}`);
	if (!plugin.permissions.includes(permission) || !plugin.grantedPermissions.includes(permission))
		throw new Error(`Plugin permission denied: ${permission}`);
	if (!plugin.declaredCommands.includes(file)) throw new Error(`Command not declared: ${file}`);
	if (!plugin.grantedCommandNames.includes(file)) throw new Error(`Command disabled by user: ${file}`);
}

export function unauthorizedAgentHandlers(permissions: readonly PluginPermission[]) {
	const kinds: (DesktopPluginAgentHandlerKind | "hook")[] = [];
	if (!permissions.includes("agent.tools.register") || !permissions.includes("agent.toolHandler.execute"))
		kinds.push("tool");
	if (!permissions.includes("agent.hooks.register") || !permissions.includes("agent.hookHandler.execute"))
		kinds.push("hook");
	if (!permissions.includes("agent.continuation.register")) kinds.push("continuation");
	if (!permissions.includes("agent.systemPrompt.write") && !permissions.includes("agent.systemPrompt.fullControl"))
		kinds.push("system-prompt");
	return kinds;
}

export function effectivePluginPermissions(permissions: readonly PluginPermission[]): PluginPermission[] {
	return [...new Set(permissions)];
}

export function effectivePluginCommands(commands: readonly string[]): string[] {
	return [...new Set(commands)];
}

export function grantDeclaredPluginCommands(
	current: readonly string[],
	requested: readonly string[],
	declared: readonly string[],
): string[] {
	const allowed = new Set(declared);
	return [...new Set([...current, ...requested.filter((name) => allowed.has(name))])];
}
