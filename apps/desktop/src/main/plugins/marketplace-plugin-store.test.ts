import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PluginManifest } from "../../preload/api-types/plugins.js";
import { readAbilityLedger, recordAbilityInstall } from "../abilities/ability-ledger.js";
import { writeBundledPluginIndex } from "./bundled-plugin-index.js";
import { spawnCrossPlatformCommand } from "./command-launcher.js";
import { runPluginCommand } from "./command-runner.js";
import { spawnPluginCommand } from "./command-spawner.js";
import type { MarketplacePluginExpectation } from "./marketplace-plugin-store.js";
import * as catalog from "./plugin-catalog.js";
import { PluginLifecycleService } from "./plugin-lifecycle-service.js";
import { requireBundledCommand } from "./plugin-permission-policy.js";
import { registerPluginProtocols } from "./plugin-protocol.js";

const paths = vi.hoisted(() => {
	const root = `${import.meta.dirname}/.marketplace-install-${crypto.randomUUID()}`;
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
const protocols = vi.hoisted(() => new Map<string, (request: { url: string }) => Promise<Response>>());
const vault = vi.hoisted(() => {
	const values = new Map<string, string>();
	return {
		values,
		isAvailable: vi.fn(() => true),
		get: (ref: unknown) => values.get(JSON.stringify(ref)),
		put: vi.fn((ref: unknown, value: string) => values.set(JSON.stringify(ref), value)),
		remove: vi.fn((ref: unknown) => values.delete(JSON.stringify(ref))),
	};
});
vi.mock("electron", () => ({
	protocol: {
		handle: (name: string, handler: (request: { url: string }) => Promise<Response>) => protocols.set(name, handler),
	},
	app: { isPackaged: true, getAppPath: () => paths.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => paths.home }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => vault }));
vi.mock("../runtimes/manager.js", () => ({ getRuntimeManager: () => ({ shouldBlockGitCommand: () => false }) }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../ssh/ssh-runtime.js", () => ({ getSshConnection: vi.fn() }));
vi.mock("../ssh/port-forward-service.js", () => ({ getSshPortForwardService: vi.fn() }));
vi.mock("../ssh/git-ssh-operation.js", () => ({ gitNetworkOperation: () => undefined }));
vi.mock("./command-launcher.js", () => ({
	spawnCrossPlatformCommand: vi.fn(() => {
		throw new Error("Unexpected physical launch");
	}),
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));

const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const system = join(paths.resources, "system-plugins");
const id = "git";
const entry = "dist/mf-manifest.json";
const receipt = join(paths.home, "marketplace-plugins", id, "current.json");
const asset = (url: string) => protocols.get("pi-square-plugin")!({ url });
function manifest(version: string, pluginId = id): PluginManifest {
	return {
		id: pluginId,
		name: "Git",
		version,
		entry,
		pluginApiVersion: "^2.0.0",
		moduleFederation: { remoteName: "git", expose: "./plugin" },
		permissions: ["agent.command.run", "agent.command.spawn", "agent.tools.register", "agent.toolHandler.execute"],
		commands: ["git"],
	};
}
function release(version = "1.0.0", customize?: (zip: AdmZip) => void) {
	const plugin = manifest(version);
	const zip = new AdmZip();
	zip.addFile("plugin.json", Buffer.from(JSON.stringify(plugin)));
	zip.addFile(entry, Buffer.from(`marketplace-${version}`));
	customize?.(zip);
	const buffer = zip.toBuffer();
	const expected: MarketplacePluginExpectation = {
		id,
		version,
		sha256: createHash("sha256").update(buffer).digest("hex"),
		permissions: plugin.permissions ?? [],
		commands: ["git"],
		pluginApiVersion: plugin.pluginApiVersion,
		origin: {
			kind: "github-marketplace",
			sourceId: "pi-square-official",
			marketplace: "pi-square-marketplace",
			marketplaceVersion: "1",
			repository: "https://github.com/pi-square-lab/pi-square-marketplace",
			ref: "gh-pages",
		},
	};
	return { buffer, expected };
}
function install(version?: string) {
	const { buffer, expected } = release(version);
	return catalog.installMarketplacePlugin(buffer, expected);
}
const current = () => catalog.listPlugins().find((plugin) => plugin.id === id);
const setup = () =>
	catalog.applyPluginSetup(id, { enabled: true, grantedPermissions: ["agent.command.run"], grantedCommands: ["git"] });

beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	registerPluginProtocols();
});
beforeEach(async () => {
	await rm(paths.root, { recursive: true, force: true });
	vault.values.clear();
	await mkdir(paths.home, { recursive: true });
	for (const name of [id, catalog.CORE_ACTION_PLUGIN_ID]) {
		const root = join(system, name);
		await mkdir(join(root, "dist"), { recursive: true });
		await writeFile(join(root, "plugin.json"), JSON.stringify(manifest("1.0.0", name)));
		await writeFile(join(root, entry), "bundled");
	}
	writeBundledPluginIndex(system, [id, catalog.CORE_ACTION_PLUGIN_ID]);
	catalog.discoverSystemPlugins(true);
});
afterAll(async () => {
	if (original) Object.defineProperty(process, "resourcesPath", original);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(paths.root, { recursive: true, force: true });
});

it("同版本安装隔离随包授权，显式授权生效，升级重新确认，卸载恢复原随包设置", async () => {
	const bundled = catalog.revokePluginCommands(id, ["git"]);
	catalog.setPluginSecret(id, "test", "bundled-fixture");
	const captured = catalog.capturePluginEffectPermissions(id);
	const { buffer, expected } = release();
	const first = await catalog.installMarketplacePlugin(buffer, expected);
	expect(first.marketplaceOrigin).toEqual(expected.origin);
	expect(first.entryUrl).not.toBe(bundled.entryUrl);
	expect(new URL(first.entryUrl).searchParams.get("reload")).toBeTruthy();
	expect(captured.plugin.grantedPermissions).toEqual([]);
	captured.release();
	expect(first).toMatchObject({
		source: "remote",
		trustLevel: "community",
		enabled: false,
		grantedPermissions: [],
		grantedCommandNames: [],
	});
	expect(catalog.isSystemPluginId(id)).toBe(false);
	expect(catalog.getPluginSecret(id, "test")).toBeUndefined();
	catalog.setPluginSecret(id, "test", "sample");
	expect((await asset(first.entryUrl)).status).toBe(404);
	expect(() => catalog.pluginAgentContributionService.beginLoad(id, "inactive")).toThrow();
	expect(() => catalog.grantPluginCommands(id, ["undeclared"])).toThrow(/Undeclared/);
	expect(() => catalog.grantPluginPermissions(id, ["capture.offscreen"])).toThrow(/Undeclared/);
	const noGrants = { grantedPermissions: [], grantedCommandNames: [] };
	expect(current()).toMatchObject(noGrants);
	for (const grant of [
		() => catalog.grantPluginPermissions(id, ["agent.command.run"]),
		() => catalog.grantPluginCommands(id, ["git"]),
	]) {
		vault.put.mockImplementationOnce(() => {
			throw new Error("vault write failed");
		});
		expect(grant).toThrow("vault write failed");
		expect(first).toMatchObject(noGrants);
		expect(current()).toMatchObject(noGrants);
	}
	expect(catalog.reloadPlugin(id)).toMatchObject(noGrants);
	const approved = setup();
	expect(await (await asset(approved.entryUrl)).text()).toBe("marketplace-1.0.0");
	expect((await asset(bundled.entryUrl)).status).toBe(404);
	expect(() => requireBundledCommand(approved, "git", "agent.command.run")).not.toThrow();
	expect(() => requireBundledCommand(structuredClone(approved), "git", "agent.command.run")).toThrow();
	const tampered = current()!;
	tampered.declaredCommands.push("other");
	tampered.grantedCommandNames.push("other");
	expect(() => requireBundledCommand(tampered, "other", "agent.command.run")).toThrow();
	catalog.revokePluginCommands(id, ["git"]);
	expect(() => requireBundledCommand(approved, "git", "agent.command.run")).toThrow();
	expect(() => requireBundledCommand(current()!, "git", "agent.command.run")).toThrow(/disabled/);
	catalog.grantPluginCommands(id, ["git"]);
	catalog.revokePluginPermissions(id, ["agent.command.run"]);
	expect(() => requireBundledCommand(current()!, "git", "agent.command.run")).toThrow(/denied/);
	catalog.grantPluginPermissions(id, ["agent.command.run", "agent.tools.register", "agent.toolHandler.execute"]);
	catalog.setPluginEnabled(id, false);
	expect((await asset(first.entryUrl)).status).toBe(404);
	catalog.setPluginEnabled(id, true);
	const active = catalog.reloadPlugin(id);
	expect(active.marketplaceOrigin).toEqual(expected.origin);
	expect(active.entryUrl).toBe(first.entryUrl);
	expect(() => requireBundledCommand(active, "git", "agent.command.run")).not.toThrow();
	catalog.pluginAgentContributionService.beginLoad(id, "generation-one");
	const update = release("1.1.0");
	update.expected.origin.marketplaceVersion = "2";
	const next = await catalog.installMarketplacePlugin(update.buffer, update.expected);
	expect(next.marketplaceOrigin).toEqual(update.expected.origin);
	expect(next).toMatchObject({
		installedAt: first.installedAt,
		version: "1.1.0",
		enabled: false,
		grantedPermissions: [],
		grantedCommandNames: [],
	});
	expect(catalog.getPluginSecret(id, "test")).toBeUndefined();
	expect(existsSync(first.rootPath)).toBe(false);
	setup();
	expect(() => catalog.pluginAgentContributionService.commitLoad(id, "generation-one")).toThrow(/stale/);
	expect((await asset(first.entryUrl)).status).toBe(404);
	expect(await (await asset(next.entryUrl)).text()).toBe("marketplace-1.1.0");
	recordAbilityInstall("plugin", id, next.version, { origin: next.marketplaceOrigin });
	expect(readAbilityLedger()[`plugin:${id}`]?.version).toBe(next.version);
	const retired = new Set<string>();
	const stop = catalog.onPluginRetired((pluginId) => retired.add(pluginId));
	try {
		catalog.uninstallPlugin(id);
	} finally {
		stop();
	}
	expect(retired).toEqual(new Set([id]));
	expect(current()).toMatchObject({ source: "system", version: "1.0.0", grantedCommandNames: [] });
	expect(current()?.marketplaceOrigin).toBeUndefined();
	expect(catalog.getPluginSecret(id, "test")).toBe("bundled-fixture");
	expect(await (await asset(bundled.entryUrl)).text()).toBe("bundled");
	expect(existsSync(next.rootPath)).toBe(false);
	expect(existsSync(receipt)).toBe(false);
	const ledger: unknown = JSON.parse(await readFile(join(paths.home, "abilities.json"), "utf8"));
	expect(ledger).not.toHaveProperty(["entries", `plugin:${id}`]);
	expect(() => catalog.uninstallPlugin(id)).toThrow();
});

it("卸载提交失败保留原工具和资源，重试成功只清理市场代次，不误清广播时恢复的随包版", async () => {
	await install();
	const active = catalog.applyPluginSetup(id, {
		enabled: true,
		grantedPermissions: ["agent.tools.register", "agent.toolHandler.execute"],
		grantedCommands: [],
	});
	const contributions = catalog.pluginAgentContributionService;
	const resources = new Set(["action", "spawn", "capture"]);
	const events: string[] = [];
	const lifecycle = new PluginLifecycleService(
		{ clear: () => resources.delete("action") },
		{
			listPlugins: catalog.listPlugins,
			onRetired: catalog.onPluginRetired,
			installFromArchive: catalog.installPluginFromArchive,
			installFromPath: catalog.installPluginFromPath,
			installFromUrl: catalog.installPluginFromUrl,
			uninstall: catalog.uninstallPlugin,
			setEnabled: catalog.setPluginEnabled,
			grantPermissions: catalog.grantPluginPermissions,
			revokePermissions: catalog.revokePluginPermissions,
			grantCommands: catalog.grantPluginCommands,
			revokeCommands: catalog.revokePluginCommands,
			reload: catalog.reloadPlugin,
			hardRevokeAgentHandlers: (...args) => contributions.hardRevokeHandlers(...args),
			stopSpawns: () => resources.delete("spawn"),
			destroyOffscreenSessions: () => resources.delete("capture"),
			stopDevWatch: vi.fn(),
			ensureCliProviders: vi.fn(),
			stopCliProviders: vi.fn(),
			stopServices: vi.fn(),
			refreshRuntime: vi.fn(),
			logInstallStarted: vi.fn(),
			logInstallFailed: vi.fn(),
			recordEvent: (event) => {
				if (event.type === "resource.lifecycle") events.push(event.operation);
			},
		},
	);
	contributions.beginLoad(id, "market");
	contributions.registerTool(id, {
		id: "lookup",
		name: "market_lookup",
		activationId: "market",
		handlerId: "lookup-handler",
		description: "Lookup",
		parameters: { type: "object" },
		scope_use: ["project"],
	});
	contributions.commitLoad(id, "market");
	const lease = contributions.bindAgentHandlersForTurn(contributions.buildRuntimeConfig());
	const before = await readFile(receipt);
	const rejection = () => contributions.readHandlerInvocationRejection("tool", id, "lookup-handler", "market");
	const stop = catalog.onPluginsChanged(() => {
		events.push(`broadcast:${current()?.source}:${resources.size}`);
		resources.add("action").add("spawn").add("capture");
	});
	try {
		expect(rejection()).toBeUndefined();
		vault.remove.mockImplementationOnce(() => {
			throw new Error("vault removal failed");
		});
		expect(() => lifecycle.uninstall(id)).toThrow("vault removal failed");
		expect(await readFile(receipt)).toEqual(before);
		expect(current()).toMatchObject({ enabled: true, entryUrl: active.entryUrl });
		expect.soft(rejection()).toBeUndefined();
		expect.soft(contributions.buildRuntimeConfig()?.toolContributions).toMatchObject([{ activationId: "market" }]);
		expect.soft([...resources]).toEqual(["action", "spawn", "capture"]);
		expect(events).toEqual([]);
		lifecycle.uninstall(id);
		expect(events).toEqual(["broadcast:system:0", "uninstalled"]);
		expect(rejection()).toMatch(/revoked/i);
		expect([...resources]).toEqual(["action", "spawn", "capture"]);
	} finally {
		stop();
		lifecycle.dispose();
		await lease.release();
		contributions.clear(id);
	}
});

it("同版本重装后只接受本次激活入口和联邦模块代次", async () => {
	const first = await install();
	setup();
	const oldEntry = new URL(first.entryUrl);
	const remote = (url: URL) => `pi-square-plugin://${id}${url.pathname}?reloadBust=${url.searchParams.get("reload")}`;
	expect((await asset(remote(oldEntry))).status).toBe(200);
	catalog.uninstallPlugin(id);
	await install();
	const next = setup();
	expect(next.entryUrl).not.toBe(first.entryUrl);
	expect((await asset(first.entryUrl)).status).toBe(404);
	expect((await asset(remote(oldEntry))).status).toBe(404);
	expect((await asset(remote(new URL(next.entryUrl)))).status).toBe(200);
	expect((await asset(next.entryUrl)).status).toBe(200);
});

it.each(["system", "remote"])("%s 插件命令准备中撤权再授权不复活旧请求", async (source) => {
	if (source === "remote") {
		await install();
		setup();
		catalog.grantPluginPermissions(id, ["agent.command.spawn"]);
	}
	const approved = current()!;
	catalog.discoverSystemPlugins(true);
	expect(() => requireBundledCommand(approved, "git", "agent.command.run")).not.toThrow();
	vi.mocked(spawnCrossPlatformCommand).mockClear();
	const running = runPluginCommand(id, "git", ["status"], undefined);
	const spawning = spawnPluginCommand(id, "git", ["status"], undefined);
	catalog.revokePluginCommands(id, ["git"]);
	catalog.grantPluginCommands(id, ["git"]);
	const outcomes = await Promise.allSettled([running, spawning]);
	expect(vi.mocked(spawnCrossPlatformCommand).mock.calls.length).toBe(0);
	for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "rejected" });
	expect(() => requireBundledCommand(current()!, "git", "agent.command.run")).not.toThrow();
});

it("拒绝非官方、非随包、必需插件、错误身份、摘要、权限和 API；失败不影响已批准版本", async () => {
	await install();
	setup();
	const { buffer, expected } = release("2.0.0");
	const before = await readFile(receipt);
	for (const change of [
		{ id: catalog.CORE_ACTION_PLUGIN_ID },
		{ id: "foreign" },
		{ version: "3.0.0" },
		{ sha256: "0".repeat(64) },
		{ pluginApiVersion: "^1.0.0" },
		{ permissions: [] },
		{ commands: [] },
		{ origin: { ...expected.origin, ref: "main" } },
		{ origin: { ...expected.origin, marketplace: "not-the-official-catalog" } },
		{ origin: { ...expected.origin, repository: "https://github.com/example/other" } },
	])
		await expect(catalog.installMarketplacePlugin(buffer, { ...expected, ...change })).rejects.toThrow();
	await expect(install()).rejects.toThrow(/newer/);
	await expect(install("0.9.0")).rejects.toThrow(/newer/);
	vault.put.mockImplementationOnce(() => {
		throw new Error("vault write failed");
	});
	await expect(install("2.0.0")).rejects.toThrow(/vault write failed/);
	expect(await readFile(receipt)).toEqual(before);
	expect(catalog.reloadPlugin(id)).toMatchObject({ enabled: true, version: "1.0.0", grantedCommandNames: ["git"] });
});

it("安全存储不可用时不落盘，用户在更新中卸载后不能复活市场版", async () => {
	vault.isAvailable.mockReturnValueOnce(false);
	await expect(install()).rejects.toThrow(/storage unavailable/);
	expect(existsSync(receipt)).toBe(false);
	await install();
	const pending = install("1.0.1");
	catalog.uninstallPlugin(id);
	await expect(pending).rejects.toThrow(/Concurrent/);
	expect(current()?.source).toBe("system");
	expect(existsSync(receipt)).toBe(false);
});

it("拒绝包内路径别名、链接、缺失入口以及不可信的安装根目录", async () => {
	for (const mutate of [
		(zip: AdmZip) => zip.addFile("dist/MF-manifest.json", Buffer.from("duplicate")),
		(zip: AdmZip) => {
			zip.addFile("dist/chunk.js", Buffer.from("target"));
			// addFile 强制写入普通文件类型，需显式构造带 Unix 符号链接标志的归档。
			zip.getEntry("dist/chunk.js")!.attr = (0o120777 << 16) >>> 0;
		},
		(zip: AdmZip) => zip.deleteFile(entry),
	]) {
		const { buffer, expected } = release("2.0.0", mutate);
		await expect(catalog.installMarketplacePlugin(buffer, expected)).rejects.toThrow();
		expect(current()?.source).toBe("system");
	}
	await rm(join(paths.home, "marketplace-plugins"), { recursive: true, force: true });
	await symlink(system, join(paths.home, "marketplace-plugins"), "junction");
	await expect(install()).rejects.toThrow();
	expect(await readFile(join(system, id, entry), "utf8")).toBe("bundled");
});

it("拒绝内容被替换的资源并撤销授权；本地收据不能自签摘要", async () => {
	const plugin = await install();
	setup();
	const effect = catalog.capturePluginEffectPermissions(id);
	const path = join(plugin.rootPath, entry);
	await writeFile(path, "replacement");
	expect((await asset(plugin.entryUrl)).status).toBe(404);
	expect(() => catalog.resolvePluginFilePath(id, entry)).toThrow(/integrity/);
	expect(() => catalog.reloadPlugin(id)).toThrow(/Unverified/);
	expect(effect.plugin.grantedPermissions).toEqual([]);
	effect.release();
	await writeFile(path, "marketplace-1.0.0");
	const raw = await readFile(receipt, "utf8");
	await writeFile(receipt, raw.replace("pi-square-official", "custom-marketplace"));
	catalog.discoverSystemPlugins(true);
	expect(current()).toBeUndefined();
});
