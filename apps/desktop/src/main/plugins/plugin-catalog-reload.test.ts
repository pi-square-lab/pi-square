import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type {
	InstalledPlugin,
	PluginManifest,
	PluginServiceProviderManifest,
} from "../../preload/api-types/plugins.js";

const testPaths = vi.hoisted(() => {
	const root = `${process.cwd()}/.tmp-plugin-catalog-reload-${process.pid}`;
	return {
		root,
		home: `${root}/home`,
		resources: `${root}/resources`,
	};
});

vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => testPaths.home }));
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => testPaths.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("../abilities/ability-ledger.js", () => ({
	recordAbilityInstall: vi.fn(),
	removeAbilityLedgerEntry: vi.fn(),
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { writeBundledPluginIndex } from "./bundled-plugin-index.js";
import { discoverSystemPlugins, listPlugins, reloadPlugin } from "./plugin-catalog.js";

const PLUGIN_ID = "reload-service-test";
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const previousService: PluginServiceProviderManifest = {
	id: "bridge",
	runtime: {
		version: "1.0.0",
		platforms: {
			"win32-x64": {
				executable: "bridge.exe",
				artifacts: [{ sha256: "a".repeat(64), archive: "file", destination: "bridge.exe" }],
			},
		},
	},
	process: { args: ["--port=:${" + "PI_SQUARE_SERVICE_PORT}"] },
	health: { path: "/health" },
};
const updatedService: PluginServiceProviderManifest = {
	...previousService,
	process: { args: ["--headless=false", "--port=:${" + "PI_SQUARE_SERVICE_PORT}"] },
};

function createInstalledPlugin(): InstalledPlugin {
	return {
		id: PLUGIN_ID,
		name: "Reload service test",
		version: "2.0.0",
		activeVersion: "1.0.0",
		pendingVersion: "2.0.0",
		pluginApiVersion: "^2.0.0",
		entryUrl: `pi-square-plugin://${PLUGIN_ID}/versions/1.0.0/dist/mf-manifest.json?v=1.0.0`,
		moduleFederation: { remoteName: "reload_service_test", expose: "./plugin" },
		serviceProviders: [previousService],
		styleUrls: [],
		permissions: [],
		grantedPermissions: [],
		allowedNetworkHosts: [],
		allowedBrowserHosts: [],
		declaredCommands: [],
		grantedCommandNames: [],
		defaultLocale: "zh",
		locales: {},
		enabled: true,
		required: false,
		installedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		source: "archive",
		trustLevel: "local",
		rootPath: join(testPaths.home, "plugins", PLUGIN_ID, "versions", "1.0.0"),
	};
}

function createUpdatedManifest(): PluginManifest {
	return {
		id: PLUGIN_ID,
		name: "Reload service test",
		version: "2.0.0",
		pluginApiVersion: "^2.0.0",
		entry: "dist/mf-manifest.json",
		moduleFederation: { remoteName: "reload_service_test", expose: "./plugin" },
		providers: { services: [updatedService] },
	};
}

beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: testPaths.resources });
	await rm(testPaths.root, { recursive: true, force: true });
	await mkdir(join(testPaths.resources, "system-plugins"), { recursive: true });
	await mkdir(join(testPaths.home, "plugins", PLUGIN_ID, "versions", "2.0.0", "dist"), {
		recursive: true,
	});
	await writeFile(
		join(testPaths.home, "plugins-manifest.json"),
		JSON.stringify({ [PLUGIN_ID]: createInstalledPlugin() }),
	);
	await writeFile(
		join(testPaths.home, "plugins", PLUGIN_ID, "versions", "2.0.0", "plugin.json"),
		JSON.stringify(createUpdatedManifest()),
	);
});

afterAll(async () => {
	await rm(testPaths.root, { recursive: true, force: true });
	if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
	else Reflect.deleteProperty(process, "resourcesPath");
});

it("不采纳本地登记的服务定义，重载仍只认随包资源", async () => {
	const registry = join(testPaths.home, "plugins-manifest.json");
	const before = await readFile(registry);
	expect(() => reloadPlugin(PLUGIN_ID)).toThrow();
	expect(listPlugins()).toEqual([]);
	const directory = join(testPaths.resources, "system-plugins");
	const root = join(directory, PLUGIN_ID);
	await mkdir(join(root, "dist"), { recursive: true });
	const manifest = createUpdatedManifest();
	await writeFile(join(root, "plugin.json"), JSON.stringify(manifest));
	await writeFile(join(root, manifest.entry), "{}");
	writeBundledPluginIndex(directory, [PLUGIN_ID]);
	expect(discoverSystemPlugins(true)).toMatchObject([{ id: PLUGIN_ID, source: "system" }]);
	expect(reloadPlugin(PLUGIN_ID).serviceProviders).toEqual([updatedService]);
	await writeFile(
		join(root, "plugin.json"),
		JSON.stringify({ ...manifest, providers: { services: [previousService] } }),
	);
	expect(() => reloadPlugin(PLUGIN_ID)).toThrow(/Unverified/);
	expect(listPlugins()).toEqual([]);
	expect(await readFile(registry)).toEqual(before);
});
