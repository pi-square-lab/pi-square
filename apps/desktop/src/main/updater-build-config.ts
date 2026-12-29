export type UpdaterMode = "in-app" | "external" | "development" | "manual";

/** QA 不信任包内 feed、环境变量或 E2E 覆盖，不能用它们授予安装权限。 */
export function resolveUpdaterMode({
	isPackaged,
}: {
	isPackaged: boolean;
	platform?: NodeJS.Platform;
	macSigningMode?: string;
	isUpdaterActive?: () => boolean;
	hasUpdateSource?: boolean;
}): UpdaterMode {
	return isPackaged ? "external" : "development";
}

export function resolveReleasePageUrl(_owner?: string, _repo?: string): undefined {
	return undefined;
}
