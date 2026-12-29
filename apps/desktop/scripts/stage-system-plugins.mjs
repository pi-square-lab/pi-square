import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import AdmZip from "adm-zip";
import { writeBundledPluginIndex } from "../src/main/plugins/bundled-plugin-index.ts";

const desktopAppDir = join(import.meta.dirname, "..");
export const presetsDir = join(desktopAppDir, "..", "..", "packages", "plugins", "presets");
export const tenantsConfigPath = join(desktopAppDir, "..", "..", "packages", "plugins", "tenants.json");
export const devSystemPluginsDir = join(desktopAppDir, ".artifacts", "system-plugins");

// 解析当前构建/开发使用的租户与系统插件 profile，返回应打包的插件 id 集合。
// 租户由 PI_SQUARE_TENANT 指定，profile 由 PI_SQUARE_SYSTEM_PLUGIN_PROFILE 指定；
// 两者缺省时分别取 tenants.json 的 default / defaultProfile。
// 缺失或损坏的打包清单不能变成全目录授权。
export function resolveSystemPluginSelection(explicitTenant, explicitProfile) {
	const config = JSON.parse(readFileSync(tenantsConfigPath, "utf8"));
	const profile = explicitProfile ?? process.env.PI_SQUARE_SYSTEM_PLUGIN_PROFILE ?? config.defaultProfile;
	if (typeof profile !== "string" || !config.profiles || !Object.hasOwn(config.profiles, profile)) {
		throw new Error(`未知系统插件 profile：${profile}`);
	}
	const profileTenants = config.profiles[profile];
	if (profileTenants === null || typeof profileTenants !== "object" || Array.isArray(profileTenants)) {
		const known = Object.keys(config.profiles).join(", ") || "(空)";
		throw new Error(`未知系统插件 profile：${profile}；tenants.json 已定义：${known}`);
	}

	const name = explicitTenant ?? process.env.PI_SQUARE_TENANT ?? config.default;
	const list = typeof name === "string" && Object.hasOwn(profileTenants, name) ? profileTenants[name] : undefined;
	if (!Array.isArray(list) || !list.length || new Set(list).size !== list.length || list.some((id) => typeof id !== "string" || !/^[a-z0-9][a-z0-9.-]*$/.test(id))) {
		const known = Object.keys(profileTenants).join(", ") || "(空)";
		throw new Error(`profile ${profile} 中的未知租户：${name}；tenants.json 已定义：${known}`);
	}
	return { name, profile, pluginIds: new Set(list) };
}

function readManifest(path) {
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (
		manifest === null ||
		typeof manifest !== "object" ||
		typeof manifest.id !== "string" ||
		typeof manifest.version !== "string" ||
		typeof manifest.entry !== "string"
	) {
		throw new Error(`无效的插件 manifest：${path}`);
	}
	return manifest;
}

function validateArchiveEntry(entryName, archivePath) {
	const normalized = normalize(entryName).replace(/\\/g, "/");
	if (
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.startsWith("/") ||
		/^[a-zA-Z]:/.test(entryName)
	) {
		throw new Error(`插件归档包含非法路径：${archivePath} -> ${entryName}`);
	}
}

function assertPathInside(root, relativePath, fieldName) {
	const target = resolve(root, relativePath);
	if (target !== root && !target.startsWith(`${root}\\`) && !target.startsWith(`${root}/`)) {
		throw new Error(`插件 ${fieldName} 越出归档目录：${relativePath}`);
	}
	return target;
}

function validateStagedPlugin(target, sourceManifest, archivePath) {
	const stagedManifestPath = join(target, "plugin.json");
	if (!existsSync(stagedManifestPath)) {
		throw new Error(`插件归档根目录缺少 plugin.json：${archivePath}`);
	}
	const stagedManifest = readManifest(stagedManifestPath);
	if (stagedManifest.id !== sourceManifest.id || stagedManifest.version !== sourceManifest.version) {
		throw new Error(`插件归档 manifest 与源码不一致：${archivePath}`);
	}

	const entryPath = assertPathInside(target, stagedManifest.entry, "entry");
	if (!existsSync(entryPath)) {
		throw new Error(`插件归档缺少入口 ${stagedManifest.entry}：${archivePath}`);
	}
	for (const style of Array.isArray(stagedManifest.styles) ? stagedManifest.styles : []) {
		if (typeof style !== "string" || !existsSync(assertPathInside(target, style, "styles"))) {
			throw new Error(`插件归档缺少样式 ${String(style)}：${archivePath}`);
		}
	}
}

export function isSystemPluginStaged(targetDir, pluginId) {
	const pluginDir = join(presetsDir, pluginId);
	const sourceManifestPath = join(pluginDir, "plugin.json");
	const target = join(targetDir, pluginId);
	if (!existsSync(sourceManifestPath) || !existsSync(target)) return false;

	try {
		const sourceManifest = readManifest(sourceManifestPath);
		validateStagedPlugin(target, sourceManifest, target);
		return true;
	} catch {
		return false;
	}
}

export function stageSystemPluginsFromArchives(targetDir, logPrefix = "system-plugins", options = {}) {
	const selectedPluginIds = new Set(options.pluginIds ?? resolveSystemPluginSelection().pluginIds);
	const keepPluginIds = new Set(options.keepPluginIds ?? selectedPluginIds);
	const preserveTarget = options.preserveTarget === true;
	if (!keepPluginIds.size || [...selectedPluginIds].some((name) => !keepPluginIds.has(name))) throw new Error("Invalid bundled plugin selection");

	if (!preserveTarget) {
		rmSync(targetDir, { recursive: true, force: true });
	}
	mkdirSync(targetDir, { recursive: true });

	if (!existsSync(presetsDir)) {
		throw new Error(`[${logPrefix}] 缺少 presets 目录：${presetsDir}`);
	}

	const presetNames = new Set(
		readdirSync(presetsDir).filter((name) => {
			const pluginDir = join(presetsDir, name);
			return statSync(pluginDir).isDirectory() && existsSync(join(pluginDir, "plugin.json"));
		}),
	);
	if (preserveTarget) {
		for (const name of readdirSync(targetDir)) {
			const target = join(targetDir, name);
			if (!statSync(target).isDirectory()) continue;
			const keep = presetNames.has(name) && keepPluginIds.has(name);
			if (!keep) {
				rmSync(target, { recursive: true, force: true });
				console.log(`[${logPrefix}] removed stale ${name}`);
			}
		}
	}

	let count = 0;
	for (const name of presetNames) {
		if (!selectedPluginIds.has(name)) continue;

		const pluginDir = join(presetsDir, name);
		const sourceManifestPath = join(pluginDir, "plugin.json");

		const sourceManifest = readManifest(sourceManifestPath);
		if (sourceManifest.id !== name) {
			throw new Error(`[${logPrefix}] preset 目录名与插件 id 不一致：${name} != ${sourceManifest.id}`);
		}

		const archivePath = join(pluginDir, "release", `${sourceManifest.id}-${sourceManifest.version}.pisquarepkg`);
		if (!existsSync(archivePath)) {
			throw new Error(`[${logPrefix}] 缺少插件归档：${archivePath}；请先运行 build:presets`);
		}

		const zip = new AdmZip(archivePath);
		for (const entry of zip.getEntries()) {
			validateArchiveEntry(entry.entryName, archivePath);
		}

		const target = join(targetDir, sourceManifest.id);
		rmSync(target, { recursive: true, force: true });
		mkdirSync(target, { recursive: true });
		zip.extractAllTo(target, true);

		validateStagedPlugin(target, sourceManifest, archivePath);

		count += 1;
		console.log(`[${logPrefix}] staged ${sourceManifest.id}@${sourceManifest.version} <- ${archivePath}`);
	}

	if (count !== selectedPluginIds.size) throw new Error("Missing bundled plugin archive");
	writeBundledPluginIndex(targetDir, keepPluginIds);
	console.log(`[${logPrefix}] 完成，本次 staging ${count} 个系统插件`);
	return count;
}
