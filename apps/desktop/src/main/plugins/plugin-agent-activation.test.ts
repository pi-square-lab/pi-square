import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import type { PluginManifest, PluginPermission } from "../../preload/api-types/plugins.js";
import { writeBundledPluginIndex } from "./bundled-plugin-index.js";

const paths = vi.hoisted(() => {
	const root = `${import.meta.dirname}/.plugin-activation-${crypto.randomUUID()}`;
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
vi.mock("../builtin-skills.js", () => ({ getBuiltinSkillPaths: () => [] }));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => paths.home }));
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => paths.resources },
	webContents: { getAllWebContents: () => [] },
	dialog: { showMessageBox: async () => ({ response: 0 }) },
}));
vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordAppMonitorEvent: vi.fn() }));
vi.mock("../window-manager.js", () => ({ getMainWindow: () => undefined, showMainWindow: vi.fn() }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../abilities/ability-ledger.js", () => ({ recordAbilityInstall: vi.fn(), removeAbilityLedgerEntry: vi.fn() }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { desktopPluginHookRegistry } from "./coding-agent-hook-registry.js";
import * as catalog from "./plugin-catalog.js";
import { PluginLifecycleService } from "./plugin-lifecycle-service.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "./plugin-runtime-service.js";
import { PluginToolRendererHostLifecycle } from "./plugin-tool-renderer-host-lifecycle.js";
import { normalizeDynamicSystemPromptOperations } from "./system-prompt-operations.js";

const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await mkdir(join(paths.resources, "system-plugins"), { recursive: true });
	await mkdir(paths.home, { recursive: true });
});
afterAll(async () => {
	if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(paths.root, { recursive: true, force: true });
});

const contributions = catalog.pluginAgentContributionService;
const lifecycle = new PluginLifecycleService(
	{ clear: vi.fn() },
	{
		listPlugins: catalog.listPlugins,
		installFromArchive: catalog.installPluginFromArchive,
		installFromPath: catalog.installPluginFromPath,
		installFromUrl: vi.fn(),
		grantPermissions: catalog.grantPluginPermissions,
		revokePermissions: catalog.revokePluginPermissions,
		grantCommands: catalog.grantPluginCommands,
		revokeCommands: catalog.revokePluginCommands,
		applySetup: catalog.applyPluginSetup,
		setEnabled: catalog.setPluginEnabled,
		reload: catalog.reloadPlugin,
		uninstall: catalog.uninstallPlugin,
		hardRevokeAgentHandlers: (id, reason, kinds) => contributions.hardRevokeHandlers(id, reason, kinds),
		stopDevWatch: vi.fn(),
		stopSpawns: vi.fn(),
		ensureCliProviders: vi.fn(),
		stopCliProviders: vi.fn(),
		stopServices: vi.fn(),
		destroyOffscreenSessions: vi.fn(),
		refreshRuntime: vi.fn(),
		recordEvent: vi.fn(),
		logInstallStarted: vi.fn(),
		logInstallFailed: vi.fn(),
	},
);
const permissions: PluginPermission[] = ["agent.tools.register", "agent.toolHandler.execute"];
function manifestFor(id: string, version: string, declared: PluginPermission[]): PluginManifest {
	return {
		id,
		name: "Bundled tool",
		version,
		pluginApiVersion: "^2.0.0",
		entry: "dist/mf-manifest.json",
		moduleFederation: { remoteName: "bundled_tool", expose: "./plugin" },
		permissions: declared,
	};
}
const directory = join(paths.resources, "system-plugins");
async function publish(id: string, declared: PluginPermission[], version = "1.0.0") {
	const root = join(directory, id);
	await mkdir(join(root, "dist"), { recursive: true });
	const manifest = manifestFor(id, version, declared);
	await writeFile(join(root, "plugin.json"), JSON.stringify(manifest));
	await writeFile(join(root, manifest.entry), "{}");
	writeBundledPluginIndex(directory, [id]);
}
async function install(id: string, declared: PluginPermission[]) {
	await publish(id, declared);
	onTestFinished(async () => {
		contributions.hardRevokeHandlers(id, "fixture retired");
		await rm(join(directory, id), { recursive: true, force: true });
		writeBundledPluginIndex(directory, []);
		catalog.discoverSystemPlugins(true);
	});
	const installed = catalog.discoverSystemPlugins(true).find((p) => p.id === id);
	if (!installed) throw new Error("Missing fixture");
	return installed;
}
function stage(id: string, activationId: string) {
	contributions.beginLoad(id, activationId);
	contributions.registerTool(id, {
		id: "lookup",
		name: "bundled_lookup",
		handlerId: "lookup-handler",
		activationId,
		description: "Lookup",
		parameters: { type: "object" },
		scope_use: ["project"],
	});
}
function activate(id: string, activationId: string) {
	stage(id, activationId);
	contributions.commitLoad(id, activationId);
	const config = contributions.buildRuntimeConfig();
	expect(config?.toolContributions).toContainEqual(expect.objectContaining({ pluginId: id, activationId }));
	return contributions.bindAgentHandlersForTurn(config);
}
function rejection(id: string, activationId: string) {
	return contributions.readHandlerInvocationRejection("tool", id, "lookup-handler", activationId);
}

it("三种 handler 的迟到效果不能使用停用后重新取得的工具控制权限", async () => {
	const id = "effect-generation";
	const activationId = "first";
	const effect = { type: "setToolEnabled", toolName: "lookup", enabled: false };
	await install(id, [
		...permissions,
		"agent.tools.control",
		"agent.systemPrompt.write",
		"agent.continuation.register",
	]);
	stage(id, activationId);
	contributions.registerSystemPrompt(id, { id: "prompt", handlerId: "prompt", activationId });
	contributions.registerContinuation(id, { id: "next", handlerId: "next", activationId });
	contributions.commitLoad(id, activationId);
	const runtime = getDesktopCodingAgentPluginRuntimeSource();
	const lease = contributions.bindAgentHandlersForTurn(contributions.buildRuntimeConfig());
	const request = {
		pluginId: id,
		activationId,
		session: { id: "conversation", cwd: paths.root, scenario: "project" },
		model: { provider: "test", id: "offline", api: "offline", input: ["text"] },
		conversation: { messages: [], messageCount: 0 },
		runtime: { activeToolNames: [], availableToolNames: [], runIndex: 0 },
	};
	// 与 IPC 的回执归一化相同：收到回执时先按最新授权检查，不能以此替代调用期上限。
	const receive = async () => {
		await Promise.resolve();
		const plugin = lifecycle.list().find((item) => item.id === id);
		if (!plugin) throw new Error("Missing plugin");
		return normalizeDynamicSystemPromptOperations(plugin, [effect]);
	};
	runtime.setToolInvoker(async ({ input }) => ({ value: "ok", effects: input === "plain" ? [] : await receive() }));
	runtime.setContinuationInvoker(async () => ({ value: null, effects: await receive() }));
	runtime.setSystemPromptInvoker(receive);
	const tool = (input: string) =>
		runtime.invokeTool({
			...request,
			toolId: "lookup",
			toolName: "bundled_lookup",
			handlerId: "lookup-handler",
			input,
			trigger: { kind: "tool-call", timestamp: 1, toolCallId: input },
		});
	const invoke = () =>
		Promise.allSettled([
			tool("effect"),
			runtime.invokeContinuation({
				...request,
				providerId: "next",
				handlerId: "next",
				trigger: { kind: "continuation", timestamp: 1 },
			}),
			runtime.invokeSystemPrompt({
				...request,
				providerId: "prompt",
				handlerId: "prompt",
				trigger: { kind: "agent-run", timestamp: 1 },
			}),
		]);
	try {
		const receipts = invoke();
		const plain = tool("plain");
		lifecycle.setEnabled(id, false);
		lifecycle.setEnabled(id, true);
		expect(rejection(id, activationId)).toMatch(/disabled|revoked/);
		await expect(plain).resolves.toEqual({ value: "ok", effects: [] });
		const refused = {
			status: "rejected",
			reason: { message: `Plugin ${id} cannot change runtime tool availability` },
		};
		expect(await receipts).toMatchObject([refused, refused, refused]);
		const ordinary = invoke();
		lifecycle.reload(id);
		expect(await ordinary).toMatchObject([
			{ status: "fulfilled", value: { value: "ok", effects: [effect] } },
			{ status: "fulfilled", value: { value: null, effects: [effect] } },
			{ status: "fulfilled", value: [effect] },
		]);
	} finally {
		runtime.setToolInvoker(undefined);
		runtime.setContinuationInvoker(undefined);
		runtime.setSystemPromptInvoker(undefined);
		await lease.release();
	}
});

it.each([
	{ right: "agent.systemPrompt.write", effect: { type: "removeBlock", blockId: "plugin.effect-permissions.own" } },
	{ right: "agent.systemPrompt.fullControl", effect: { type: "removeBlock", blockId: "core.prompt" } },
	{ right: "agent.continuation.register", effect: { type: "requestContinuation", result: { text: "next" } } },
] as const)("工具调用的 $right 在设置中撤销并恢复后，旧 effects 不得复用", async ({ right, effect }) => {
	const id = "effect-permissions";
	await install(id, [...permissions, right]);
	const runtime = getDesktopCodingAgentPluginRuntimeSource();
	const lease = activate(id, "effects");
	runtime.setToolInvoker(async () => {
		await Promise.resolve();
		const plugin = lifecycle.list().find((item) => item.id === id);
		if (!plugin) throw new Error("Missing plugin");
		return { value: "ok", effects: normalizeDynamicSystemPromptOperations(plugin, [effect]) };
	});
	const invoke = () =>
		runtime.invokeTool({
			pluginId: id,
			activationId: "effects",
			toolId: "lookup",
			toolName: "bundled_lookup",
			handlerId: "lookup-handler",
			input: {},
			trigger: { kind: "tool-call", timestamp: 1, toolCallId: "effect" },
			session: { id: "conversation", cwd: paths.root, scenario: "project" },
			model: { provider: "test", id: "offline", api: "offline", input: ["text"] },
			conversation: { messages: [], messageCount: 0 },
			runtime: { activeToolNames: [], availableToolNames: [], runIndex: 0 },
		});
	try {
		const late = invoke();
		lifecycle.setEnabled(id, false);
		lifecycle.setEnabled(id, true);
		await expect(late).rejects.toThrow(/cannot/);
		await expect(invoke()).resolves.toMatchObject({ value: "ok", effects: [effect] });
	} finally {
		runtime.setToolInvoker(undefined);
		await lease.release();
	}
});

it("系统插件卸载被拒绝时保留原激活与已取得的租约", async () => {
	const id = "system-demo";
	await install(id, permissions);
	const lease = activate(id, "system");
	try {
		expect(() => lifecycle.uninstall(id)).toThrow("Cannot uninstall a system plugin");
		expect(rejection(id, "system")).toBeUndefined();
		expect(contributions.buildRuntimeConfig()?.toolContributions).toMatchObject([
			{ pluginId: id, activationId: "system" },
		]);
	} finally {
		await lease.release();
		contributions.clear(id);
	}
});
it("仅允许已核实的启用包激活，重载拒绝旧文档，禁用再启用不恢复待提交或在途 handler", async () => {
	const id = "bundled-reload";
	await install(id, permissions);
	const first = activate(id, "first");
	const renderer = new PluginToolRendererHostLifecycle();
	renderer.markReady();
	const failures: string[] = [];
	const inFlight = renderer.acquire((error) => failures.push(error.message));
	expect(inFlight.ok).toBe(true);
	lifecycle.reload(id);
	expect(rejection(id, "first")).toBeUndefined();
	renderer.markLoading();
	expect(failures).toEqual([expect.stringContaining("loading")]);
	expect(renderer.acquire(vi.fn())).toMatchObject({ ok: false });
	await first.release();
	const second = activate(id, "second");
	renderer.markReady();
	contributions.clear(id, "first");
	expect(rejection(id, "first")).toMatch(/active Turn lease/);
	expect(rejection(id, "second")).toBeUndefined();
	stage(id, "before-revocation");
	lifecycle.setEnabled(id, false);
	expect(() => stage(id, "disabled")).toThrow();
	expect(() => catalog.resolvePluginFilePath(id, "dist/mf-manifest.json")).toThrow();
	expect(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
	lifecycle.setEnabled(id, true);
	expect.soft(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
	expect.soft(() => contributions.commitLoad(id, "before-revocation")).toThrow(/stale/);
	const third = activate(id, "third");
	expect(rejection(id, "second")).toMatch(/disabled|revoked/);
	expect(rejection(id, "third")).toBeUndefined();
	await second.release();
	await third.release();
	renderer.dispose();
});

it("同名包在激活提交或重载前被替换时不得接管已发布和待提交的 handler", async () => {
	const id = "bundled-replacement";
	const installed = await install(id, permissions);
	const lease = activate(id, "first");
	try {
		stage(id, "pending");
		await writeFile(join(installed.rootPath, "plugin.json"), JSON.stringify(manifestFor(id, "9.0.0", permissions)));
		expect(() => contributions.commitLoad(id, "pending")).toThrow(/integrity/);
		expect(() => lifecycle.reload(id)).toThrow(/Unverified/);
		expect(rejection(id, "first")).toMatch(/verification|revoked/);
		expect(() => stage(id, "spoof")).toThrow();
		expect(lifecycle.list()).toEqual([]);
		await publish(id, permissions, "2.0.0");
		catalog.discoverSystemPlugins(true);
		expect(() => contributions.commitLoad(id, "pending")).toThrow(/stale/);
		expect(contributions.buildRuntimeConfig()).toBeUndefined();
	} finally {
		await lease.release();
	}
});
it("启动后索引移除插件，旧租约与未提交激活不因同名原包再次出现而恢复", async () => {
	const id = "retired-bundle";
	await install(id, permissions);
	const lease = activate(id, "original");
	const pending = catalog.capturePluginEffectPermissions(id);
	try {
		stage(id, "uncommitted");
		writeBundledPluginIndex(directory, []);
		expect(catalog.discoverSystemPlugins(true)).toEqual([]);
		expect(rejection(id, "original")).toMatch(/revoked/);
		expect(pending.plugin.grantedPermissions).toEqual([]);
		writeBundledPluginIndex(directory, [id]);
		catalog.discoverSystemPlugins(true);
		expect(() => contributions.commitLoad(id, "uncommitted")).toThrow(/stale/);
		expect(rejection(id, "original")).toMatch(/revoked/);
		expect(contributions.buildRuntimeConfig()).toBeUndefined();
	} finally {
		pending.release();
		await lease.release();
	}
});

it("撤销工具权限只影响该类处理器，Hook、Prompt 和续跑按各自授权释放", async () => {
	const id = "bundled-mixed";
	const other: PluginPermission[] = [
		"agent.hooks.register",
		"agent.hookHandler.execute",
		"agent.systemPrompt.write",
		"agent.continuation.register",
	];
	await install(id, [...permissions, ...other]);
	const activationId = "mixed";
	stage(id, activationId);
	contributions.registerHook(id, {
		id: "pre",
		handlerId: "hook",
		eventName: "PreToolUse",
		scope_use: ["project"],
		activationId,
	});
	contributions.registerSystemPrompt(id, { id: "prompt", handlerId: "prompt", activationId });
	contributions.registerContinuation(id, { id: "next", handlerId: "next", activationId });
	contributions.commitLoad(id, activationId);
	const lease = contributions.bindAgentHandlersForTurn(contributions.buildRuntimeConfig());
	const hooks = desktopPluginHookRegistry.acquireSnapshot((hook) => hook.pluginId === id);
	try {
		contributions.hardRevokeHandlers(id, "revoked", ["tool"]);
		expect(rejection(id, activationId)).toMatch(/disabled|revoked/);
		expect(contributions.readHookInvocationRejection(id, "hook", activationId)).toBeUndefined();
		expect(contributions.readHandlerInvocationRejection("system-prompt", id, "prompt", activationId)).toBeUndefined();
		expect(contributions.readHandlerInvocationRejection("continuation", id, "next", activationId)).toBeUndefined();
		lifecycle.setEnabled(id, false);
		lifecycle.setEnabled(id, true);
		expect(contributions.readHookInvocationRejection(id, "hook", activationId)).toMatch(/disabled|revoked/);
		expect(contributions.readHandlerInvocationRejection("system-prompt", id, "prompt", activationId)).toMatch(
			/disabled/,
		);
		expect(contributions.readHandlerInvocationRejection("continuation", id, "next", activationId)).toMatch(
			/disabled|revoked/,
		);
		expect(contributions.buildRuntimeConfig()).toBeUndefined();
		expect(desktopPluginHookRegistry.count(id)).toBe(0);
	} finally {
		hooks.release();
		await lease.release();
	}
});
