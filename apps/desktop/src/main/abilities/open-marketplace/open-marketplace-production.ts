import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import type {
	GitHubMarketplaceOrigin,
	OpenMarketplaceMcpRuntimeProgress,
} from "../../../preload/api-types/abilities.js";
import type { McpServerConfigData } from "../../../preload/api-types/mcp.js";
import { OFFICIAL_MARKETPLACE_NAME, supportsMarketplaceOverlay } from "../../../shared/official-marketplace.js";
import { rejectExternalPlugin } from "../../plugins/external-plugin-policy.js";
import {
	getSkillBaseDir,
	readSkillsManifest,
	recordSkillResourceEvent,
	writeSkillsManifest,
} from "../../skills/skill-service.js";
import { recordAbilityInstall } from "../ability-ledger.js";
import {
	type AbilityLifecycleLogContext,
	logAbilityInstallFailed,
	logAbilityInstallStarted,
} from "../ability-lifecycle-log.js";
import { fetchVerifiedMarketplacePluginArtifact } from "./marketplace-plugin-artifact.js";
import type { MarketplaceAbilityManifest } from "./marketplace-schema.js";
import {
	DEFAULT_MARKETPLACE_SOURCE_ID,
	OFFICIAL_MARKETPLACE_REF,
	OFFICIAL_MARKETPLACE_REPOSITORY,
} from "./official-marketplace-source.js";
import {
	installOpenMarketplaceAbility,
	type OpenMarketplaceInstallerDependencies,
} from "./open-marketplace-installer.js";
import { readOpenMarketplaceMcpPackage } from "./open-marketplace-mcp.js";
import {
	getRecordedOpenMarketplaceMcpSetupStatus,
	openMarketplaceMcpRuntimeInstaller,
	removeOpenMarketplaceManagedMcpRuntime,
	stopOpenMarketplaceManagedMcpRuntime,
} from "./open-marketplace-mcp-runtime-host.js";

const dependencies: OpenMarketplaceInstallerDependencies = {
	getBaseDir: getSkillBaseDir,
	tmpBaseDir: join(getPiSquareHomePath(), "tmp"),
	readManifest: readSkillsManifest,
	writeManifest: writeSkillsManifest,
	recordInstall: (type, slug, version, metadata) => recordAbilityInstall(type, slug, version, metadata),
	recordEvent: (input) => recordSkillResourceEvent(input),
};

function marketplaceInstallContext(
	ability: Extract<MarketplaceAbilityManifest, { type: "skill" }>,
	origin: GitHubMarketplaceOrigin,
): AbilityLifecycleLogContext {
	return {
		version: ability.version,
		installMode: "marketplace",
		artifactKind: "snapshot-source",
		...(origin.sourceId ? { marketplaceSourceId: origin.sourceId } : {}),
		marketplaceName: origin.marketplace,
		marketplaceVersion: origin.marketplaceVersion,
		marketplaceRepository: origin.repository,
		...(origin.ref ? { marketplaceRef: origin.ref } : {}),
	};
}

export async function prepareOpenMarketplaceMcpInDesktop(
	snapshotRoot: string,
	ability: Extract<MarketplaceAbilityManifest, { type: "mcp" }>,
	sourceId: string,
	onProgress?: (progress: OpenMarketplaceMcpRuntimeProgress) => void,
): Promise<McpServerConfigData> {
	const sourceDir = join(snapshotRoot, ability.source.path);
	const mcpPackage = readOpenMarketplaceMcpPackage(sourceDir, ability);
	if (!mcpPackage.runtime) return mcpPackage.server;
	await stopOpenMarketplaceManagedMcpRuntime(openMarketplaceMcpRuntimeInstaller.runtimeId(sourceId, ability.slug));
	return openMarketplaceMcpRuntimeInstaller.prepare({
		sourceId,
		slug: ability.slug,
		version: ability.version,
		runtime: mcpPackage.runtime,
		server: mcpPackage.server,
		setup: mcpPackage.setup,
		parameters: mcpPackage.parameters,
		onProgress,
	});
}

/**
 * 安装后步骤的完成状态。未声明步骤返回 undefined —— 调用方据此区分
 * 「不需要额外配置」与「需要但还没做」。
 */
export function readOpenMarketplaceMcpSetupStatusInDesktop(
	snapshotRoot: string,
	ability: Extract<MarketplaceAbilityManifest, { type: "mcp" }>,
	sourceId: string,
): boolean | undefined {
	const sourceDir = join(snapshotRoot, ability.source.path);
	const { setup } = readOpenMarketplaceMcpPackage(sourceDir, ability);
	if (!setup) return undefined;
	return getRecordedOpenMarketplaceMcpSetupStatus(
		openMarketplaceMcpRuntimeInstaller.runtimeId(sourceId, ability.slug),
	);
}

export async function removeOpenMarketplaceMcpRuntimeInDesktop(sourceId: string, slug: string): Promise<void> {
	await removeOpenMarketplaceManagedMcpRuntime(sourceId, slug);
}

export async function installOpenMarketplaceAbilityInDesktop(
	snapshotRoot: string,
	ability: MarketplaceAbilityManifest,
	origin: GitHubMarketplaceOrigin,
): Promise<void> {
	if (ability.type === "bundle") throw new Error("Bundles are installed through their members");
	if (ability.type === "mcp") throw new Error("MCP abilities are installed through MCP settings");
	if (ability.type === "plugin") {
		const [release] = ability.releases ?? [];
		const id = ability.slug;
		if (
			!supportsMarketplaceOverlay(id) ||
			!release ||
			ability.releases?.length !== 1 ||
			release.version !== ability.version ||
			origin.sourceId !== DEFAULT_MARKETPLACE_SOURCE_ID ||
			origin.repository !== OFFICIAL_MARKETPLACE_REPOSITORY ||
			origin.ref !== OFFICIAL_MARKETPLACE_REF ||
			origin.marketplace !== OFFICIAL_MARKETPLACE_NAME ||
			release.artifact.url !==
				`${OFFICIAL_MARKETPLACE_REPOSITORY}/releases/download/${id}-v${ability.version}/${id}-${ability.version}.pisquarepkg`
		)
			return rejectExternalPlugin();
		const { installMarketplacePlugin, listPlugins } = await import("../../plugins/plugin-catalog.js");
		const current = () => listPlugins().find((plugin) => plugin.id === id && !plugin.required);
		const before = current();
		if (!before) return rejectExternalPlugin();
		const bytes = await fetchVerifiedMarketplacePluginArtifact(release, id, origin.repository);
		// 下载期间卸载或切代不能把已经撤下的市场版本重新装回。
		if (current()?.entryUrl !== before.entryUrl) throw new Error("Concurrent marketplace plugin change");
		await installMarketplacePlugin(bytes, {
			id,
			version: release.version,
			sha256: release.artifact.sha256,
			permissions: release.permissions,
			commands: release.commands,
			pluginApiVersion: release.pluginApiVersion,
			origin,
		});
		recordAbilityInstall("plugin", id, ability.version, {
			origin,
			configVersion: ability.configVersion,
			slug: id,
			catalogId: `github:${origin.sourceId}:plugin:${id}`,
		});
		return;
	}
	const logContext = marketplaceInstallContext(ability, origin);
	logAbilityInstallStarted({ abilityType: ability.type, abilityId: ability.slug, ...logContext });
	try {
		await installOpenMarketplaceAbility(snapshotRoot, ability, origin, dependencies);
	} catch (error) {
		logAbilityInstallFailed({ abilityType: ability.type, abilityId: ability.slug, ...logContext }, error);
		throw error;
	}
}
