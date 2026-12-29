import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { desktopDevelopmentRoot } from "../agent-runtime/durable-entries.js";

/**
 * Resolve the absolute path to the im-gateway sidecar binary for the
 * current platform/arch.
 *
 * In packaged builds the binary lives under
 *   <Resources>/im-gateway/im-gateway-<os>-<arch>[.exe]
 *
 * 开发态以 Electron 应用目录为准，使用相邻 im-gateway 的构建产物。
 *
 * Throws if the resolved path does not exist on disk so the caller can
 * surface a precise error to the user instead of failing later in spawn.
 */
export interface ResolvedBinary {
	path: string;
	platform: NodeJS.Platform;
	arch: string;
}

/**
 * Map Node's process.arch to the value Go uses in GOARCH. Currently the
 * only divergence we care about is "x64" → "amd64".
 */
function nodeArchToGoArch(arch: string): string {
	if (arch === "x64") return "amd64";
	return arch; // arm64, etc.
}

/**
 * Map Node's process.platform to GOOS string used in our binary names.
 */
function nodePlatformToGoOS(platform: NodeJS.Platform): string {
	if (platform === "win32") return "windows";
	return platform; // darwin, linux
}

export function resolveImGatewayBinary(): ResolvedBinary {
	const platform = process.platform;
	const arch = process.arch;
	const goOS = nodePlatformToGoOS(platform);
	const goArch = nodeArchToGoArch(arch);
	const ext = platform === "win32" ? ".exe" : "";
	const fileName = `im-gateway-${goOS}-${goArch}${ext}`;

	let basePath: string;
	if (app.isPackaged) {
		basePath = join(process.resourcesPath, "im-gateway");
	} else {
		basePath = join(desktopDevelopmentRoot(), "..", "im-gateway", "dist");
	}

	const fullPath = join(basePath, fileName);

	const info = lstatSync(fullPath, { throwIfNoEntry: false });
	if (!info?.isFile() || info.nlink !== 1 || realpathSync(fullPath) !== fullPath) {
		throw new Error(
			`im-gateway sidecar binary not found at ${fullPath}. ` +
				`Run 'make cross-build' in apps/im-gateway, or rebuild pi-square.app.`,
		);
	}

	return { path: fullPath, platform, arch };
}
