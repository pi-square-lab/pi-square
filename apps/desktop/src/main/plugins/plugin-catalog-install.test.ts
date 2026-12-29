import fs, { mkdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PluginManifest } from "../../preload/api-types/plugins.js";

const testPaths = vi.hoisted(() => {
	const root = `${process.cwd()}/.tmp-plugin-catalog-install-${process.pid}`;
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
const sendToRenderer = vi.hoisted(() => vi.fn());

vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => testPaths.home }));
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => testPaths.resources },
	webContents: {
		getAllWebContents: () => [{ isDestroyed: () => false, send: sendToRenderer }],
	},
}));
vi.mock("../abilities/ability-ledger.js", () => ({
	recordAbilityInstall: vi.fn(),
	removeAbilityLedgerEntry: vi.fn(),
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { recordAbilityInstall } from "../abilities/ability-ledger.js";
import {
	applyPluginSetup,
	grantPluginPermissions,
	installPluginFromArchive,
	installPluginFromPath,
	installPluginFromUrl,
	listPlugins,
	revokePluginPermissions,
} from "./plugin-catalog.js";
import { createDesktopPluginPackageOpenService } from "./plugin-package-open.js";

const PLUGIN_ID = "install-activation-demo";
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");

function manifest(version: string, overrides: Partial<PluginManifest> = {}): PluginManifest {
	return {
		id: PLUGIN_ID,
		name: `Demo ${version}`,
		version,
		pluginApiVersion: "^2.0.0",
		entry: "dist/mf-manifest.json",
		moduleFederation: { remoteName: "install_activation_demo", expose: "./plugin" },
		...overrides,
	};
}

/** 与用户手动安装的 zip 同构：根目录一个 plugin.json，外加打包产物。 */
function archive(version: string, overrides: Partial<PluginManifest> = {}): Buffer {
	const zip = new AdmZip();
	zip.addFile("plugin.json", Buffer.from(JSON.stringify(manifest(version, overrides))));
	zip.addFile("dist/mf-manifest.json", Buffer.from(JSON.stringify({ version })));
	return zip.toBuffer();
}
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: testPaths.resources });
	await rm(testPaths.root, { recursive: true, force: true });
	await mkdir(join(testPaths.resources, "system-plugins"), { recursive: true });
	await mkdir(testPaths.home, { recursive: true });
});

beforeEach(() => {
	sendToRenderer.mockClear();
});

afterAll(async () => {
	await rm(testPaths.root, { recursive: true, force: true });
	if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
	else Reflect.deleteProperty(process, "resourcesPath");
});

it("同名归档、路径和 URL 在 I/O 前拒绝，旧文件关联及伪造授权无效", async () => {
	const id = "pi-square-actions";
	const bytes = archive("9.0.0", { id });
	const fake = join(testPaths.home, "plugins", `${id}.pisquarepkg`);
	const requests: string[] = [];
	vi.stubGlobal("fetch", async (url: unknown) => {
		requests.push(String(url));
		throw new Error("Unexpected plugin download");
	});
	const read = vi.spyOn(fs, "readFile"),
		stat = vi.spyOn(fs, "stat");
	syncBuiltinESMExports();
	try {
		const service = createDesktopPluginPackageOpenService();
		expect(service.enqueueFromArgv(["pi-square", fake])).toBe(false);
		service.markReady();
		expect(service.enqueue(fake)).toBe(false);
		await expect(
			installPluginFromArchive(bytes, { enable: true, expectedId: id, source: "archive" }),
		).rejects.toThrow(/bundled/);
		await expect(installPluginFromPath(fake)).rejects.toThrow(/bundled/);
		await expect(installPluginFromUrl("https://invalid.example/plugin")).rejects.toThrow(/bundled/);
		expect(() => grantPluginPermissions(id, ["agent.tools.control"])).toThrow(/bundled/);
		expect(() => revokePluginPermissions(id, [])).toThrow(/bundled/);
		expect(() => applyPluginSetup(id, { enabled: true, grantedCommands: [], grantedPermissions: [] })).toThrow(
			/bundled/,
		);
		expect(read.mock.calls.some(([file]) => file === fake)).toBe(false);
		expect(stat.mock.calls.some(([file]) => file === fake)).toBe(false);
		expect(requests).toEqual([]);
		expect(recordAbilityInstall).not.toHaveBeenCalled();
		expect(sendToRenderer).not.toHaveBeenCalled();
		expect(listPlugins()).toEqual([]);
	} finally {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	}
});
