import {
	DEFAULT_MARKETPLACE_SOURCE_ID,
	OFFICIAL_MARKETPLACE_REF,
	OFFICIAL_MARKETPLACE_REPOSITORY,
} from "../../../shared/official-marketplace.js";

export { DEFAULT_MARKETPLACE_SOURCE_ID, OFFICIAL_MARKETPLACE_REF, OFFICIAL_MARKETPLACE_REPOSITORY };

export function isOfficialMarketplaceSource(id: string, repository: string, ref: string, archiveUrl: string): boolean {
	return (
		id === DEFAULT_MARKETPLACE_SOURCE_ID &&
		repository === OFFICIAL_MARKETPLACE_REPOSITORY &&
		ref === OFFICIAL_MARKETPLACE_REF &&
		archiveUrl === `${repository}/archive/refs/heads/${ref}.zip`
	);
}

export function normalizeGitHubRepository(value: string): string {
	const trimmed = value
		.trim()
		.replace(/\/$/, "")
		.replace(/\.git$/i, "");
	const match = /^(?:https:\/\/github\.com\/)?([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i.exec(trimmed);
	if (!match || /^\.{1,2}$/.test(match[1]) || /^\.{1,2}$/.test(match[2])) {
		throw new Error("Marketplace repository must be a GitHub owner/repo or https://github.com/owner/repo");
	}
	return `https://github.com/${match[1]}/${match[2]}`;
}

export function resolveMarketplaceDefaults(
	configuredRepository?: string,
	configuredRef?: string,
	archiveOverride?: string,
) {
	const repository = normalizeGitHubRepository(configuredRepository?.trim() || OFFICIAL_MARKETPLACE_REPOSITORY);
	const official = repository.toLowerCase() === OFFICIAL_MARKETPLACE_REPOSITORY;
	const archiveUrl = archiveOverride?.trim() || "";
	if (archiveUrl) {
		const url = URL.parse(archiveUrl);
		if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
			throw new Error("Marketplace archive URL must be HTTPS without credentials, query or fragment");
		}
	}
	return {
		repository: official ? OFFICIAL_MARKETPLACE_REPOSITORY : repository,
		ref: configuredRef?.trim() || (official ? OFFICIAL_MARKETPLACE_REF : "main"),
		archiveUrl,
	};
}
