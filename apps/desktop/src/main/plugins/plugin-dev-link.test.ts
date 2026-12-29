import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { InstalledPlugin, PluginManifest } from "../../preload/api-types/plugins.js";
import { writeBundledPluginIndex } from "./bundled-plugin-index.js";
import { discoverSystemPlugins, listPlugins, resolvePluginFilePath } from "./plugin-catalog.js";
import { startPluginDevWatch } from "./plugin-dev-watch.js";

const testPaths = vi.hoisted(() => {
	const root = `${process.cwd()}/.tmp-plugin-dev-link-${process.pid}`;
	return {
		root,
		home: `${root}/home`,
		resources: `${root}/resources`,
	};
});

vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => testPaths.home }));
vi.mock("electron", () => ({
	app: { isPackaged: false, getAppPath: () => join(testPaths.resources, "dist", "main") },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const SYSTEM_PLUGIN_ID = "system-dev-test";
const ARCHIVE_PLUGIN_ID = "archive-dev-test";
const REMOTE_PLUGIN_ID = "remote-dev-test";
const EPHEMERAL_PLUGIN_ID = "ephemeral-dev-test";
function createManifest(id: string, name: string): PluginManifest {
	return {
		id,
		name,
		version: "1.0.0",
		pluginApiVersion: "^2.0.0",
		entry: "dist/mf-manifest.json",
		moduleFederation: { remoteName: id.replaceAll("-", "_"), expose: "./plugin" },
		permissions: ["ui.slot.global", "agent.tools.register", "agent.command.run"],
		commands: [`${id}.run`],
	};
}

function createInstalledPlugin(id: string, source: "archive" | "remote"): InstalledPlugin {
	return {
		id,
		name: id,
		version: "1.0.0",
		activeVersion: "1.0.0",
		pluginApiVersion: "^2.0.0",
		entryUrl: `pi-square-plugin://${id}/versions/1.0.0/dist/mf-manifest.json`,
		moduleFederation: { remoteName: id.replaceAll("-", "_"), expose: "./plugin" },
		styleUrls: [],
		permissions: ["ui.slot.global"],
		grantedPermissions: ["ui.slot.global"],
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
		source,
		trustLevel: source === "remote" ? "community" : "local",
		rootPath: join(testPaths.home, "plugins", id, "versions", "1.0.0"),
	};
}

async function writePluginProject(directory: string, manifest: PluginManifest): Promise<void> {
	await mkdir(join(directory, "dist"), { recursive: true });
	await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
	await writeFile(join(directory, "dist", "mf-manifest.json"), "{}");
}
const directory = join(testPaths.resources, ".artifacts", "system-plugins");
beforeAll(async () => {
	await rm(testPaths.root, { recursive: true, force: true });
	await mkdir(testPaths.home, { recursive: true });
	await writePluginProject(join(directory, SYSTEM_PLUGIN_ID), createManifest(SYSTEM_PLUGIN_ID, "System installed"));
	await writeFile(
		join(testPaths.home, "plugins-manifest.json"),
		JSON.stringify({
			[ARCHIVE_PLUGIN_ID]: createInstalledPlugin(ARCHIVE_PLUGIN_ID, "archive"),
			[REMOTE_PLUGIN_ID]: createInstalledPlugin(REMOTE_PLUGIN_ID, "remote"),
		}),
	);
	for (const [id, name] of [
		[SYSTEM_PLUGIN_ID, "System development"],
		[ARCHIVE_PLUGIN_ID, "Archive development"],
		[REMOTE_PLUGIN_ID, "Remote development"],
	] as const) {
		await writePluginProject(join(testPaths.root, "projects", id), createManifest(id, name));
	}
	writeBundledPluginIndex(directory, [SYSTEM_PLUGIN_ID]);
	discoverSystemPlugins(true);
});

afterAll(async () => {
	await rm(testPaths.root, { recursive: true, force: true });
});
it("开发启动只加载 staging，用户同名开发链接和未安装工程均不能覆盖", async () => {
	for (const id of [SYSTEM_PLUGIN_ID, ARCHIVE_PLUGIN_ID, REMOTE_PLUGIN_ID, EPHEMERAL_PLUGIN_ID])
		await expect(startPluginDevWatch(id, join(testPaths.root, "projects", id))).rejects.toThrow(/bundled/);
	expect(listPlugins()).toMatchObject([
		{
			id: SYSTEM_PLUGIN_ID,
			name: "System installed",
			source: "system",
			trustLevel: "official",
			rootPath: join(directory, SYSTEM_PLUGIN_ID),
		},
	]);
	expect(listPlugins()[0]).not.toHaveProperty("devWatch");
	expect(resolvePluginFilePath(SYSTEM_PLUGIN_ID, "dist/mf-manifest.json")).toBe(
		join(directory, SYSTEM_PLUGIN_ID, "dist/mf-manifest.json"),
	);
});
