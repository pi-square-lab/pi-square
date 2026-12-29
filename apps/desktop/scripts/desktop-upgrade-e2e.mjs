import { rejectUpdatePublishing } from "./resolve-update-publish-config.mjs";

const platform = process.platform;
const architecture = process.arch;

function compareVersions(left, right) {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	for (let index = 0; index < 3; index += 1) {
		if (a[index] !== b[index]) return a[index] - b[index];
	}
	return 0;
}

function metadataFile() {
	if (platform === "win32") return "latest.yml";
	if (platform === "darwin") return "latest-mac.yml";
	return "latest-linux.yml";
}

function artifactMatches(fileName) {
	const lower = fileName.toLowerCase();
	if (!lower.startsWith("pi-square-")) return false;
	if (platform === "win32") return lower.endsWith(".exe") && lower.includes("-win-x64");
	if (platform === "linux") return lower.endsWith(".appimage");
	if (!lower.endsWith(".zip")) return false;
	return architecture === "arm64" ? lower.includes("arm64") : !lower.includes("arm64");
}

function baselineArtifactName(buildVersion) {
	if (platform === "win32") return `pi-square-${buildVersion}-win-x64.exe`;
	if (platform === "linux") return `pi-square-${buildVersion}.AppImage`;
	return architecture === "arm64" ? `pi-square-${buildVersion}-arm64-mac.zip` : `pi-square-${buildVersion}-mac.zip`;
}

export { artifactMatches, baselineArtifactName, compareVersions, metadataFile };

// 旧探针会下载、安装并启动未验证的构建；在授权前只保留离线元数据检查。
if (import.meta.main) rejectUpdatePublishing();
