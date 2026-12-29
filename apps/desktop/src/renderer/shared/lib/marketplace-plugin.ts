import type { GitHubMarketplaceOrigin, InstalledPlugin } from "@preload/api";
import {
	DEFAULT_MARKETPLACE_SOURCE_ID,
	OFFICIAL_MARKETPLACE_NAME,
	OFFICIAL_MARKETPLACE_REF,
	OFFICIAL_MARKETPLACE_REPOSITORY,
	supportsMarketplaceOverlay,
} from "../../../shared/official-marketplace";

export function isOfficialPluginOrigin(origin: GitHubMarketplaceOrigin | undefined): origin is GitHubMarketplaceOrigin {
	return (
		origin?.kind === "github-marketplace" &&
		origin.sourceId === DEFAULT_MARKETPLACE_SOURCE_ID &&
		origin.marketplace === OFFICIAL_MARKETPLACE_NAME &&
		origin.repository === OFFICIAL_MARKETPLACE_REPOSITORY &&
		origin.ref === OFFICIAL_MARKETPLACE_REF
	);
}

/** 市场来源只决定可分发性，绝不能赋予随包插件的系统能力。 */
export function isManagedMarketplacePlugin(plugin: InstalledPlugin): boolean {
	return (
		plugin.source === "remote" &&
		plugin.trustLevel === "community" &&
		!plugin.required &&
		supportsMarketplaceOverlay(plugin.id) &&
		isOfficialPluginOrigin(plugin.marketplaceOrigin)
	);
}
