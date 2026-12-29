import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "@pi-square/toolkit/atomic-write";
import { parsePluginManifest } from "@pi-square-lab/plugin-sdk/manifest";
import AdmZip from "adm-zip";
import { z } from "zod";
import type { GitHubMarketplaceOrigin } from "../../preload/api-types/abilities.js";
import type { InstalledPlugin, PluginSetupInput } from "../../preload/api-types/plugins.js";
import { compareAppVersions } from "../../shared/marketplace-compatibility.js";
import {
	DEFAULT_MARKETPLACE_SOURCE_ID,
	OFFICIAL_MARKETPLACE_NAME,
	OFFICIAL_MARKETPLACE_REF,
	OFFICIAL_MARKETPLACE_REPOSITORY,
	supportsMarketplaceOverlay,
} from "../../shared/official-marketplace.js";
import type { CredentialVault } from "../credentials/credential-vault.js";
import { type BundledPluginFiles, resourceSegments, verifyBundle } from "./bundled-plugin-index.js";
import { PLUGIN_API_VERSION } from "./plugin-api-version.js";
import {
	createInstalledPluginFromManifest,
	readPluginLocales,
	validatePluginPackageResources,
} from "./plugin-package.js";

export interface MarketplacePluginExpectation {
	id: string;
	version: string;
	sha256: string;
	permissions: string[];
	commands: string[];
	pluginApiVersion: string;
	origin: GitHubMarketplaceOrigin;
}

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const originSchema = z.object({
	kind: z.literal("github-marketplace"),
	sourceId: z.literal(DEFAULT_MARKETPLACE_SOURCE_ID),
	repository: z.literal(OFFICIAL_MARKETPLACE_REPOSITORY),
	ref: z.literal(OFFICIAL_MARKETPLACE_REF),
	marketplace: z.literal(OFFICIAL_MARKETPLACE_NAME),
	marketplaceVersion: z.string().min(1),
});
const receiptSchema = z.object({
	schemaVersion: z.literal(1),
	id: z.string(),
	version: z.string(),
	sha256: digestSchema,
	generation: z.string().uuid(),
	files: z.record(z.string(), digestSchema),
	installedAt: z.string(),
	updatedAt: z.string(),
	origin: originSchema,
});
const grantsSchema = z.object({
	id: z.string(),
	receipt: digestSchema,
	enabled: z.boolean(),
	grantedPermissions: z.array(z.string()),
	grantedCommands: z.array(z.string()),
});
type Receipt = z.infer<typeof receiptSchema>;

function digest(data: Buffer | string) {
	return createHash("sha256").update(data).digest("hex");
}

function grantRef(id: string) {
	return { namespace: "marketplace-plugin", ownerId: id, name: "installation" };
}

function subset<T extends string>(requested: string[], declared: T[]): T[] {
	if (!Array.isArray(requested) || requested.some((value) => !declared.some((name) => name === value)))
		throw new Error("Undeclared marketplace plugin grant");
	return declared.filter((name) => requested.includes(name));
}

function exact(requested: string[], declared: string[]) {
	if (subset(requested, declared).length !== declared.length || requested.length !== declared.length)
		throw new Error("Marketplace plugin declarations do not match");
}

async function unpack(buffer: Buffer, root: string): Promise<BundledPluginFiles> {
	const archive = new AdmZip(buffer);
	const entries = archive.getEntries();
	if (entries.length > 10_000) throw new Error("Too many marketplace plugin files");
	const files: Record<string, string> = Object.create(null);
	const names = new Set<string>();
	let size = 0;
	for (const entry of entries) {
		const name = entry.entryName.replace(/\/$/, "");
		const path = join(root, ...resourceSegments(name));
		const type = (entry.attr >>> 16) & 0o170000;
		if ((type && type !== (entry.isDirectory ? 0o040000 : 0o100000)) || names.has(name.toLowerCase()))
			throw new Error("Invalid marketplace plugin archive entry");
		names.add(name.toLowerCase());
		if (entry.isDirectory) continue;
		size += entry.header.size;
		if (size > 250 * 1024 * 1024 || (name === "plugin.json" && entry.header.size > 1024 * 1024))
			throw new Error("Marketplace plugin archive is too large");
		const data = entry.getData();
		if (data.length !== entry.header.size) throw new Error("Invalid marketplace plugin file size");
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, data, { flag: "wx" });
		files[name] = digest(data);
	}
	return files;
}

/** 受管包不进入旧插件注册表。可写目录只保存收据，授权与收据摘要由宿主安全存储绑定。 */
export class MarketplacePluginStore {
	constructor(
		private readonly root: string,
		private readonly vault: Pick<CredentialVault, "get" | "put" | "remove" | "isAvailable">,
		private readonly logger: { warn(message: string, error: unknown): void },
	) {}

	private directory(id: string, create = false) {
		if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("Invalid marketplace plugin id");
		const directory = join(this.root, id);
		for (const path of [this.root, directory]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat && create) mkdirSync(path, { recursive: true });
			else if (!stat) return undefined;
			else if (!stat.isDirectory()) throw new Error("Invalid marketplace plugin directory");
		}
		return directory;
	}

	verifyLocation(plugin: InstalledPlugin) {
		if (this.directory(plugin.id) !== dirname(plugin.rootPath)) throw new Error("Invalid marketplace plugin root");
	}

	private read(id: string) {
		const dir = this.directory(id);
		if (!dir) return;
		const path = join(dir, "current.json");
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return;
		if (!stat.isFile() || stat.nlink !== 1) throw new Error("Untrusted marketplace plugin receipt");
		const raw = readFileSync(path, "utf8");
		const saved = this.vault.get(grantRef(id));
		if (!saved) throw new Error("Missing marketplace plugin approval");
		const grants = grantsSchema.parse(JSON.parse(saved));
		if (grants.id !== id || grants.receipt !== digest(raw)) throw new Error("Marketplace plugin receipt mismatch");
		const receipt = receiptSchema.parse(JSON.parse(raw));
		if (receipt.id !== id) throw new Error("Marketplace plugin id mismatch");
		return { raw, grants, receipt, rootPath: join(dir, receipt.generation) };
	}

	private project(rootPath: string, receipt: Receipt) {
		const bytes = verifyBundle(rootPath, receipt.files);
		const manifest = parsePluginManifest(JSON.parse(bytes.toString("utf8")));
		if (manifest.id !== receipt.id || manifest.version !== receipt.version)
			throw new Error("Marketplace plugin identity mismatch");
		// 自动启动的宿主提供程序没有独立的用户授权入口，不能借覆盖层引入。
		if (manifest.providers?.cli?.length || manifest.providers?.services?.length)
			throw new Error("Managed marketplace plugins cannot install host providers");
		validatePluginPackageResources(rootPath, manifest);
		const plugin = createInstalledPluginFromManifest({
			manifest,
			options: { source: "remote" },
			locales: readPluginLocales(rootPath, this.logger),
			hostApiVersion: PLUGIN_API_VERSION,
			rootPath,
			// 每次安装生成新的代次，避免同版本随包入口或重装复用已缓存的远端模块。
			reloadToken: receipt.generation,
		});
		plugin.marketplaceOrigin = receipt.origin;
		plugin.installedAt = receipt.installedAt;
		plugin.updatedAt = receipt.updatedAt;
		return { plugin, hardIsolation: manifest.contributionMode?.hardIsolation, files: receipt.files };
	}

	load(base: InstalledPlugin) {
		if (base.required || !supportsMarketplaceOverlay(base.id)) return;
		const state = this.read(base.id);
		if (!state || compareAppVersions(state.receipt.version, base.version) < 0) return;
		const result = this.project(state.rootPath, state.receipt);
		const { plugin } = result;
		plugin.enabled = state.grants.enabled;
		plugin.grantedPermissions = subset(state.grants.grantedPermissions, plugin.permissions);
		plugin.grantedCommandNames = subset(state.grants.grantedCommands, plugin.declaredCommands);
		return result;
	}

	async install(buffer: Buffer, expected: MarketplacePluginExpectation, current: () => InstalledPlugin) {
		const { id, version, sha256 } = expected;
		if (!supportsMarketplaceOverlay(id)) throw new Error("System-only plugin cannot be replaced");
		const origin = originSchema.parse(expected.origin);
		if (!this.vault.isAvailable()) throw new Error("Secure marketplace plugin storage unavailable");
		if (buffer.length > 50 * 1024 * 1024 || digest(buffer) !== sha256)
			throw new Error("Marketplace plugin SHA-256 or size mismatch");
		const dir = this.directory(id, true);
		if (!dir) throw new Error("Marketplace plugin directory unavailable");
		const generation = randomUUID();
		const rootPath = join(dir, generation);
		mkdirSync(rootPath);
		let committed = false;
		try {
			const files = await unpack(Buffer.from(buffer), rootPath);
			// 解包可与卸载/更新交错；在同一同步段重新确认基线、版本与当前指针，再提交。
			const previous = current();
			const comparison = compareAppVersions(version, previous.version);
			if (comparison < 0 || (comparison === 0 && previous.source !== "system"))
				throw new Error("Marketplace plugin update must be newer");
			const old = this.read(id);
			const now = new Date().toISOString();
			const receipt = receiptSchema.parse({
				schemaVersion: 1,
				id,
				version,
				origin,
				sha256,
				generation,
				files,
				installedAt: old?.receipt.installedAt ?? now,
				updatedAt: now,
			});
			const { plugin } = this.project(rootPath, receipt);
			if (plugin.pluginApiVersion !== expected.pluginApiVersion) throw new Error("Marketplace plugin API mismatch");
			exact(expected.permissions, plugin.permissions);
			exact(expected.commands, plugin.declaredCommands);
			const raw = JSON.stringify(receipt);
			const path = join(dir, "current.json");
			atomicWriteFile(path, raw);
			try {
				this.vault.put(
					grantRef(id),
					JSON.stringify({
						id,
						receipt: digest(raw),
						enabled: false,
						grantedPermissions: [],
						grantedCommands: [],
					}),
				);
			} catch (error) {
				if (old) atomicWriteFile(path, old.raw);
				else rmSync(path);
				throw error;
			}
			committed = true;
			if (old) this.cleanup(old.rootPath);
		} finally {
			if (!committed) this.cleanup(rootPath);
		}
	}

	setup(plugin: InstalledPlugin, input: PluginSetupInput) {
		const state = this.read(plugin.id);
		if (!state || state.rootPath !== plugin.rootPath || typeof input.enabled !== "boolean")
			throw new Error("Invalid or stale marketplace plugin setup");
		this.vault.put(
			grantRef(plugin.id),
			JSON.stringify({
				...state.grants,
				enabled: input.enabled,
				grantedPermissions: subset(input.grantedPermissions, plugin.permissions),
				grantedCommands: subset(input.grantedCommands, plugin.declaredCommands),
			}),
		);
	}

	uninstall(id: string) {
		const state = this.read(id);
		if (!state) throw new Error("No managed marketplace plugin installed");
		const path = join(dirname(state.rootPath), "current.json");
		rmSync(path);
		try {
			this.vault.remove(grantRef(id));
		} catch (error) {
			atomicWriteFile(path, state.raw);
			throw error;
		}
		this.cleanup(state.rootPath);
	}

	private cleanup(path: string) {
		try {
			rmSync(path, { recursive: true, force: true });
		} catch (error) {
			this.logger.warn("Cannot remove retired marketplace plugin files", error);
		}
	}
}
