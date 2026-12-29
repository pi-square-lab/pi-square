import { statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	isPluginApiCompatible,
	parsePluginCommandNames,
	parsePluginManifest,
	validatePluginRelativePath,
} from "@pi-square-lab/plugin-sdk/manifest";
import type { InstalledPlugin, PluginLocales, PluginManifest } from "../../preload/api-types/plugins.js";
import {
	type BundledPluginFiles,
	readBundledPluginIndex,
	readBundledResource,
	verifyBundle,
} from "./bundled-plugin-index.js";
import { readPluginLocales, resolvePluginIcon } from "./plugin-package.js";
import type { SystemPluginPreferenceStore, SystemPluginPreferences } from "./plugin-registry-store.js";

interface SystemPluginCatalogLogger {
	warn(message: string, error?: unknown): void;
}

export interface SystemPluginCatalogDependencies {
	baseDir(): string;
	indexPath(): string;
	preferences: Pick<SystemPluginPreferenceStore, "read" | "write">;
	requiredPluginIds: ReadonlySet<string>;
	hostApiVersion: string;
	isPackaged: boolean;
	registerModeGate(pluginId: string): void;
	onRetire?(pluginId: string): void;
	logger: SystemPluginCatalogLogger;
}

export class SystemPluginCatalog {
	private cache: InstalledPlugin[] | undefined;
	private readonly bundles = new Map<string, BundledPluginFiles>();

	constructor(private readonly dependencies: SystemPluginCatalogDependencies) {}

	list(force = false): InstalledPlugin[] {
		if (this.cache && !force) return structuredClone(this.cache);
		const result: InstalledPlugin[] = [];
		const previous = this.cache ?? [];
		const previousFiles = new Map(this.bundles);
		this.bundles.clear();
		this.cache = [];
		const baseDir = this.dependencies.baseDir();
		let preferences: SystemPluginPreferences = {};
		let index = new Map<string, BundledPluginFiles>();
		try {
			preferences = this.dependencies.preferences.read();
			index = readBundledPluginIndex(this.dependencies.indexPath());
		} catch (error) {
			// 偏好文件包含已禁用命令，读取失败不能按默认全启用恢复权限。
			this.dependencies.logger.warn("Bundled plugin preferences or index unavailable", error);
		}
		for (const [id, files] of index) {
			try {
				const dir = join(baseDir, id);
				const data = verifyBundle(dir, files);
				const manifest = parsePluginManifest(JSON.parse(data.toString("utf8")));
				if (manifest.id !== id || !Object.hasOwn(files, manifest.entry))
					throw new Error("Unexpected bundled plugin identity or entry");
				const plugin = this.fromManifest(
					manifest,
					preferences[id]?.enabled ?? true,
					readPluginLocales(dir, this.dependencies.logger),
					preferences[id]?.disabledCommands ?? [],
				);
				if (manifest.contributionMode?.hardIsolation) this.dependencies.registerModeGate(id);
				this.bundles.set(id, files);
				result.push(plugin);
			} catch (error) {
				this.dependencies.logger.warn(`Invalid bundled plugin: ${id}`, error);
			}
		}
		this.cache = result;
		// 刷新其他插件时也可能发现包失效。必须撤销旧代的在途和未发布处理器。
		for (const plugin of previous) {
			if (!plugin.enabled) continue;
			const next = result.find((candidate) => candidate.id === plugin.id);
			if (
				!next?.enabled ||
				plugin.rootPath !== next.rootPath ||
				!isDeepStrictEqual(previousFiles.get(plugin.id), this.bundles.get(plugin.id))
			)
				this.dependencies.onRetire?.(plugin.id);
		}
		return structuredClone(result);
	}

	has(id: string): boolean {
		if (!this.cache) this.list();
		return this.bundles.has(id);
	}

	setEnabled(id: string, enabled: boolean): InstalledPlugin {
		this.requireCurrent(id);
		if (!enabled && this.dependencies.requiredPluginIds.has(id)) {
			throw new Error(`Required system plugin cannot be disabled: ${id}`);
		}
		const preferences = this.dependencies.preferences.read();
		preferences[id] = { ...preferences[id], enabled };
		this.dependencies.preferences.write(preferences);
		return this.requireRefreshed(id);
	}

	grantCommands(id: string, names: string[]): InstalledPlugin {
		const current = this.requireCurrent(id);
		const requested = parsePluginCommandNames(names);
		const declared = new Set(current.declaredCommands);
		const preferences = this.dependencies.preferences.read();
		const previous = preferences[id]?.disabledCommands ?? [];
		const disabledCommands = previous.filter((name) => !requested.includes(name) && declared.has(name));
		preferences[id] = {
			enabled: preferences[id]?.enabled ?? current.enabled,
			disabledCommands,
		};
		this.dependencies.preferences.write(preferences);
		return this.requireRefreshed(id);
	}

	revokeCommands(id: string, names: string[]): InstalledPlugin {
		const current = this.requireCurrent(id);
		const requested = parsePluginCommandNames(names);
		const declared = new Set(current.declaredCommands);
		const preferences = this.dependencies.preferences.read();
		const previous = preferences[id]?.disabledCommands ?? [];
		const disabledCommands = Array.from(new Set([...previous, ...requested.filter((name) => declared.has(name))]));
		preferences[id] = {
			enabled: preferences[id]?.enabled ?? current.enabled,
			disabledCommands,
		};
		this.dependencies.preferences.write(preferences);
		return this.requireRefreshed(id);
	}

	rootPath(pluginId: string): string {
		const { rootPath, files } = this.requireBundle(pluginId);
		verifyBundle(rootPath, files);
		return rootPath;
	}

	readResource(id: string, relative: string) {
		const { rootPath, files } = this.requireBundle(id);
		return readBundledResource(rootPath, relative, files);
	}

	resolveResource(id: string, relative: string): string {
		const { rootPath, files } = this.requireBundle(id);
		if (relative === "." || Object.keys(files).some((file) => file.startsWith(`${relative}/`))) {
			verifyBundle(rootPath, files);
			return join(rootPath, relative);
		}
		return readBundledResource(rootPath, relative, files).path;
	}

	private requireBundle(id: string) {
		if (!this.cache) this.list();
		const current = this.cache?.find((plugin) => plugin.id === id);
		const files = this.bundles.get(id);
		if (!current || !files || !current.enabled) throw new Error(`Plugin unavailable: ${id}`);
		return { rootPath: current.rootPath, files };
	}

	private requireCurrent(id: string): InstalledPlugin {
		const current = this.list().find((plugin) => plugin.id === id);
		if (!current) throw new Error(`Plugin not found: ${id}`);
		return current;
	}

	private requireRefreshed(id: string): InstalledPlugin {
		const refreshed = this.list(true).find((plugin) => plugin.id === id);
		if (!refreshed) throw new Error(`Plugin not found: ${id}`);
		return refreshed;
	}

	private fromManifest(
		manifest: PluginManifest,
		enabled: boolean,
		locales: PluginLocales,
		disabledCommands: string[],
	): InstalledPlugin {
		if (!isPluginApiCompatible(this.dependencies.hostApiVersion, manifest.pluginApiVersion)) {
			throw new Error(`Unsupported plugin API version: ${manifest.pluginApiVersion}`);
		}
		const now = new Date().toISOString();
		const required = this.dependencies.requiredPluginIds.has(manifest.id);
		const declaredCommands = manifest.commands ?? [];
		return {
			id: manifest.id,
			name: manifest.name,
			version: manifest.version,
			activeVersion: manifest.version,
			pluginApiVersion: manifest.pluginApiVersion,
			entryUrl: this.toResourceUrl(manifest.id, manifest.entry, manifest.version),
			moduleFederation: manifest.moduleFederation,
			agent: manifest.agent,
			cliProviders: manifest.providers?.cli ?? [],
			serviceProviders: manifest.providers?.services ?? [],
			styleUrls: (manifest.styles ?? []).map((style) => this.toResourceUrl(manifest.id, style, manifest.version)),
			permissions: manifest.permissions ?? [],
			grantedPermissions: manifest.permissions ?? [],
			allowedNetworkHosts: manifest.network?.allowedHosts ?? [],
			allowedBrowserHosts: manifest.browser?.allowedHosts ?? [],
			declaredCommands,
			grantedCommandNames: declaredCommands.filter((name) => !disabledCommands.includes(name)),
			description: manifest.description,
			author: manifest.author,
			iconUrl: resolvePluginIcon(manifest.icon, (path) => this.toResourceUrl(manifest.id, path, manifest.version)),
			guidingWords: manifest.guidingWords,
			defaultLocale: manifest.defaultLocale ?? "zh",
			locales,
			enabled: required || enabled,
			required,
			installedAt: now,
			updatedAt: now,
			source: "system",
			trustLevel: "official",
			rootPath: join(this.dependencies.baseDir(), manifest.id),
		};
	}

	private toResourceUrl(pluginId: string, relativePath: string, version: string): string {
		const normalized = validatePluginRelativePath(relativePath, "path");
		const cacheVersion = this.dependencies.isPackaged
			? version
			: this.resourceCacheVersion(pluginId, normalized, version);
		return `pi-square-plugin://${pluginId}/${normalized}?v=${encodeURIComponent(cacheVersion)}`;
	}

	private resourceCacheVersion(pluginId: string, relativePath: string, version: string): string {
		try {
			return `${version}-${Math.floor(statSync(join(this.dependencies.baseDir(), pluginId, relativePath)).mtimeMs)}`;
		} catch {
			return version;
		}
	}
}
