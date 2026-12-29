import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	PluginContext,
	PluginDefinition,
	PluginMediaComposeRequest,
	PluginMediaProviderHandlerContext,
	PluginMediaProviderJob,
	PluginMediaProviderRegistration,
} from "@pi-square-lab/plugin-sdk";
import AdmZip from "adm-zip";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { operationFixture } from "../../../../../packages/coding-agent/test/durable-backend/operation-host.js";
import { call, productSession } from "../../../../../packages/coding-agent/test/durable-backend/product-turn.js";
import type { InstalledPlugin, PluginManifest, PluginPermission } from "../../preload/api-types/plugins.js";
import { contentInstallation, contentOperations } from "../agent-runtime/coexist-content.js";
import { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { managedDesignHistory } from "../agent-runtime/managed-design-history.js";
import { entries, provider } from "../agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../agent-runtime/managed-project.js";
import { buildPluginAgentPresets } from "../agent-teams/plugin-agent-presets.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { writeBundledPluginIndex } from "./bundled-plugin-index.js";
import { createDesktopPluginHookAdapterFactory } from "./coding-agent-hook-adapter.js";
import * as catalog from "./plugin-catalog.js";
import { capturePluginEffectPermissions, pluginAgentContributionService } from "./plugin-catalog.js";
import { verifyPageProcess } from "./test-support/durable-page-process.js";
import { activate, connectRenderer, lifecycle, renderer, source } from "./test-support/durable-plugin-bridge.js";
import { preparePreset } from "./test-support/durable-preset.js";

const paths = vi.hoisted(() => {
	// 避免把深层安装暂存目录放进 Desktop 源码树，缩短 Windows 原生重命名路径。
	const root = process
		.getBuiltinModule("node:path")
		.resolve(import.meta.dirname, "../../../../..", `.m2-${crypto.randomUUID()}`);
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
// 没有安装系统沙箱服务。沿用实际沙箱策略和工具，只在系统命令边界强制拒绝，防止调用外部程序。
const attemptedCommands = vi.hoisted((): string[] => []);
vi.mock(import("@pi-square/runtime-node/coding"), async (original) => {
	const api = await original();
	return {
		...api,
		createNodeSandboxCodingToolEnvironment: (options) =>
			api.createNodeSandboxCodingToolEnvironment({
				...options,
				commandOperations: {
					async exec(command) {
						attemptedCommands.push(command);
						throw new Error("Unexpected OS command in plugin workflow");
					},
				},
			}),
	};
});
vi.mock("../builtin-skills.js", () => ({ getBuiltinSkillPaths: () => [] }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock(import("@pi-square/action-rpc"), async (original) => ({
	...(await original()),
	getPiSquareHomePath: () => paths.home,
}));
vi.mock("electron", () => ({
	app: { isPackaged: true, getAppPath: () => paths.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("../abilities/ability-ledger.js", () => ({ recordAbilityInstall: vi.fn(), removeAbilityLedgerEntry: vi.fn() }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// 无窗口的 Renderer：不挂载会话侧栏、模型选择器或活动页视图。
vi.mock("../../renderer/domains/plugins/runtime/PluginModelPicker", () => ({ PluginModelPicker: () => null }));
vi.mock("@shared/app-shell/sidebar-state", () => ({ useSidebarState: vi.fn() }));
vi.mock("@domains/conversation/services/history-window-view", () => ({ placeholderTools: vi.fn() }));
vi.mock("@shared/store/atoms", async () => {
	const { atom } = await import("jotai");
	return {
		activeSessionAtom: atom(null),
		selectedModelAtom: atom(null),
		isStreamingAtom: atom(false),
		pluginConversationOverrideAtom: atom(null),
		pluginAgentToolLabelsAtom: atom({}),
	};
});
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
let release: (() => void) | undefined;
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await mkdir(join(paths.resources, "system-plugins"), { recursive: true });
	await mkdir(paths.home, { recursive: true });
	// 不启动 UI 目录刷新的定时器。会话和桥接超时仍然使用 Node 的真实时钟。
	vi.stubGlobal("window", { setTimeout: () => 1, clearTimeout: vi.fn() });
	release = connectRenderer();
});
afterEach(() => {
	expect(attemptedCommands).toEqual([]);
	expect(lifecycle.list().map(({ id }) => id)).toEqual([]);
});
afterAll(async () => {
	try {
		release?.();
	} finally {
		vi.unstubAllGlobals();
		if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
		else Reflect.deleteProperty(process, "resourcesPath");
		await rm(paths.root, { recursive: true, force: true });
	}
});

// 首次加载完整的 UI 模块图属于套件准备；只预载当前套件的原包，绝不预先注册或跨用例共享激活。
function usePreset(id: Parameters<typeof preparePreset>[0]) {
	let preset: Awaited<ReturnType<typeof preparePreset>>;
	beforeAll(async () => {
		preset = await preparePreset(id);
		// 保持 Vite 存活供真实 handler 动态加载，直到用例释放会话、卸载插件。
		return preset.close;
	});
	return (context: PluginContext) => preset.activate(context);
}

const surfaces = {
	"pi-square-actions": ["read:navigation.query", "write:storage.manage"],
	"preset-agent": [],
	git: ["tab:changes", "header:status", "view:settings"],
	browser: ["view:console"],
	scripts: ["panel:scripts"],
	"prompt-optimizer": ["composer:optimize", "global:stage", "view:settings"],
	"open-in-app": ["header:open-in-app"],
	"media-viewer": ["file:png", "file:mp3", "file:mp4"],
	"office-viewer": ["file:docx", "file:pptx", "file:xlsx", "file:pdf"],
	"svg-viewer": ["file:svg"],
} as const;

it("实际随包清单的系统插件激活后提供入口、预设和动作，停用后不遗留贡献", async () => {
	const ids = Object.keys(surfaces) as (keyof typeof surfaces)[];
	const tenants = JSON.parse(
		await readFile(join(import.meta.dirname, "../../../../../packages/plugins/tenants.json"), "utf8"),
	);
	const expected = [...ids, "pi-square-ui-design", "image-gen"].sort();
	for (const profile of [tenants.profiles.production, tenants.profiles.development]) {
		expect([...profile.common].sort()).toEqual(expected);
	}
	for (const id of ids) {
		const preset = await preparePreset(id);
		const directory = join(paths.resources, "system-plugins");
		const registered = new Set<string>();
		const identify = (kind: string) => (item: { id: string }) => registered.add(`${kind}:${item.id}`);
		const context = {
			ui: {
				registerActivityTab: identify("tab"),
				registerWorkspaceView: identify("view"),
				registerGlobalSlot: identify("global"),
				registerHeaderAction: identify("header"),
				registerBottomPanel: identify("panel"),
				registerComposerAction: identify("composer"),
				registerFilePreview: ({ extensions }: { extensions: string[] }) => {
					for (const ext of extensions) registered.add(`file:${ext}`);
				},
			},
			conversation: { on: () => () => {} },
			appActions: { register: (item: { id: string; effect: string }) => identify(item.effect)(item) },
			browser: { runtime: { status: async () => ({ phase: "ready" }) } },
		} as unknown as PluginContext;
		try {
			preset.stageSystem(directory);
			const plugins = catalog.discoverSystemPlugins(true);
			const current = plugins.find((p) => p.id === id);
			if (!current?.enabled || !catalog.isSystemPluginId(id)) throw new Error(`Missing system preset: ${id}`);
			const cleanup = await activate(current, preset.definition, context);
			try {
				for (const surface of surfaces[id]) expect(registered, id).toContain(surface);
				if (id === "preset-agent") {
					const { agents, teams } = buildPluginAgentPresets({
						plugins,
						logger: {
							warn(message) {
								throw new Error(message);
							},
						},
					});
					expect(agents.map((p) => p.agentId).sort()).toEqual([
						"auditor",
						"business",
						"developer",
						"master",
						"researcher",
					]);
					expect(teams.map((p) => p.teamId).sort()).toEqual(["dev-team", "planning-team"]);
					for (const team of teams) {
						expect(team.members).toHaveLength(4);
						expect(team.workflow.trim()).not.toBe("");
					}
				}
			} finally {
				await cleanup();
			}
		} finally {
			await preset.close();
			await rm(join(directory, id), { recursive: true, force: true });
			writeBundledPluginIndex(directory, []);
			catalog.discoverSystemPlugins(true);
		}
		expect(catalog.isSystemPluginId(id)).toBe(false);
	}
}, 90000);

async function load(plugin: InstalledPlugin): Promise<PluginDefinition> {
	const entry = catalog.resolvePluginFilePath(plugin.id, "dist/plugin.mjs");
	const { default: definition } = await import(`${pathToFileURL(entry).href}?v=${plugin.version}`);
	if (!definition || typeof definition.activate !== "function") throw new Error("Plugin activation unavailable");
	return definition;
}

function managedPluginProject(
	family: string,
	cwd: string,
	directory: string,
	model: Awaited<ReturnType<typeof provider>>["model"],
	provision: boolean,
	approve: (detail: string) => boolean = () => true,
) {
	const retire = getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "deny");
	const lease = new AbortController();
	const approvals: string[] = [];
	const durable = createManagedDesktopProject({
		entries,
		directory,
		model,
		scope: { cwd, family, agentId: "coding-agent", subject: "test", revision: "v1" },
		leases: new Map([[family, lease.signal]]),
		interactiveTextFamilies: new Set([family]),
		desktopText: {
			verify: () => lease.signal.throwIfAborted(),
			projectFamilies: true,
			productContext: { pluginEffects: true },
			dynamic: { source: "plugin", provision },
			async confirmOperation(detail) {
				approvals.push(detail);
				return approve(detail);
			},
		},
		executionMode: "sandbox",
		useProxy: false,
		resolveCredential: async () => "isolated",
	});
	const runtime = new DesktopRuntimeHost({
		durable,
		decoratePromptRequest: async (_, request) => request,
		sessionBackend: {
			async createAssembly() {
				throw new Error("Kernel route");
			},
		},
	});
	durable.attachToolSources!({
		designHistory: managedDesignHistory(runtime, cwd),
		async acquireMcp() {
			throw new Error("Unbound MCP");
		},
		messages: (id) => runtime.getMessages(id),
		plugins: () => ({
			source,
			capturePermissions: capturePluginEffectPermissions,
			readHandlerInvocationRejection: (...args) =>
				pluginAgentContributionService.readHandlerInvocationRejection(...args),
		}),
	});
	return { runtime, approvals, retire };
}

describe("pi-square-ui-design", { concurrent: false }, () => {
	const activatePreset = usePreset("pi-square-ui-design");
	async function activateDesign(commits: unknown[] = []) {
		const files = new Map<string, string>();
		return activatePreset(designContext(files, commits));
	}
	function designContext(files: Map<string, string>, commits: unknown[]) {
		return {
			fs: {
				stat: async () => null,
				createDirectory: vi.fn(),
				writeFile: async (path: string, content: string) => files.set(path, content),
				readFile: async (path: string) => ({ content: files.get(path) ?? "null" }),
				listFilesRecursive: async (cwd: string) =>
					[...files.keys()].map((path) => ({
						name: path.split("/").at(-1),
						path,
						relPath: path.slice(cwd.length + 1),
					})),
			},
			conversation: { on: vi.fn() },
			fileExplorer: { registerDecorationProvider: vi.fn(), registerContextMenuAction: vi.fn() },
			ui: {
				registerActivityTab: vi.fn(),
				registerHeaderAction: vi.fn(),
				registerNewSessionContext: vi.fn(),
				registerGlobalSlot: vi.fn(),
				registerTurnCard: vi.fn(),
				registerCardRenderer: vi.fn(),
				registerWorkspaceView: vi.fn(),
				registerFilePreview: vi.fn(),
				setActivityTabVisible: vi.fn(),
				openActivityTab: vi.fn(),
			},
			command: {
				async run(_file: string, [program, payload]: string[]) {
					if (program === "-p") return { exitCode: 0, stdout: "/isolated" };
					if (program === "-e") return { exitCode: 0, stdout: "yes" };
					commits.push(JSON.parse(payload));
					return {
						exitCode: 0,
						stdout: JSON.stringify({ ok: true, committed: true, commit: { sha: "fixture" } }),
					};
				},
			},
		} as unknown as PluginContext;
	}
	it("受管 Host 和 Worker 沿用设计原包提供器，创建提交后开放工具且重提不重发", async () => {
		const cwd = join(paths.root, "managed-design"),
			directory = join(paths.root, "managed-design-sessions");
		await mkdir(cwd);
		await mkdir(directory);
		const { model, calls, partial } = await provider(
			new Map<number, { name: string; input: Record<string, unknown> }>([
				[1, { name: "tool_search", input: { query: "select:vetd_create" } }],
				[2, { name: "vetd_create", input: { name: "cover", product: "poster" } }],
				[3, { name: "tool_search", input: { query: "select:vetd_status" } }],
			]),
			new Map(),
		);
		const commits: unknown[] = [];
		const cleanup = await activateDesign(commits);
		expect(catalog.isSystemPluginId("pi-square-ui-design")).toBe(true);
		let allowHistory = true;
		const { runtime, approvals, retire } = managedPluginProject(
			"design",
			cwd,
			directory,
			model,
			true,
			(detail) => detail !== "runtime.projectDesignHistory" || allowHistory,
		);
		try {
			const selected = await runtime.selectManagedDesktopSession(cwd)!();
			const { sessionId } = await runtime.createSession({ cwd, sessionId: selected.id, executionMode: "sandbox" });
			const request = { text: "制作海报\n不应进入标题", messageId: "design" };
			await runtime.prompt(sessionId, request);
			await runtime.prompt(sessionId, request);
			const names = (n: number) => JSON.parse(calls[n]).tools.map((t: { name: string }) => t.name);
			expect(names(0)).toContain("tool_search");
			expect(names(0)).not.toContain("vetd_create");
			expect(calls[0]).toContain("## Plugin\\n");
			expect(calls[0]).not.toContain("## Plugin pi-square-ui-design");
			expect(calls[0]).not.toContain("vetd_status");
			expect(names(1)).toContain("vetd_create");
			expect(calls[2]).toContain("vetd_status");
			expect(names(2)).not.toContain("vetd_status");
			expect(names(3)).toContain("vetd_status");
			expect(calls).toHaveLength(4);
			expect(approvals).toEqual(["runtime.projectDesignHistory", "runtime.projectToolArguments"]);
			await expect.poll(() => commits).toMatchObject([{ cmd: "commit", title: "制作海报", skipManifestOnly: true }]);
			expect(runtime.getMessages(sessionId).filter((message) => message.role === "toolResult")).toMatchObject([
				{ toolName: "tool_search", isError: false },
				{ toolName: "vetd_create", isError: false },
				{ toolName: "tool_search", isError: false },
			]);
			await runtime.prompt(sessionId, { text: "查看画布", messageId: "check" });
			expect(calls[4]).toContain("Core principles");
			expect(names(4)).not.toContain("vetd_status");
			await expect.poll(() => commits).toHaveLength(3);
			expect(commits[2]).toMatchObject({ title: "查看画布" });
			allowHistory = false;
			await runtime.prompt(sessionId, { text: "拒绝保存", messageId: "denied" });
			expect(approvals.filter((key) => key === "runtime.projectDesignHistory")).toHaveLength(3);
			expect(commits).toHaveLength(3);
			const system = vi.spyOn(catalog, "isSystemPluginId").mockReturnValue(false);
			await runtime.prompt(sessionId, { text: "只读原包", messageId: "external" });
			expect(approvals.filter((key) => key === "runtime.projectDesignHistory")).toHaveLength(3);
			expect(commits).toHaveLength(3);
			system.mockRestore();
			allowHistory = true;
			const index = calls.length + 1;
			partial.set(index, () => {
				throw new Error("Missing model stream");
			});
			const started = new Promise<void>((resolve) => {
				const off = runtime.subscribe(sessionId, (e) => {
					if (e.channel === "assistant" && e.type === "text_delta") {
						off();
						resolve();
					}
				});
			});
			const last = runtime.prompt(sessionId, { text: "中途撤权", messageId: "retire" });
			await Promise.race([started, last]);
			expect(commits).toHaveLength(4);
			retire();
			partial.get(index)!();
			await last;
			await runtime.close();
			expect(commits).toHaveLength(4);
		} finally {
			vi.restoreAllMocks();
			retire();
			await runtime.close();
			await cleanup();
		}
	}, 30000);
	it("冷换代后按当前项目重建设计开关，不重放旧创建、指令或版本提交", async () => {
		const cwd = join(paths.root, "design-reopen");
		const directory = join(paths.root, "design-reopen-sessions");
		await Promise.all([mkdir(cwd), mkdir(directory)]);
		const { model, calls } = await provider(
			new Map<number, { name: string; input: Record<string, unknown> }>([
				[1, { name: "tool_search", input: { query: "select:vetd_create" } }],
				[2, { name: "vetd_create", input: { name: "cover", product: "poster" } }],
				[4, { name: "tool_search", input: { query: "select:vetd_status" } }],
			]),
			new Map(),
		);
		const files = new Map<string, string>();
		const commits: unknown[] = [];
		const original = { text: "建立设计", messageId: "create-design" };
		let path: string | undefined;
		let written: [string, string][] = [];
		for (const generation of [0, 1, 2]) {
			if (generation === 2) files.clear();
			// 每次使用新的 Vite 模块图，不能从插件模块的 presence 缓存复用上一代开关。
			const preset = await preparePreset("pi-square-ui-design");
			try {
				const cleanup = await preset.activate(designContext(files, commits));
				const host = managedPluginProject(
					"design-cold",
					cwd,
					directory,
					model,
					generation === 0,
					(detail) => detail !== "runtime.projectDesignHistory",
				);
				try {
					const { runtime, approvals } = host;
					const selected = await runtime.selectManagedDesktopSession(cwd, path)!();
					const { sessionId } = await runtime.createSession({
						cwd,
						sessionId: selected.id,
						sessionPath: path,
						executionMode: "sandbox",
					});
					path = runtime.getSessionPath(sessionId);
					await runtime.prompt(sessionId, original);
					if (generation === 0) {
						expect(calls).toHaveLength(3);
						expect(approvals).toContain("runtime.projectToolArguments");
						written = [...files];
						expect(written.some(([name]) => name.endsWith("design.json"))).toBe(true);
					} else {
						expect(approvals).toEqual([]);
						expect(calls).toHaveLength(generation === 1 ? 3 : 5);
						await runtime.prompt(sessionId, { text: "核对项目", messageId: `inspect-${generation}` });
						const last = JSON.parse(calls.at(-1)!);
						expect(last.tools.some((tool: { name: string }) => tool.name === "vetd_status")).toBe(
							generation === 1,
						);
						const instructions = last.input.filter(
							(item: { role?: string }) => item.role === "system" || item.role === "developer",
						);
						expect(JSON.stringify(instructions).includes("Core principles")).toBe(generation === 1);
						expect(approvals).not.toContain("runtime.projectToolArguments");
						expect([...files]).toEqual(generation === 1 ? written : []);
					}
					expect(commits).toEqual([]);
				} finally {
					host.retire();
					await host.runtime.close();
					await cleanup();
				}
			} finally {
				await preset.close();
			}
		}
	}, 60000);
	it("设计原包的创建结果在同一 Turn 激活设计工具，Stop 用原始标题记录历史", async () => {
		const commits: unknown[] = [];
		const failures: unknown[] = [];
		const adapter = await createDesktopPluginHookAdapterFactory({
			scenario: "project",
			canInvoke: (id) => pluginAgentContributionService.canInvokeHook(id),
		})({
			cwd: paths.root,
			configLayers: [],
			onFailedRun: (run) => failures.push(run),
			onDiagnostic: (issue) => failures.push(issue),
		});
		if (!adapter) throw new Error("Desktop hooks unavailable");
		const cleanup = await activateDesign(commits);
		try {
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				hookAdapters: [adapter],
				replies: [call("vetd_create", "create", { name: "cover", product: "poster" }), "created", "follow-up"],
			});
			const first = { text: "制作海报", messageId: "poster" };
			await run.session.prompt(first);
			await run.session.prompt(first);
			expect(run.requests).toHaveLength(2);
			expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("vetd_status");
			expect(run.requests[1].tools?.map((t) => t.name)).toContain("vetd_status");
			expect(run.requests[1].messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "vetd_create",
				isError: false,
			});
			expect(failures).toEqual([]);
			expect(commits).toMatchObject([{ cmd: "commit", title: first.text, skipManifestOnly: true }]);
			await run.session.prompt({ text: "检查当前画布" });
			expect(run.requests[2].systemPrompt).toContain("Core principles");
		} finally {
			await cleanup();
		}
	});
});

describe("image-gen", { concurrent: false }, () => {
	const activatePreset = usePreset("image-gen");
	it.each(["managed", "lost"])(
		"原包 image-gen 按需加载并防止作业重提：%s",
		async (mode) => {
			const records = new Map<string, string>();
			const artifact = { id: "sample", kind: "image", lifetime: "temporary", mimeType: "image/png", sizeBytes: 32 };
			const temporary = new Set<string>();
			const submitted: unknown[] = [];
			const panels: unknown[] = [];
			const job = { id: "pending-image", status: "running", domain: "media", operation: "generate", artifacts: [] };
			const cleanup = await activatePreset({
				ui: {
					registerInputAction: vi.fn(),
					registerCardRenderer: vi.fn(),
					registerActivityTab: vi.fn(),
					openActivityTab: (id: string) => panels.push(id),
				},
				storage: {
					readFile: async (path: string) => records.get(path) ?? null,
					writeFile: async (path: string, data: string) => records.set(path, data),
					list: async (directory: string) => [...records.keys()].filter((key) => key.startsWith(`${directory}/`)),
					getBlobRef: async (id: string) => ({
						id,
						url: `pi-square-media://local/${id}`,
						mimeType: artifact.mimeType,
					}),
				},
				artifacts: {
					persist: async () => ({
						type: "plugin-blob",
						blobId: `image-${submitted.length}`,
						url: `pi-square-media://local/image-${submitted.length}`,
						mimeType: artifact.mimeType,
					}),
					release: async ({ id }: { id: string }) => temporary.delete(id),
				},
				media: {
					listProviders: async () => [
						{
							id: "desktop-app:pi-square",
							ownerId: "desktop-app",
							protocolVersion: 2,
							capabilities: [
								{ operation: "generate", kind: "image", modes: ["text-to-image", "image-to-image"] },
							],
						},
					],
					submit: async (input: unknown) => {
						submitted.push(input);
						return job;
					},
				},
				jobs: {
					async wait() {
						if (mode === "lost") throw new Error("lost receipt");
						const id = `temporary-${submitted.length}`;
						temporary.add(id);
						return { ...job, status: "succeeded", artifacts: [{ ...artifact, id }] };
					},
				},
				official: { agent: { getImageGeneration: async () => ({}) } },
			} as unknown as PluginContext);
			try {
				if (mode === "managed") {
					const cwd = join(paths.root, "images"),
						directory = join(paths.root, "image-sessions");
					await Promise.all([mkdir(cwd), mkdir(directory)]);
					const { model, calls } = await provider(
						new Map<number, { name: string; input: Record<string, unknown> }>([
							[1, { name: "tool_search", input: { query: "select:generate_image,edit_image" } }],
							[2, { name: "generate_image", input: { prompt: "a fox" } }],
							[3, { name: "edit_image", input: { sourceImageId: "image-1", prompt: "blue" } }],
						]),
						new Map(),
					);
					let path: string | undefined;
					for (const provision of [true, false]) {
						const { runtime, retire, approvals } = managedPluginProject(
							"images",
							cwd,
							directory,
							model,
							provision,
						);
						try {
							const selected = await runtime.selectManagedDesktopSession(cwd, path)!();
							const { sessionId } = await runtime.createSession({
								cwd,
								sessionId: selected.id,
								sessionPath: path,
								executionMode: "sandbox",
							});
							path = runtime.getSessionPath(sessionId);
							await runtime.prompt(sessionId, { text: "draw and edit", messageId: "image-once" });
							expect(approvals).toHaveLength(provision ? 2 : 0);
							expect(
								runtime
									.getMessages(sessionId)
									.filter((m) => m.role === "toolResult")
									.slice(-2),
							).toMatchObject([
								{
									toolName: "generate_image",
									isError: false,
									details: { cards: [{ type: "image-gen:preview" }] },
								},
								{ toolName: "edit_image", isError: false, details: { cards: [{ type: "image-gen:preview" }] } },
							]);
						} finally {
							retire();
							await runtime.close();
						}
					}
					expect(submitted).toMatchObject([
						{ prompt: "a fox" },
						{ prompt: "blue", inputs: [{ source: { blobId: "image-1" } }] },
					]);
					expect(calls).toHaveLength(4);
					expect(calls[3]).not.toContain("image-gen:preview");
					expect(JSON.parse(records.get("records/image-2.json")!)).toMatchObject({
						parent: "image-1",
						rootId: "image-1",
					});
					expect(temporary.size).toBe(0);
					expect(panels).toHaveLength(2);
					return;
				}
				const run = await productSession({
					scope: "project",
					pluginRuntime: source,
					progressive: true,
					replies: [
						call("tool_search", "search", { query: "select:generate_image" }),
						call("generate_image", "generate", { prompt: "a fox" }),
						"unable to confirm",
					],
				});
				const first = { text: "draw", messageId: "draw" };
				await run.session.prompt(first);
				const history = run.session.readHistory();
				const reopened = await run.reopen();
				expect(reopened.session.readHistory()).toEqual(history);
				await reopened.session.prompt(first);
				expect(run.requests).toHaveLength(3);
				expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("generate_image");
				expect(run.requests[1].tools?.map((t) => t.name)).toContain("generate_image");
				expect(run.requests[2].messages.at(-1)).toMatchObject({
					role: "toolResult",
					toolName: "generate_image",
					isError: true,
				});
				expect(submitted).toMatchObject([{ mode: "text-to-image", prompt: "a fox" }]);
				expect(panels).toEqual([]);
			} finally {
				await cleanup();
			}
		},
		30000,
	);
});

describe("content-creation", { concurrent: false }, () => {
	const activatePreset = usePreset("content-creation");
	async function content(writes: string[], reads: string[] = []) {
		return activatePreset({
			media: { listProviders: async () => [], onProvidersChanged: () => ({ dispose() {} }) },
			fs: {
				stat: async (path: string) => {
					reads.push(path);
					return null;
				},
				writeFile: async (_path: string, text: string) => writes.push(text),
			},
			ui: {
				registerActivityTab: vi.fn(),
				registerWorkspaceView: vi.fn(),
				registerGlobalSlot: vi.fn(),
				openActivityTab: vi.fn(),
				registerShortcutScope: () => ({ dispose() {} }),
				setPromptAttachment: vi.fn(),
				notify: vi.fn(),
				setActivityPanelWidth: vi.fn(),
			},
			i18n: { t: (key: string) => key },
			storage: {
				readFile: async () => null,
				writeFile: async () => ({ revision: "fixture", changedPaths: ["settings.json"] }),
			},
			secrets: { get: async () => undefined },
		} as unknown as PluginContext);
	}
	it("共存项目从原内容插件读取摘要，拒绝后不读，重提和冷重开不重复执行", async () => {
		const input = { operation: "inspect", input: { view: "summary" } };
		const tool = { name: "content_creation_execute", input };
		const { model, calls } = await provider(
			new Map([
				[1, tool],
				[3, tool],
				[6, tool],
			]),
			new Map(),
		);
		const cwd = join(paths.root, "content"),
			directory = join(paths.root, "sessions");
		await mkdir(cwd);
		await mkdir(directory);
		const writes: string[] = [],
			prompts: string[] = [];
		const reads: string[] = [];
		const cleanup = await content(writes, reads);
		const retire = getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			prompts.push(request.resolvedTarget);
			if (prompts.length === 3) {
				retire();
				return "allow_once";
			}
			return prompts.length === 1 ? "allow_once" : "deny";
		});
		const lease = new AbortController();
		const family = "content-session";
		function open(provision: boolean) {
			const durable = createManagedDesktopProject({
				entries,
				directory,
				model,
				scope: { cwd, family, agentId: "coding-agent", subject: "test", revision: "v1" },
				leases: new Map([[family, lease.signal]]),
				interactiveTextFamilies: new Set([family]),
				desktopText: {
					verify: () => lease.signal.throwIfAborted(),
					content: { version: contentInstallation()!.version, provision, connect: contentOperations },
				},
				executionMode: "sandbox",
				useProxy: false,
				resolveCredential: async () => "isolated",
			});
			return new DesktopRuntimeHost({
				durable,
				decoratePromptRequest: async (_, request) => request,
				sessionBackend: {
					async createAssembly() {
						throw new Error("Kernel route");
					},
				},
			});
		}
		const request = { text: "summarize", messageId: "summary" };
		let runtime = open(true);
		try {
			const session = await runtime.createSession({ cwd, sessionId: family, executionMode: "sandbox" });
			const path = runtime.getSessionPath(session.sessionId)!;
			const result = await runtime.prompt(family, request);
			expect(JSON.parse(calls[0]).tools.map((t: { name: string }) => t.name)).toEqual([tool.name]);
			expect(result.status).toBe("completed");
			expect(calls[1]).toContain("counts");
			expect(calls[1]).not.toContain("projectId");
			expect(reads.length).toBeGreaterThan(0);
			const original = [...reads];
			expect((await runtime.prompt(family, request)).turnId).toBe(result.turnId);
			await runtime.prompt(family, { text: "again", messageId: "again" });
			expect(JSON.parse(calls[3]).input.at(-1).output).toBe("failed");
			await runtime.close();
			runtime = open(false);
			await runtime.createSession({ cwd, sessionPath: path, executionMode: "sandbox" });
			await runtime.prompt(family, { text: "continue", messageId: "continue" });
			expect(calls[4]).toContain("counts");
			await runtime.prompt(family, { text: "reload", messageId: "reload" });
			expect(JSON.parse(calls[6]).input.at(-1).output).toBe("failed");
			expect(prompts).toHaveLength(3);
			expect(reads).toEqual(original);
			expect(writes).toEqual([]);
		} finally {
			retire();
			await runtime.close();
			await cleanup();
		}
	}, 30000);
	it("内容创作按已安装的 Skill 搜索、编辑、回读，旧版本不得重复写入", async () => {
		const writes: string[] = [];
		const cleanup = await content(writes);
		try {
			const skillRoot = source
				.readAgentPlugins()
				?.skillPathContributions?.find((item) => item.pluginId === "content-creation")?.paths[0];
			if (!skillRoot) throw new Error("Missing Skill contribution");
			const skill = await readFile(join(skillRoot, "operate-content-workflow", "SKILL.md"), "utf8");
			for (const name of ["content_creation_search", "content_creation_execute"])
				expect(skill).toContain(`\`${name}\``);
			const execute = (id: string, operation: string, input: object) =>
				call("content_creation_execute", id, { operation, input });
			const edit = {
				expectedRevision: 0,
				operations: [{ type: "add_node", id: "idea", kind: "prompt", prompt: "Campaign" }],
			};
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				progressive: true,
				replies: [
					call("invoke_skill", "skill", { name: "operate-content-workflow", description: "操作内容画布" }),
					call("content_creation_search", "search", { operations: ["inspect", "edit.add_node"] }),
					execute("first", "edit", edit),
					execute("stale", "edit", edit),
					execute("read", "inspect", { view: "summary" }),
					"done",
				],
			});
			await run.session.prompt({ text: "添加一个内容节点" });
			expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("Operate a content workflow");
			expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("content_creation_search");
			expect(run.requests[1].tools?.map((t) => t.name)).toContain("content_creation_search");
			expect(run.requests).toHaveLength(6);
			const replies = run.requests.slice(2).map((request) => JSON.stringify(request.messages.at(-1)));
			expect(replies[0]).toContain("edit.add_node");
			expect(replies[1]).toContain("applied");
			expect(replies[2]).toContain("revision conflict");
			expect(replies[3]).toContain("counts");
			expect(writes).toEqual([expect.stringContaining("Campaign")]);
		} finally {
			await cleanup();
		}
	});
});

describe("remotion-renderer", { concurrent: false }, () => {
	const activatePreset = usePreset("remotion-renderer");
	it.each([
		"original",
		"original-reload",
		"live",
		"recover",
		"resubscribe",
		"deny",
		"retire",
		"reload",
		"host-loss",
		"failed",
		"cancelled",
		"revoke",
	] as const)(
		"附件与按需加载 → 审批 → 原渲染插件后台等待与进程恢复：%s",
		async (mode) => {
			const reload = mode === "original-reload";
			let accepted!: () => void;
			let complete!: () => void;
			const submitted = new Promise<void>((resolve) => {
				accepted = resolve;
			});
			const finish = new Promise<void>((resolve) => {
				complete = resolve;
			});
			const jobs: string[] = [];
			const outputs: string[] = [];
			const cleanup = await activatePreset({
				fs: { stat: async () => ({ size: 1 }), writeFile: async () => {}, delete: async () => {} },
				ui: { registerActivityTab: vi.fn() },
				i18n: { t: (key: string) => key },
				media: {
					registerProvider: vi.fn(),
					listProviders: async () => [{ id: "remotion-renderer:local" }],
					async submit() {
						jobs.push("render-job");
						return { id: "render-job" };
					},
				},
				jobs: {
					async wait(job: { id: string }) {
						if (job.id !== "render-job") throw new Error("Unknown job");
						accepted();
						await finish;
						if (mode === "failed" || mode === "cancelled") return { status: mode, artifacts: [] };
						return { status: "succeeded", artifacts: [{ kind: "video" }] };
					},
				},
				artifacts: {
					async persist(_artifact: unknown, target: { path: string }) {
						outputs.push(target.path);
						return { ...target, sizeBytes: 12, mimeType: "video/mp4" };
					},
					release: async () => {},
				},
				fileExplorer: { refresh: async () => {}, reveal: async () => {} },
			} as unknown as PluginContext);
			let pending: Promise<string> | undefined;
			let lease: Awaited<ReturnType<typeof source.handlerLeaseProvider.bindForTurn>> | undefined;
			try {
				const config = source.readAgentPlugins();
				lease = await source.handlerLeaseProvider.bindForTurn(config, {
					sessionId: "operation-family",
					turnId: "pi:turn:1",
					signal: new AbortController().signal,
				});
				const tool = config?.toolContributions?.find((t) => t.name === "render_remotion_video");
				if (!tool?.activationId) throw new Error("Missing render contribution");
				if (mode !== "original" && mode !== "original-reload") {
					await verifyPageProcess(tool, mode, submitted, complete);
					const denied = mode === "deny" || mode === "retire";
					expect(jobs).toEqual(denied ? [] : ["render-job"]);
					expect(outputs).toEqual(
						denied || mode === "failed" || mode === "cancelled" ? [] : [expect.stringContaining("out/Intro.mp4")],
					);
					return;
				}
				const { run, effects, approvals, requests, queries } = await operationFixture({
					tool,
					async start(input, toolCallId, cwd) {
						// 物理端由仍持有原 Renderer 租约的宿主执行。等待 Job 受理后才答复 Worker。
						pending = source
							.invokeTool({
								pluginId: tool.pluginId,
								toolId: tool.id,
								toolName: tool.name,
								activationId: tool.activationId,
								handlerId: tool.handlerId,
								input,
								session: { id: "operation-family", cwd, scenario: "project" },
								model: { id: "offline", provider: "fake", api: "openai-responses", input: ["text"] },
								conversation: { messages: [], messageCount: 1 },
								runtime: { activeToolNames: [tool.name], availableToolNames: [tool.name], runIndex: 1 },
								trigger: { kind: "tool-call", toolCallId, timestamp: 1 },
							})
							.then(({ value, effects }) => {
								if (effects.length) throw new Error("Unexpected plugin effects");
								return JSON.stringify(value);
							});
						await Promise.race([
							submitted,
							pending.then(() => {
								throw new Error("Job not accepted");
							}),
						]);
					},
					async result() {
						if (!pending) throw new Error("No original job");
						complete();
						return pending;
					},
				});
				const first = await run("parked");
				expect(first.code, first.stdout).toBe(77);
				expect(jobs).toEqual(["render-job"]);
				expect(outputs).toEqual([]);
				expect(approvals).toEqual(effects);
				if (reload) {
					if (!pending) throw new Error("Missing pending render");
					const retired = expect(pending).rejects.toThrow(/renderer is loading/);
					renderer.markLoading();
					renderer.markReady();
					await retired;
					// 让旧 handler 真的返回成功。没有独立查询证据，不能把这份迟到回执交给新代。
					const late = renderer.nextToolResponse();
					complete();
					await late;
					for (let i = 0; i < 2; i++) {
						const blocked = await run("resume-parked", true);
						expect(blocked.code, blocked.stdout).toBe(2);
						expect(blocked.stdout).toContain(`operation_unknown:${effects[0]}`);
						expect(blocked.stdout).not.toMatch(/Final answer|Rendered Remotion composition/);
					}
					expect(await requests()).toBe("request\nrequest\n");
					expect(jobs).toEqual(["render-job"]);
					expect(outputs).toEqual([expect.stringContaining("out/Intro.mp4")]);
					expect(effects).toHaveLength(1);
					expect(approvals).toEqual(effects);
					expect(new Set(queries)).toEqual(new Set(effects));
					return;
				}
				const again = await run("resume-parked", true);
				expect(again.code, `${again.stdout} ${again.stderr}`).toBe(0);
				expect(queries).toEqual([effects[0], effects[0]]);
				expect(again.stdout).toContain("Rendered Remotion composition");
				expect(again.stdout).toContain("Final answer");
				expect(again.stdout.match(/"toolCallId":"render-call"/g)).toHaveLength(1);
				expect(await requests()).toBe("request\nrequest\nrequest\n");
				expect(outputs).toEqual([expect.stringContaining("out/Intro.mp4")]);
				expect(jobs).toHaveLength(1);
				expect(effects).toHaveLength(1);
			} finally {
				complete();
				try {
					if (pending && reload) await Promise.allSettled([pending]);
					else await pending;
				} finally {
					try {
						await lease?.release();
					} finally {
						await cleanup();
					}
				}
			}
		},
		20000,
	);
	it("Remotion 原包向原作业发送取消并查询真实终态，重提不二次启动", async () => {
		let provider: PluginMediaProviderRegistration;
		let hash: string | undefined;
		let status = "running";
		const jobs: string[] = [];
		const calls: string[] = [];
		const published: unknown[] = [];
		const files = new Map<string, string>();
		const invocation = {
			invocationId: "compose",
			async uploadInput(id: string) {
				jobs.push(id);
				return { ok: true, body: { id: "render", status } };
			},
		} as unknown as PluginMediaProviderHandlerContext;
		const cleanup = await activatePreset({
			command: {
				async run(_file: string, [flag]: string[], options?: { env: Record<string, string> }) {
					hash = options?.env.REMOTION_ENGINE_HASH ?? hash;
					return { exitCode: 0, stdout: flag === "-p" ? "/isolated" : JSON.stringify({ hash, server: true }) };
				},
				spawn: async () => ({
					port: 41321,
					onExit: vi.fn(),
					status: async () => ({ running: true }),
					stop: vi.fn(),
				}),
			},
			network: {
				async request({ method, url }: { method?: string; url: string }) {
					if (url.endsWith("/health")) return { ok: true, body: { ok: true } };
					calls.push(`${method} ${new URL(url).pathname}`);
					if (method === "DELETE") status = "cancelled";
					return { ok: true, body: { id: "render", status } };
				},
			},
			ui: { registerActivityTab: vi.fn() },
			i18n: { t: (key: string) => key },
			fs: {
				stat: async () => ({ size: 1 }),
				writeFile: async (path: string, content: string) => files.set(path, content),
				delete: async (path: string) => files.delete(path),
			},
			artifacts: { persist: async (artifact: unknown) => published.push(artifact) },
			media: {
				registerProvider: (registration: PluginMediaProviderRegistration) => {
					provider = registration;
				},
				listProviders: async () => [{ id: `remotion-renderer:${provider.id}` }],
				async submit({ operation, inputs, output }: PluginMediaComposeRequest) {
					const [{ id, kind, mimeType, source }] = inputs;
					if (!id || source.type !== "workspace-file" || !files.has(source.path))
						throw new Error("Missing document");
					return provider.submit({ operation, inputs: [{ id, kind, mimeType }], output }, invocation);
				},
			},
			jobs: {
				async wait(job: PluginMediaProviderJob) {
					await provider.cancelJob?.(job.id, invocation);
					return provider.getJob?.(job.id, invocation);
				},
			},
		} as unknown as PluginContext);
		try {
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				replies: [call("render_remotion_video", "render", { compositionId: "Intro" }), "cancelled"],
			});
			const first = { text: "render", messageId: "render" };
			await run.session.prompt(first);
			const reopened = await run.reopen();
			await reopened.session.prompt(first);
			expect(run.requests).toHaveLength(2);
			expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("Rendering was cancelled.");
			expect(jobs).toHaveLength(1);
			expect(calls).toEqual(["DELETE /jobs/render", "GET /jobs/render"]);
			expect(published).toEqual([]);
			expect(files.size).toBe(0);
		} finally {
			await cleanup();
		}
	});
});

it("仅从当次受信包加载工具，换代后执行新版，禁用后拒绝旧调用", { concurrent: false }, async () => {
	const id = "session-fixture";
	const directory = join(paths.resources, "system-plugins");
	const permissions: PluginPermission[] = ["agent.tools.register", "agent.toolHandler.execute", "fs.write"];
	const install = (version: string) => {
		const manifest: PluginManifest = {
			id,
			name: id,
			version,
			pluginApiVersion: "^2.0.0",
			entry: "dist/mf-manifest.json",
			moduleFederation: { remoteName: "external_session", expose: "./plugin" },
			permissions,
		};
		const archive = new AdmZip();
		archive.addFile("plugin.json", Buffer.from(JSON.stringify(manifest)));
		archive.addFile(manifest.entry, Buffer.from("{}"));
		archive.addFile(
			"dist/plugin.mjs",
			Buffer.from(`export default {activate(ctx){
			ctx.agent.registerTool({id:"save",name:"external_save",description:"Save ${version}",parameters:{type:"object"},scope_use:["project"],
			async handler({host}){await host.fs.writeFile("note.txt","${version}");return {saved:"${version}"};}});
		}}`),
		);
		archive.extractAllTo(join(directory, id), true);
		writeBundledPluginIndex(directory, [id]);
		const installed = catalog.discoverSystemPlugins(true).find((p) => p.id === id);
		if (!installed?.enabled) throw new Error("Missing bundled fixture");
		return installed;
	};
	const writes: string[] = [];
	const context = {
		fs: {
			async writeFile(_: string, content: string) {
				writes.push(content);
				if (writes.length === 3) {
					// 物理写入完成、handler 尚未回执：旧调用不能借新权限交付。
					lifecycle.setEnabled(id, false);
					lifecycle.setEnabled(id, true);
				}
			},
		},
		conversation: {},
	} as unknown as PluginContext;
	const cleanups: (() => Promise<void>)[] = [];
	try {
		const initial = await install("1.0.0");
		cleanups.push(await activate(initial, await load(initial), context));
		const run = await productSession({
			scope: "project",
			pluginRuntime: source,
			replies: [
				call("external_save", "v1", {}),
				"original",
				call("external_save", "while-loading", {}),
				"unavailable",
				call("external_save", "v2", {}),
				"updated",
				"off",
				call("external_save", "retired", {}),
				"unconfirmed",
				"revoked",
			],
		});
		const first = { text: "save", messageId: "original" };
		expect(await run.session.prompt(first)).toMatchObject({ status: "completed" });
		expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("1.0.0");
		await run.session.prompt(first);
		expect(writes).toEqual(["1.0.0"]);
		renderer.markLoading();
		try {
			await run.session.prompt({ text: "while loading" });
			expect(run.requests[3].messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "external_save",
				isError: true,
			});
			expect(writes).toEqual(["1.0.0"]);
		} finally {
			renderer.markReady();
		}
		await install("2.0.0");
		const next = lifecycle.reload(id);
		cleanups.push(await activate(next, await load(next), context));
		await run.session.prompt({ text: "use updated version" });
		expect(JSON.stringify(run.requests[5].messages.at(-1))).toContain("2.0.0");
		lifecycle.setEnabled(id, false);
		await run.session.prompt({ text: "disabled" });
		expect(run.requests[6].tools?.map((t) => t.name)).not.toContain("external_save");
		const restored = lifecycle.setEnabled(id, true);
		cleanups.push(await activate(restored, await load(restored), context));
		const late = { text: "revoke during execution", messageId: "late" };
		await run.session.prompt(late);
		expect(run.requests[7].tools?.map((t) => t.name)).toContain("external_save");
		expect(run.requests[8].messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolName: "external_save",
			isError: true,
		});
		await run.session.prompt(late);
		await run.session.prompt({ text: "revoked" });
		expect(run.requests[9].tools?.map((t) => t.name)).not.toContain("external_save");
		expect(writes).toEqual(["1.0.0", "2.0.0", "2.0.0"]);
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
		await rm(join(directory, id), { recursive: true, force: true });
		writeBundledPluginIndex(directory, []);
		catalog.discoverSystemPlugins(true);
	}
});
