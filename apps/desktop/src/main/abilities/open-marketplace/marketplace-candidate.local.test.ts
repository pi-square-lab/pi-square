import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { version as appVersion } from "../../../../package.json";
import { OFFICIAL_MARKETPLACE_REPOSITORY } from "../../../shared/official-marketplace";
import { writeBundledPluginIndex } from "../../plugins/bundled-plugin-index";
import {
	applyPluginSetup,
	discoverSystemPlugins,
	listPlugins,
	pluginSystemCatalog,
	uninstallPlugin,
} from "../../plugins/plugin-catalog";
import { readAbilityLedger } from "../ability-ledger";
import { parseMarketplaceManifest } from "./marketplace-schema";
import { OpenMarketplaceService } from "./open-marketplace-service";

const paths = vi.hoisted(() => {
	const root = `${import.meta.dirname}/.candidate-${crypto.randomUUID()}`;
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => paths.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => paths.home }));
vi.mock("../../credentials/desktop-credential-vault.js", () => {
	const values = new Map<string, string>();
	const vault = {
		isAvailable: () => true,
		get: (ref: unknown) => values.get(JSON.stringify(ref)),
		put: (ref: unknown, value: string) => values.set(JSON.stringify(ref), value),
		remove: (ref: unknown) => values.delete(JSON.stringify(ref)),
	};
	return { getDesktopCredentialVault: () => vault };
});
vi.mock("../../skills/skill-service.js", () => ({
	getSkillBaseDir: vi.fn(),
	readSkillsManifest: vi.fn(),
	recordSkillResourceEvent: vi.fn(),
	writeSkillsManifest: vi.fn(),
}));
vi.mock("../../logger", () => ({
	getAppLogger: () => ({ debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));

const candidate = process.env.PI_SQUARE_MARKETPLACE_CANDIDATE_ROOT;
const artifacts = process.env.PI_SQUARE_MARKETPLACE_CANDIDATE_ARTIFACTS;
const resources = join(paths.resources, "system-plugins");
const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const repository = OFFICIAL_MARKETPLACE_REPOSITORY;
const manifestUrl = `${repository}/raw/refs/heads/gh-pages/.pi-square/marketplace.json`;
const response = (bytes: Buffer) => new Response(new Uint8Array(bytes), { status: 200 });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await mkdir(paths.home, { recursive: true });
	await mkdir(resources, { recursive: true });
});
afterAll(async () => {
	vi.unstubAllGlobals();
	if (original) Object.defineProperty(process, "resourcesPath", original);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(paths.root, { recursive: true, force: true });
});

function catalogArchive(manifest: unknown) {
	const zip = new AdmZip();
	zip.addFile("market-gh-pages/.pi-square/marketplace.json", Buffer.from(JSON.stringify(manifest)));
	zip.addFile(
		"market-gh-pages/abilities/plugins/git/ability.json",
		Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				type: "plugin",
				slug: "git",
				version: "1.0.0",
			}),
		),
	);
	return zip.toBuffer();
}

it("通过官方来源安装、核对真实台账，拒绝篡改和跨仓制品，升级清空授权，卸载恢复随包版", async () => {
	const entry = "dist/mf-manifest.json";
	const base = {
		id: "git",
		version: "1.0.0",
		name: "Git",
		pluginApiVersion: "^2.0.0",
		entry,
		moduleFederation: { remoteName: "git", expose: "./plugin" },
		permissions: ["agent.command.run"],
		commands: ["git"],
	};
	await mkdir(join(resources, "git/dist"), { recursive: true });
	await writeFile(join(resources, "git/plugin.json"), JSON.stringify(base));
	await writeFile(join(resources, "git", entry), "bundled");
	writeBundledPluginIndex(resources, ["git"]);
	discoverSystemPlugins(true);
	function release(version: string) {
		const zip = new AdmZip();
		zip.addFile("plugin.json", Buffer.from(JSON.stringify({ ...base, version })));
		zip.addFile(entry, Buffer.from(version));
		const bytes = zip.toBuffer();
		const artifact = {
			url: `${repository}/releases/download/git-v${version}/git-${version}.pisquarepkg`,
			sha256: hash(bytes),
		};
		const row = {
			version,
			minAppVersion: appVersion,
			pluginApiVersion: base.pluginApiVersion,
			permissions: base.permissions,
			commands: base.commands,
			artifact,
		};
		const manifest = {
			schemaVersion: 3,
			name: "pi-square-marketplace",
			repository,
			marketplaceVersion: version,
			minAppVersion: appVersion,
			abilities: [
				{
					type: "plugin",
					slug: "git",
					name: "Git",
					version,
					source: { path: "abilities/plugins/git" },
					releases: [row],
				},
			],
		};
		return { manifest, artifact, bytes };
	}
	let remote = release(base.version);
	const service = new OpenMarketplaceService({
		appVersion,
		rootDir: join(paths.root, "cache"),
		repository,
		fetchArchive: async (url) => {
			expect(url).toBe(`${repository}/archive/refs/heads/gh-pages.zip`);
			return response(catalogArchive(remote.manifest));
		},
		fetchManifest: async (url) => {
			expect(url).toBe(manifestUrl);
			return Response.json(remote.manifest);
		},
	});
	const downloads: string[] = [];
	const download = vi.fn(async (url: URL) => {
		downloads.push(url.href);
		expect(url.href).toEqual(remote.artifact.url);
		return response(remote.bytes);
	});
	vi.stubGlobal("fetch", download);
	expect((await service.refresh()).abilities[0]).toMatchObject({ slug: "git", version: base.version });
	remote.artifact.url = "https://example.org/git.pisquarepkg";
	await expect(service.install("plugin", "git")).rejects.toThrow(/Only bundled/);
	expect(downloads).toEqual([]);
	expect(listPlugins()[0]?.source).toBe("system");
	remote = release(base.version);
	await service.install("plugin", "git");
	expect(readAbilityLedger()["plugin:git"]).toMatchObject({
		version: base.version,
		origin: { repository, sourceId: "pi-square-official", ref: "gh-pages" },
	});
	expect(listPlugins()[0]).toMatchObject({
		enabled: false,
		grantedPermissions: [],
		grantedCommandNames: [],
		source: "remote",
	});
	applyPluginSetup("git", { enabled: true, grantedPermissions: ["agent.command.run"], grantedCommands: ["git"] });
	expect(pluginSystemCatalog.readResource("git", `versions/1.0.0/${entry}`).bytes.toString()).toBe("1.0.0");
	remote = release("1.1.0");
	remote.bytes = Buffer.from("tampered");
	await expect(service.install("plugin", "git")).rejects.toThrow(/SHA-256/);
	expect(listPlugins()[0]).toMatchObject({ enabled: true, activeVersion: "1.0.0" });
	remote = release("1.1.0");
	await service.install("plugin", "git");
	expect(discoverSystemPlugins(true)[0]).toMatchObject({
		activeVersion: "1.1.0",
		enabled: false,
		grantedPermissions: [],
		grantedCommandNames: [],
	});
	expect(readAbilityLedger()["plugin:git"]?.version).toBe("1.1.0");
	let finishDownload!: (response: Response) => void;
	const started = new Promise<void>((resolveStarted) => {
		download.mockImplementationOnce(
			() =>
				new Promise<Response>((resolveDownload) => {
					finishDownload = resolveDownload;
					resolveStarted();
				}),
		);
	});
	remote = release("1.2.0");
	const update = service.install("plugin", "git");
	await started;
	uninstallPlugin("git");
	finishDownload(response(remote.bytes));
	await expect(update).rejects.toThrow(/Concurrent marketplace plugin change/);
	expect(readAbilityLedger()["plugin:git"]).toBeUndefined();
	expect(pluginSystemCatalog.readResource("git", entry).bytes.toString()).toBe("bundled");
});

it.skipIf(!candidate)(
	"核验整个独立市场与实际生产随包清单，逐包安装、启用、读入口、卸载",
	async () => {
		if (!candidate || !artifacts) throw new Error("Missing marketplace candidate or artifacts directory");
		const staging = resolve(import.meta.dirname, "../../../../.artifacts");
		await cp(join(staging, "system-plugins"), resources, { recursive: true });
		await cp(join(staging, "system-plugins.index.json"), join(paths.resources, "system-plugins.index.json"));
		const manifest = parseMarketplaceManifest(
			JSON.parse(readFileSync(join(candidate, ".pi-square/marketplace.json"), "utf8")),
		);
		const archive = new AdmZip();
		archive.addLocalFolder(candidate, "market-gh-pages");
		const bytes = archive.toBuffer();
		const options = {
			repository,
			appVersion,
			rootDir: join(paths.root, "market"),
			fetchArchive: async () => response(bytes),
			fetchManifest: async () => Response.json(manifest),
		};
		const old = await new OpenMarketplaceService({ ...options, appVersion: "0.0.0" }).refresh();
		expect(old).toMatchObject({ error: "app-outdated", requiredAppVersion: manifest.minAppVersion, abilities: [] });
		const service = new OpenMarketplaceService(options);
		const snapshot = await service.refresh();
		expect(snapshot.error).toBeUndefined();
		const bundled = discoverSystemPlugins(true);
		expect(bundled.length).toBeGreaterThan(0);
		expect(snapshot.abilities.map((item) => item.slug).sort()).toEqual(bundled.map((item) => item.id).sort());
		expect(readdirSync(artifacts).sort()).toEqual(
			snapshot.abilities.map((a) => `${a.slug}-${a.version}.pisquarepkg`).sort(),
		);
		vi.stubGlobal("fetch", async (url: URL) =>
			response(readFileSync(join(artifacts, url.pathname.split("/").at(-1)!))),
		);
		for (const base of bundled) {
			const row = snapshot.abilities.find((a) => a.slug === base.id)!;
			if (["pi-square-actions", "pi-square-ui-design", "image-gen"].includes(base.id)) {
				await expect(service.install("plugin", base.id)).rejects.toThrow(/Only bundled/);
				continue;
			}
			await service.install("plugin", base.id);
			const installed = listPlugins().find((p) => p.id === base.id)!;
			expect(installed).toMatchObject({
				source: "remote",
				activeVersion: row.version,
				enabled: false,
				grantedPermissions: [],
				grantedCommandNames: [],
				marketplaceOrigin: row.origin,
			});
			const active = applyPluginSetup(base.id, {
				enabled: true,
				grantedPermissions: installed.permissions,
				grantedCommands: installed.declaredCommands,
			});
			const entry = new URL(active.entryUrl).pathname.slice(1);
			expect(JSON.parse(pluginSystemCatalog.readResource(base.id, entry).bytes.toString())).toHaveProperty(
				"exposes",
			);
			uninstallPlugin(base.id);
			expect(listPlugins().find((p) => p.id === base.id)).toMatchObject({ source: "system", version: base.version });
		}
		expect(readAbilityLedger()).toEqual({});
	},
	120_000,
);
