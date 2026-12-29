import { basename, dirname, join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { validatePluginId } from "@pi-square-lab/plugin-sdk/manifest";
import { app, webContents } from "electron";
import type {
	InstalledPlugin,
	PluginInstallOptions,
	PluginPermission,
	PluginSetupInput,
	PluginsChangedEvent,
} from "../../preload/api-types/plugins.js";
import { PLUGIN_CONTRIBUTION_CHANNELS } from "../../shared/plugin-ipc.js";
import { removeAbilityLedgerEntry } from "../abilities/ability-ledger.js";
import { logAbilityRuntimeLoaded } from "../abilities/ability-lifecycle-log.js";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { getAppLogger } from "../logger.js";
import { BUNDLED_PLUGIN_INDEX } from "./bundled-plugin-index.js";
import { DesktopPluginAgentHandlerRegistry } from "./coding-agent-handler-registry.js";
import { desktopPluginHookRegistry } from "./coding-agent-hook-registry.js";
import { rejectExternalPlugin } from "./external-plugin-policy.js";
import { type MarketplacePluginExpectation, MarketplacePluginStore } from "./marketplace-plugin-store.js";
import { PluginAgentContributionService } from "./plugin-agent-contribution-service.js";
import { PLUGIN_API_VERSION } from "./plugin-api-version.js";
import { unauthorizedAgentHandlers } from "./plugin-permission-policy.js";
import { SystemPluginPreferenceStore } from "./plugin-registry-store.js";
import { PluginSecretsStore } from "./plugin-secrets-store.js";
import { SystemPluginCatalog } from "./plugin-system-catalog.js";

export { PLUGIN_API_VERSION } from "./plugin-api-version.js";
export const CORE_ACTION_PLUGIN_ID = "pi-square-actions";

const REQUIRED_SYSTEM_PLUGIN_IDS = new Set<string>([CORE_ACTION_PLUGIN_ID]);
const systemPrefsPath = join(getPiSquareHomePath(), "system-plugin-prefs.json");
const pluginLog = getAppLogger("plugin");
const systemPluginPreferences = new SystemPluginPreferenceStore(systemPrefsPath);
const marketplace = new MarketplacePluginStore(
	join(getPiSquareHomePath(), "marketplace-plugins"),
	getDesktopCredentialVault(),
	pluginLog,
);
const retiredListeners = new Set<(id: string) => void>();

export function onPluginRetired(listener: (id: string) => void): () => void {
	retiredListeners.add(listener);
	return () => retiredListeners.delete(listener);
}

export const pluginAgentContributionService: PluginAgentContributionService = new PluginAgentContributionService({
	listPlugins,
	verifyActivation(id) {
		pluginSystemCatalog.rootPath(id);
	},
	resolveFilePath: resolvePluginFilePath,
	logger: pluginLog,
	hooks: desktopPluginHookRegistry,
	handlers: new DesktopPluginAgentHandlerRegistry(),
	onRuntimeLoaded: (plugin, activationId) =>
		logAbilityRuntimeLoaded({
			abilityType: "plugin",
			abilityId: plugin.id,
			version: plugin.activeVersion,
			source: plugin.source,
			activationId,
		}),
});
export const pluginSystemCatalog: SystemPluginCatalog = new SystemPluginCatalog({
	baseDir: systemPluginsBaseDir,
	indexPath: () => join(app.isPackaged ? app.getAppPath() : devStagingRoot(), BUNDLED_PLUGIN_INDEX),
	preferences: systemPluginPreferences,
	marketplace,
	requiredPluginIds: REQUIRED_SYSTEM_PLUGIN_IDS,
	hostApiVersion: PLUGIN_API_VERSION,
	isPackaged: app.isPackaged,
	registerModeGate: (id) => pluginAgentContributionService.registerModeGate(id),
	onRetire(id) {
		for (const captured of inFlightEffects) if (captured.id === id) captured.grantedPermissions = [];
		pluginAgentContributionService.hardRevokeHandlers(id, "Bundled plugin revoked: disabled or replaced");
		for (const listener of retiredListeners) {
			try {
				listener(id);
			} catch (error) {
				pluginLog.warn(`Plugin retirement failed: ${id}`, error);
			}
		}
	},
	logger: pluginLog,
});
/**
 * 主进程内部的插件变更订阅。
 *
 * broadcastPluginsChanged 原本只往渲染进程发 IPC，但主进程自己也有需要跟着重算的东西
 * （如插件贡献的 Agent blueprint）。让它们订阅而不是在这里反向 import，插件目录才不会
 * 被拽着依赖上层业务。
 */
const pluginsChangedListeners = new Set<() => void>();

export function onPluginsChanged(listener: () => void): () => void {
	pluginsChangedListeners.add(listener);
	return () => pluginsChangedListeners.delete(listener);
}

// 仅限在途调用。先收窄再广播，避免订阅者同步重新授权时跳过中间的撤权。
const inFlightEffects = new Set<Pick<InstalledPlugin, "id" | "permissions" | "grantedPermissions">>();

export function capturePluginEffectPermissions(pluginId: string) {
	const plugin = listPlugins().find((candidate) => candidate.id === pluginId);
	if (!plugin?.enabled) throw new Error(`Plugin not found: ${pluginId}`);
	const captured = {
		id: pluginId,
		permissions: [...plugin.permissions],
		grantedPermissions: plugin.grantedPermissions.filter((p) => plugin.permissions.includes(p)),
	};
	inFlightEffects.add(captured);
	return { plugin: captured, release: () => inFlightEffects.delete(captured) };
}

export function broadcastPluginsChanged(event?: PluginsChangedEvent): void {
	if (inFlightEffects.size) {
		const current = new Map(listPlugins().map((plugin) => [plugin.id, plugin]));
		for (const captured of inFlightEffects) {
			const plugin = current.get(captured.id);
			captured.grantedPermissions = captured.grantedPermissions.filter(
				(p) => plugin?.enabled && plugin.permissions.includes(p) && plugin.grantedPermissions.includes(p),
			);
		}
	}
	for (const listener of pluginsChangedListeners) {
		try {
			listener();
		} catch {
			// 一个订阅者出错不该拦住其余订阅者和渲染进程的广播。
		}
	}
	for (const contents of webContents.getAllWebContents()) {
		if (contents.isDestroyed()) continue;
		try {
			contents.send(PLUGIN_CONTRIBUTION_CHANNELS.PLUGINS_CHANGED, event);
		} catch {
			// ignore gone frames
		}
	}
}

function broadcastPluginChanged(pluginId: string): void {
	broadcastPluginsChanged({ pluginIds: [pluginId] });
}

// =============================================================================
// 系统插件（ADR-0024）—— 随 App 发布、用户不可删改，源在 packages/plugins/presets
// =============================================================================

// 开发入口直接传入 dist/main/index.js，Electron 可能返回 dist/main 而非应用包根。
// 不用 cwd、环境变量或向上搜索目录来选择信任根。
function devStagingRoot(): string {
	const base = app.getAppPath();
	const root = basename(base) === "main" && basename(dirname(base)) === "dist" ? dirname(dirname(base)) : base;
	return join(root, ".artifacts");
}
function systemPluginsBaseDir(): string {
	return join(app.isPackaged ? process.resourcesPath : devStagingRoot(), "system-plugins");
}

/** 只按当前宿主签发的索引确认插件目录。 */
export function discoverSystemPlugins(force = false): InstalledPlugin[] {
	return pluginSystemCatalog.list(force);
}

export function isSystemPluginId(id: string): boolean {
	return pluginSystemCatalog.has(id);
}

export function getPluginsBaseDir(): string {
	return systemPluginsBaseDir();
}

// =============================================================================
// 插件密钥 —— 只走凭据库，普通配置由插件自己用 ctx.storage 持久化（ADR-0105）。
// =============================================================================

const pluginSecretsStore = new PluginSecretsStore(getDesktopCredentialVault());

function secretOwner(pluginId: string) {
	validatePluginId(pluginId);
	const plugin = listPlugins().find((item) => item.id === pluginId);
	if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);
	return plugin.source === "remote" ? `marketplace:${pluginId}:${basename(plugin.rootPath)}` : pluginId;
}

export function getPluginSecret(pluginId: string, key: string): string | undefined {
	return pluginSecretsStore.get(secretOwner(pluginId), key);
}

export function hasPluginSecret(pluginId: string, key: string): boolean {
	return pluginSecretsStore.has(secretOwner(pluginId), key);
}

export function listPluginSecretKeys(pluginId: string): string[] {
	return pluginSecretsStore.keys(secretOwner(pluginId));
}

export function setPluginSecret(pluginId: string, key: string, value: string): void {
	pluginSecretsStore.set(secretOwner(pluginId), key, value);
}

export function deletePluginSecret(pluginId: string, key: string): void {
	pluginSecretsStore.delete(secretOwner(pluginId), key);
}

export function clearPluginSecrets(pluginId: string): void {
	pluginSecretsStore.clear(secretOwner(pluginId));
}

export function listPlugins(): InstalledPlugin[] {
	return discoverSystemPlugins().sort((a, b) => a.name.localeCompare(b.name));
}

export { rejectExternalPlugin };
export async function installPluginFromArchive(
	_buffer: ArrayBuffer | Buffer,
	_options?: PluginInstallOptions,
): Promise<InstalledPlugin> {
	return rejectExternalPlugin();
}
export async function installPluginFromUrl(_url: string, _options?: PluginInstallOptions): Promise<InstalledPlugin> {
	return rejectExternalPlugin();
}
export async function installPluginFromPath(_path: string, _options?: PluginInstallOptions): Promise<InstalledPlugin> {
	return rejectExternalPlugin();
}

function managedPlugin(id: string): InstalledPlugin {
	validatePluginId(id);
	const plugin = listPlugins().find((candidate) => candidate.id === id);
	if (plugin?.source !== "remote") return rejectExternalPlugin();
	return plugin;
}

export async function installMarketplacePlugin(
	buffer: Buffer,
	expected: MarketplacePluginExpectation,
): Promise<InstalledPlugin> {
	const { id } = expected;
	validatePluginId(id);
	const requireBase = () => {
		const current = discoverSystemPlugins(true).find((plugin) => plugin.id === id);
		if (!current || current.required) throw new Error(`No replaceable bundled plugin: ${id}`);
		return current;
	};
	const previous = requireBase();
	await marketplace.install(buffer, expected, () => {
		const current = requireBase();
		if (current.rootPath !== previous.rootPath) throw new Error("Concurrent marketplace plugin change");
		return current;
	});
	const plugin = reloadPlugin(id);
	if (plugin.source !== "remote" || plugin.version !== expected.version)
		throw new Error("Marketplace install did not activate");
	return plugin;
}

export function uninstallPlugin(id: string): void {
	managedPlugin(id);
	marketplace.uninstall(id);
	discoverSystemPlugins(true);
	try {
		removeAbilityLedgerEntry("plugin", id);
	} finally {
		broadcastPluginChanged(id);
	}
}

function editSetup(id: string, change: (input: PluginSetupInput) => void) {
	const plugin = managedPlugin(id);
	const setup = {
		enabled: plugin.enabled,
		grantedPermissions: plugin.grantedPermissions,
		grantedCommands: plugin.grantedCommandNames,
	};
	change(setup);
	return applyPluginSetup(id, setup);
}

export function grantPluginPermissions(id: string, permissions: PluginPermission[]): InstalledPlugin {
	return editSetup(id, (setup) => setup.grantedPermissions.push(...permissions));
}
export function revokePluginPermissions(id: string, permissions: PluginPermission[]): InstalledPlugin {
	return editSetup(id, (setup) => {
		setup.grantedPermissions = setup.grantedPermissions.filter((permission) => !permissions.includes(permission));
	});
}
export function applyPluginSetup(id: string, input: PluginSetupInput): InstalledPlugin {
	const current = managedPlugin(id);
	marketplace.setup(current, input);
	const revoked = unauthorizedAgentHandlers(input.grantedPermissions);
	if (
		revoked.length &&
		current.grantedPermissions.some((permission) => !input.grantedPermissions.includes(permission))
	)
		pluginAgentContributionService.hardRevokeHandlers(id, "Plugin Agent permission was revoked", revoked);
	return reloadPlugin(id);
}

export function setPluginEnabled(id: string, enabled: boolean): InstalledPlugin {
	validatePluginId(id);
	if (!isSystemPluginId(id))
		return editSetup(id, (setup) => {
			setup.enabled = enabled;
		});
	const plugin = pluginSystemCatalog.setEnabled(id, enabled);
	broadcastPluginChanged(id);
	return plugin;
}
export function grantPluginCommands(id: string, names: string[]): InstalledPlugin {
	validatePluginId(id);
	if (!isSystemPluginId(id)) return editSetup(id, (setup) => setup.grantedCommands.push(...names));
	const plugin = pluginSystemCatalog.grantCommands(id, names);
	broadcastPluginChanged(id);
	return plugin;
}
export function revokePluginCommands(id: string, names: string[]): InstalledPlugin {
	validatePluginId(id);
	if (!isSystemPluginId(id))
		return editSetup(id, (setup) => {
			setup.grantedCommands = setup.grantedCommands.filter((name) => !names.includes(name));
		});
	const plugin = pluginSystemCatalog.revokeCommands(id, names);
	broadcastPluginChanged(id);
	return plugin;
}
export function reloadPlugin(id: string): InstalledPlugin {
	validatePluginId(id);
	if (!listPlugins().some((plugin) => plugin.id === id)) return rejectExternalPlugin();
	const plugin = discoverSystemPlugins(true).find((p) => p.id === id);
	if (!plugin) {
		broadcastPluginChanged(id);
		throw new Error("Unverified bundled plugin");
	}
	broadcastPluginChanged(id);
	return plugin;
}

export function resolvePluginFilePath(pluginId: string, relativePath: string): string {
	validatePluginId(pluginId);
	return pluginSystemCatalog.resolveResource(pluginId, relativePath);
}
