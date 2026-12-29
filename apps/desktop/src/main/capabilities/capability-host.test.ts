import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CAPABILITY_ERROR_CODES } from "@pi-square-lab/capability-sdk";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PluginManifest } from "../../preload/api-types/plugins.js";
import {
	DEFAULT_MARKETPLACE_SOURCE_ID,
	OFFICIAL_MARKETPLACE_REF,
	OFFICIAL_MARKETPLACE_REPOSITORY,
} from "../../shared/official-marketplace.js";
import { writeBundledPluginIndex } from "../plugins/bundled-plugin-index.js";
import {
	applyPluginSetup,
	discoverSystemPlugins,
	installMarketplacePlugin,
	setPluginEnabled,
	uninstallPlugin,
} from "../plugins/plugin-catalog.js";
import { getDesktopCapabilityHost } from "./capability-host.js";

const fixture = vi.hoisted(() => {
	const root = `${import.meta.dirname}/.plugin-sessions-${crypto.randomUUID()}`;
	const values = new Map<string, string>();
	const browserSessions = new Map<string, string>();
	return {
		root,
		home: `${root}/home`,
		resources: `${root}/resources`,
		vault: {
			isAvailable: () => true,
			get: (ref: unknown) => values.get(JSON.stringify(ref)),
			put: (ref: unknown, value: string) => values.set(JSON.stringify(ref), value),
			remove: (ref: unknown) => values.delete(JSON.stringify(ref)),
		},
		browserSessions,
		async closeReleasedSessions(pluginId: string, sessionIds: string[]) {
			for (const id of sessionIds) if (browserSessions.get(id) === pluginId) browserSessions.delete(id);
		},
	};
});
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => fixture.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => fixture.home }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => fixture.vault }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));
vi.mock("../browser-automation/index.js", () => ({
	getBrowserAutomationService: () => ({ closeReleasedSessions: fixture.closeReleasedSessions }),
}));
// 只在能力执行边界提供内存会话，避免初始化桌面服务或访问真实用户数据。
vi.mock("@pi-square/capability-runtime", async (importOriginal) => {
	const { RecordingAccessFactory } = await import("./integrations/plugin/test/helpers/recording-access-factory.js");
	return { ...(await importOriginal<object>()), CapabilityAccessController: RecordingAccessFactory };
});
vi.mock("./domain-providers.js", () => ({ registerDesktopDomainProviders: () => ({ dispose: vi.fn() }) }));
vi.mock("./foundation-providers.js", () => ({ registerDesktopFoundationProviders: () => ({ dispose: vi.fn() }) }));

const originalResources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const id = "browser";
const manifest: PluginManifest = {
	id,
	name: "Browser",
	version: "1.0.0",
	pluginApiVersion: "^2.0.0",
	entry: "dist/mf-manifest.json",
	moduleFederation: { remoteName: "browser", expose: "./plugin" },
	permissions: ["browser.read", "fs.read"],
	browser: { allowedHosts: ["example.com"] },
};

beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: fixture.resources });
	const system = join(fixture.resources, "system-plugins");
	await mkdir(fixture.home, { recursive: true });
	await mkdir(join(system, id, "dist"), { recursive: true });
	await writeFile(join(system, id, "plugin.json"), JSON.stringify(manifest));
	await writeFile(join(system, id, manifest.entry), "bundled");
	writeBundledPluginIndex(system, [id]);
});

afterAll(async () => {
	getDesktopCapabilityHost().dispose();
	if (originalResources) Object.defineProperty(process, "resourcesPath", originalResources);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(fixture.root, { recursive: true, force: true });
});

function install(version: string) {
	const archive = new AdmZip();
	archive.addFile("plugin.json", Buffer.from(JSON.stringify({ ...manifest, version })));
	archive.addFile(manifest.entry, Buffer.from(`marketplace-${version}`));
	const bytes = archive.toBuffer();
	return installMarketplacePlugin(bytes, {
		id,
		version,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		pluginApiVersion: manifest.pluginApiVersion,
		permissions: manifest.permissions ?? [],
		commands: [],
		origin: {
			kind: "github-marketplace",
			sourceId: DEFAULT_MARKETPLACE_SOURCE_ID,
			repository: OFFICIAL_MARKETPLACE_REPOSITORY,
			ref: OFFICIAL_MARKETPLACE_REF,
			marketplace: "pi-square-marketplace",
			marketplaceVersion: version,
		},
	});
}

it("随包覆盖、禁用、升级和卸载时撤销旧代的全部会话，市场版只获显式授权", async () => {
	const adapter = getDesktopCapabilityHost().adapters.plugin;
	const denied = expect.objectContaining({ code: CAPABILITY_ERROR_CODES.ACCESS_DENIED });
	const revoked = expect.objectContaining({ code: CAPABILITY_ERROR_CODES.SESSION_REVOKED });
	const open = (entryUrl: string) => adapter.openSession(id, "renderer", entryUrl);
	const approve = () =>
		applyPluginSetup(id, { enabled: true, grantedPermissions: ["browser.read"], grantedCommands: [] });
	const [bundled] = discoverSystemPlugins(true);
	const original = open(bundled.entryUrl);
	const overlap = open(bundled.entryUrl);
	adapter.assertOfficialSession(original);
	const browser = await adapter.createBrowserSession(original, {});
	fixture.browserSessions.set(browser.id, id);
	const handle = adapter.session(original, {}).access;
	const first = await install(manifest.version);
	expect(() => adapter.pluginIdForSession(original)).toThrowError(revoked);
	expect(() => adapter.pluginIdForSession(overlap)).toThrowError(revoked);
	expect(handle.isRevoked()).toBe(true);
	expect(fixture.browserSessions.has(browser.id)).toBe(false);
	expect(() => open(first.entryUrl)).toThrowError(denied);
	approve();
	expect(() => open(bundled.entryUrl)).toThrowError(denied);
	const managed = open(first.entryUrl);
	expect(adapter.pluginIdForSession(managed, { permission: "browser.read" })).toBe(id);
	await expect(adapter.getBrowserRuntimeStatus(managed)).resolves.toMatchObject({ phase: "ready" });
	expect(() => adapter.pluginIdForSession(managed, { permission: "fs.read" })).toThrowError(denied);
	expect(() => adapter.assertOfficialSession(managed)).toThrowError(denied);
	setPluginEnabled(id, false);
	setPluginEnabled(id, true);
	expect(() => adapter.pluginIdForSession(managed)).toThrowError(revoked);
	const resumed = open(first.entryUrl);
	const second = await install("1.1.0");
	approve();
	expect(() => adapter.pluginIdForSession(resumed)).toThrowError(revoked);
	expect(() => open(first.entryUrl)).toThrowError(denied);
	const upgraded = open(second.entryUrl);
	uninstallPlugin(id);
	expect(() => adapter.assertOfficialSession(upgraded)).toThrowError(revoked);
	expect(() => open(second.entryUrl)).toThrowError(denied);
	expect(() => adapter.openSession(id, "renderer")).toThrowError(denied);
	adapter.assertOfficialSession(open(bundled.entryUrl));
});
