/**
 * 能力操作层：三条安装轨道（skills 目录 / plugins 目录 / mcp.json）的差异只在这里展开。
 * 每个操作统一登记 busy id、刷新数据源，并保留错误反馈。
 */
import type { McpServerConfigData, OpenMarketplaceMcpRuntimeProgress, PluginPermission } from "@preload/api";
import { i18n } from "@shared/i18n";
import type { MarketAbility } from "@shared/lib/api";
import { isManagedMarketplacePlugin, isOfficialPluginOrigin } from "@shared/lib/marketplace-plugin";
import { showToast } from "@shared/store/toast-atoms";
import { useCallback, useMemo, useState } from "react";
import type { McpSettingsModel } from "../../settings/components/useMcpSettingsModel";
import { type InstallOutcome, installSelectedBundleMembers } from "../lib/install-bundle-members";
import type {
	AbilityItem,
	AbilityOperation,
	AbilityOperationProgress,
	BundleAbility,
	McpAbility,
	PluginAbility,
	PluginChangeSet,
} from "../types";

function errorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.endsWith("Plugin installation changed") ? i18n.t("abilities:error.installationChanged") : message;
}

/**
 * Reloading a plugin can tear down the renderer-side bridge while the IPC
 * response is still in flight.  In that narrow lifecycle window Electron
 * reports AbortError even though the main process has already applied the
 * new plugin version.  Callers must verify the installed record before
 * deciding whether this is a real failure.
 */
export function isPluginLifecycleAbortError(error: unknown): boolean {
	if (typeof error === "object" && error !== null && "name" in error) {
		if ((error as { name?: unknown }).name === "AbortError") return true;
	}
	return errorMessage(error).toLowerCase().includes("operation was aborted");
}

function pluginEntry(item: PluginAbility): string {
	if (!item.plugin?.entryUrl || item.plugin.id !== item.slug) throw new Error(i18n.t("abilities:error.loadFailed"));
	return item.plugin.entryUrl;
}

function changeSet<T extends string>(previous: readonly T[], next: readonly T[]): PluginChangeSet<T> {
	const before = new Set(previous);
	const after = new Set(next);
	return {
		added: next.filter((value) => !before.has(value)),
		removed: previous.filter((value) => !after.has(value)),
		retained: next.filter((value) => before.has(value)),
	};
}

export interface AbilityActions {
	busyIds: ReadonlySet<string>;
	operationById: ReadonlyMap<string, AbilityOperation>;
	operationProgressById: ReadonlyMap<string, AbilityOperationProgress>;
	error: string | null;
	install: (item: AbilityItem) => void;
	installBundleMembers: (bundle: BundleAbility, members: AbilityItem[]) => void;
	uninstall: (item: AbilityItem) => void;
	toggle: (item: AbilityItem) => void;
	setPluginPermission: (item: PluginAbility, permission: PluginPermission, granted: boolean) => void;
	/** 装完那次的启用、权限与命令授权一起落盘：草稿在弹窗里攒着，点确认才走到这里。 */
	applyPluginSetup: (
		item: PluginAbility,
		next: { enabled: boolean; grantedPermissions: PluginPermission[]; grantedCommands: string[] },
	) => Promise<void>;
	setPluginCommand: (item: PluginAbility, command: string, granted: boolean) => void;
	reloadPlugin: (item: PluginAbility) => void;
	uninstallMembers: (members: AbilityItem[]) => void;
	importSkillArchive: (file: File) => void;
	importing: boolean;
	pendingPluginSetup: PluginAbility | null;
	dismissPermissionPrompt: () => void;
	/** 待提示「安装后还要在对话里完成一步」的 MCP 能力 id。 */
	setupPromptId: string | null;
	promptMcpSetup: (item: McpAbility) => void;
	dismissSetupPrompt: () => void;
}

export function useAbilityActions({
	mcp,
	refresh,
	refreshLocalInstallState,
}: {
	mcp: McpSettingsModel;
	refresh: () => void;
	refreshLocalInstallState?: () => Promise<void>;
}): AbilityActions {
	const refreshLocal = refreshLocalInstallState ?? (async () => refresh());
	const [operationById, setOperationById] = useState<ReadonlyMap<string, AbilityOperation>>(
		() => new Map<string, AbilityOperation>(),
	);
	const [operationProgressById, setOperationProgressById] = useState<ReadonlyMap<string, AbilityOperationProgress>>(
		() => new Map<string, AbilityOperationProgress>(),
	);
	const busyIds = useMemo<ReadonlySet<string>>(() => new Set(operationById.keys()), [operationById]);
	const [error, setError] = useState<string | null>(null);
	const [importing, setImporting] = useState(false);
	const [pendingPluginSetup, setPendingPluginSetup] = useState<PluginAbility | null>(null);
	const [setupPromptId, setSetupPromptId] = useState<string | null>(null);

	const reloadPluginAndConfirm = useCallback(async (item: PluginAbility): Promise<void> => {
		try {
			await window.piSquare.plugins.reload(item.slug, pluginEntry(item));
			return;
		} catch (error: unknown) {
			if (!isPluginLifecycleAbortError(error)) throw error;
			const installed = await window.piSquare.plugins.listAll?.();
			const current = installed?.find((plugin) => plugin.id === item.slug);
			const expectedVersion = item.pendingVersion ?? item.localVersion ?? item.version;
			if (current?.entryUrl !== pluginEntry(item)) throw new Error(i18n.t("abilities:error.installationChanged"));
			if (current.pendingVersion && current.pendingVersion !== expectedVersion) throw error;
			// `version` is the downloaded manifest version and may be newer while
			// still pending.  Only an activeVersion match proves reload completed.
			if (expectedVersion && (current.activeVersion !== expectedVersion || current.pendingVersion)) throw error;
		}
	}, []);

	const run = useCallback(
		(
			id: string,
			initialOperation: AbilityOperation,
			operation: (
				setOperation: (next: AbilityOperation, progress?: AbilityOperationProgress) => void,
			) => Promise<void>,
		): Promise<void> => {
			setOperationById((prev) => new Map(prev).set(id, initialOperation));
			setOperationProgressById((prev) => {
				const next = new Map(prev);
				next.delete(id);
				return next;
			});
			setError(null);
			const setOperation = (nextOperation: AbilityOperation, progress?: AbilityOperationProgress): void => {
				setOperationById((prev) => new Map(prev).set(id, nextOperation));
				setOperationProgressById((prev) => {
					const next = new Map(prev);
					if (progress) next.set(id, progress);
					else next.delete(id);
					return next;
				});
			};
			const task = operation(setOperation)
				.catch((err: unknown) => {
					setError(errorMessage(err));
					throw err;
				})
				.finally(async () => {
					setOperation("refreshing");
					try {
						await refreshLocal();
					} catch (err: unknown) {
						setError(errorMessage(err));
					}
					setOperationById((prev) => {
						const next = new Map(prev);
						next.delete(id);
						return next;
					});
					setOperationProgressById((prev) => {
						const next = new Map(prev);
						next.delete(id);
						return next;
					});
				});
			void task.catch(() => undefined);
			return task;
		},
		[refreshLocal],
	);

	const installSkill = useCallback(
		async (item: AbilityItem, setOperation?: (next: AbilityOperation) => void): Promise<InstallOutcome> => {
			if (item.type !== "skill") return "skipped";
			if (item.origin?.kind === "github-marketplace") {
				if (!item.installed) setOperation?.("checkingSource");
				await window.piSquare.abilities.installOpenAbility(item.type, item.slug, item.origin.sourceId);
				setOperation?.("installing");
				return "installed";
			}
			// 能力只能来自 GitHub 开放市场或本地目录；其它来源没有可安装的产物。
			return "skipped";
		},
		[],
	);

	const installPlugin = useCallback(
		async (item: PluginAbility, setOperation?: (next: AbilityOperation) => void): Promise<InstallOutcome> => {
			if (item.readonly || !isOfficialPluginOrigin(item.origin) || (item.installed && !item.needsUpdate)) {
				return "skipped";
			}
			if (!item.installed) setOperation?.("checkingSource");
			await window.piSquare.abilities.installOpenAbility("plugin", item.slug, item.origin.sourceId);
			setOperation?.("installing");
			const plugin = (await window.piSquare.plugins.listAll()).find((candidate) => candidate.id === item.slug);
			if (!plugin || !isManagedMarketplacePlugin(plugin)) {
				throw new Error(i18n.t("abilities:error.loadFailed"));
			}
			// 在线安装可能选中比当前卡片更新的版本；必须对宿主实际安装的制品重新授权。
			setPendingPluginSetup({
				...item,
				version: plugin.activeVersion,
				localVersion: plugin.activeVersion,
				origin: plugin.marketplaceOrigin,
				needsUpdate: false,
				installed: true,
				enabled: plugin.enabled,
				busy: false,
				plugin,
				permissions: plugin.permissions,
				grantedPermissions: plugin.grantedPermissions,
				commands: plugin.declaredCommands,
				grantedCommands: plugin.grantedCommandNames,
				permissionChanges: item.installed ? changeSet(item.permissions, plugin.permissions) : undefined,
				commandChanges: item.installed ? changeSet(item.commands, plugin.declaredCommands) : undefined,
				setupMode: item.installed ? "update" : "install",
			});
			return "installed";
		},
		[],
	);

	const installMcp = useCallback(
		async (
			item: McpAbility,
			setOperation?: (next: AbilityOperation, progress?: AbilityOperationProgress) => void,
		): Promise<InstallOutcome> => {
			// bundle 的私有内联成员：没有市场行，配置直接来自 bundle 声明
			if (item.inlineConfig) {
				await mcp.onAddRemoteServer({
					id: item.slug,
					name: item.serverName,
					display_name: item.title,
					description: item.description,
					icon: item.icon,
					config: item.inlineConfig as unknown as McpServerConfigData,
				});
				return "installed";
			}
			const market = item.market as (MarketAbility & { configVersion?: number }) | undefined;
			const installOptions = {
				abilityVersion: market?.version,
				...(item.origin ? { origin: item.origin } : {}),
				...(market?.configVersion ? { configVersion: market.configVersion } : {}),
				catalogId: item.id,
				slug: item.slug,
				runtimeName: item.serverName,
			};
			let preparedServer: McpServerConfigData | undefined;
			if (item.origin?.kind === "github-marketplace") {
				const unsubscribe =
					window.piSquare.abilities.onMcpRuntimeProgress?.((progress: OpenMarketplaceMcpRuntimeProgress) => {
						if (progress.sourceId !== item.origin?.sourceId || progress.slug !== item.slug) return;
						setOperation?.("installing", progress);
					}) ?? (() => undefined);
				try {
					preparedServer = await window.piSquare.abilities.prepareOpenMcpAbility(item.slug, item.origin.sourceId);
				} finally {
					unsubscribe();
				}
			}
			if (item.preset) {
				const result = await mcp.onAddBuiltinServer(
					preparedServer ? { ...item.preset, config: preparedServer } : item.preset,
					installOptions,
				);
				// 装完就把「还要在对话里扫码/登录一次」摆到用户面前，否则只剩一个待配置角标。
				if (result === "installed" && item.preset.postInstallSetup) setSetupPromptId(item.id);
				return result;
			}
			if (market) {
				await mcp.onAddRemoteServer(
					{
						id: item.slug,
						name: item.serverName,
						display_name: item.title,
						description: item.description,
						icon: item.icon || undefined,
						config: (preparedServer ??
							(market.config.mcp as unknown as McpServerConfigData)) as McpServerConfigData,
					},
					installOptions,
				);
				return "installed";
			}
			return "skipped";
		},
		[mcp],
	);

	const installOne = useCallback(
		async (
			item: AbilityItem,
			setOperation?: (next: AbilityOperation, progress?: AbilityOperationProgress) => void,
		): Promise<InstallOutcome> => {
			if (item.installConflictIds?.length) {
				throw new Error(i18n.t("abilities:error.installSourceConflict"));
			}
			if (item.type === "plugin") return installPlugin(item, setOperation);
			if (item.type === "mcp") return installMcp(item, setOperation);
			if (item.type === "bundle") return "skipped";
			return installSkill(item, setOperation);
		},
		[installMcp, installPlugin, installSkill],
	);

	const uninstallOne = useCallback(
		async (item: AbilityItem): Promise<void> => {
			if (item.type === "plugin") {
				await window.piSquare.plugins.uninstall(item.slug, pluginEntry(item));
			} else if (item.type === "mcp") {
				await mcp.onDeleteServer(item.serverName);
				if (item.origin?.kind === "github-marketplace") {
					await window.piSquare.abilities.removeOpenMcpRuntime(item.slug, item.origin.sourceId);
				}
			} else if (item.type === "skill") {
				await window.piSquare.skills.uninstall(item.slug, item.type);
			} else {
				return;
			}
		},
		[mcp],
	);

	const installBundleMembers = useCallback(
		(bundle: BundleAbility, members: AbilityItem[]) => {
			if (members.length === 0) return;
			run(
				bundle.id,
				members.some((member) => member.installed) ? "updating" : "installing",
				async (setOperation) => {
					await installSelectedBundleMembers(members, (member) => installOne(member, setOperation));
				},
			);
		},
		[installOne, run],
	);

	const install = useCallback(
		(item: AbilityItem) => {
			if (item.readonly) return;
			if (item.type === "bundle") return;
			if (item.installConflictIds?.length) {
				setError(i18n.t("abilities:error.installSourceConflict"));
				return;
			}
			const initialOperation = item.installed ? "updating" : "installing";
			run(item.id, initialOperation, async (setOperation) => {
				await installOne(item, setOperation);
			});
		},
		[installOne, run],
	);

	const uninstall = useCallback(
		(item: AbilityItem) => {
			if (item.readonly || item.type === "bundle") return;
			run(item.id, "removing", () => uninstallOne(item));
		},
		[run, uninstallOne],
	);

	const uninstallMembers = useCallback(
		(members: AbilityItem[]) => {
			if (members.length === 0) return;
			const first = members[0];
			if (!first) return;
			run(first.id, "removing", async () => {
				for (const member of members) {
					await uninstallOne(member);
				}
			});
		},
		[run, uninstallOne],
	);

	const toggleOne = useCallback(
		async (item: AbilityItem): Promise<void> => {
			if (item.type === "plugin") {
				await window.piSquare.plugins.setEnabled(item.slug, !item.enabled, pluginEntry(item));
				return;
			}
			if (item.type === "mcp") {
				await mcp.onToggleDisabled(item.serverName);
				return;
			}
			if (item.type === "skill") {
				await window.piSquare.skills.toggle(item.slug);
			}
		},
		[mcp],
	);

	const toggle = useCallback(
		(item: AbilityItem) => {
			// 非必需系统插件在后端支持整体启停（system-plugin-prefs.json），只禁止卸载；
			// 因此这里放行非 required 的已安装插件切换开关，其余 readonly 项维持原约束。
			const canToggleInstalledPlugin = item.type === "plugin" && item.installed && !item.plugin?.required;
			if (item.readonly && !canToggleInstalledPlugin) return;
			if (item.type === "bundle") {
				const targets = item.memberItems.filter((member) => member.installed && member.enabled === item.enabled);
				run(item.id, item.enabled ? "disabling" : "enabling", async () => {
					for (const member of targets) await toggleOne(member);
				});
				return;
			}
			run(item.id, item.enabled ? "disabling" : "enabling", async () => {
				await toggleOne(item);
			});
		},
		[run, toggleOne],
	);

	const setPluginPermission = useCallback(
		(item: PluginAbility, permission: PluginPermission, granted: boolean) => {
			run(`${item.id}:permission:${permission}`, "saving", async () => {
				if (granted) await window.piSquare.plugins.grantPermissions(item.slug, [permission], pluginEntry(item));
				else await window.piSquare.plugins.revokePermissions(item.slug, [permission], pluginEntry(item));
			});
		},
		[run],
	);

	const applyPluginSetup = useCallback(
		(
			item: PluginAbility,
			next: { enabled: boolean; grantedPermissions: PluginPermission[]; grantedCommands: string[] },
		) => {
			return run(`${item.id}:setup`, "applyingSetup", async (setOperation) => {
				setOperation("activating");
				await window.piSquare.plugins.applySetup(item.slug, next, pluginEntry(item));
			});
		},
		[run],
	);

	const setPluginCommand = useCallback(
		(item: PluginAbility, command: string, granted: boolean) => {
			run(`${item.id}:command:${command}`, "saving", async () => {
				if (granted) await window.piSquare.plugins.grantCommands(item.slug, [command], pluginEntry(item));
				else await window.piSquare.plugins.revokeCommands(item.slug, [command], pluginEntry(item));
			});
		},
		[run],
	);

	const reloadPlugin = useCallback(
		(item: PluginAbility) => {
			run(item.id, "reloading", async () => {
				await reloadPluginAndConfirm(item);
				showToast({
					variant: "success",
					message: i18n.t("abilities:message.reloaded", {
						name: item.title,
						version: item.pendingVersion ?? item.localVersion ?? item.version,
					}),
				});
			});
		},
		[reloadPluginAndConfirm, run],
	);

	const importSkillArchive = useCallback(
		(file: File) => {
			setImporting(true);
			setError(null);
			void file
				.arrayBuffer()
				.then((buffer) => window.piSquare.skills.importCustom(buffer))
				.catch((err: unknown) => setError(errorMessage(err)))
				.finally(() => {
					setImporting(false);
					refresh();
				});
		},
		[refresh],
	);

	const dismissPermissionPrompt = useCallback(() => {
		setPendingPluginSetup(null);
	}, []);
	const promptMcpSetup = useCallback((item: McpAbility) => setSetupPromptId(item.id), []);
	const dismissSetupPrompt = useCallback(() => setSetupPromptId(null), []);

	return {
		busyIds,
		operationById,
		operationProgressById,
		error,
		install,
		installBundleMembers,
		uninstall,
		toggle,
		setPluginPermission,
		applyPluginSetup,
		setPluginCommand,
		reloadPlugin,
		uninstallMembers,
		importSkillArchive,
		importing,
		pendingPluginSetup,
		dismissPermissionPrompt,
		setupPromptId,
		promptMcpSetup,
		dismissSetupPrompt,
	};
}
