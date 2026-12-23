import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { codingAgentSessionShardPath } from "@tengen/coding-agent/bootstrap";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import type { BrowserWindow } from "electron";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { DesktopConversationService } from "../conversations/desktop-conversation-service.js";
import { parsePromptRequest } from "../conversations/prompt-request-schema.js";
import { readDesktopSessionState } from "../conversations/session-hydration.js";
import { writeModelsConfig } from "../models/model-settings-service.js";
import { chooseCoexistProject } from "./coexist-project.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { entries, provider } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";

const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises"),
		path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "coexist-chat-"));
	vi.stubEnv("TENGEN_HOME", home);
	vi.stubEnv("TENGEN_CODING_AGENT_DIR", path.join(home, "agent"));
	return {
		home,
		settings: {
			projects: [] as { path: string }[],
			archivedProjects: [],
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			experimental: { tengenCli: true },
		},
	};
});
vi.mock("../ipc/fs.js", () => ({ allowProjectRoot() {}, readDesktopConfig: async () => state.settings }));
vi.mock("../config/desktop-config-store.js", async (original) => ({
	...(await original<object>()),
	readConfigSync: () => state.settings,
}));
const external = vi.hoisted(() => ({
	cwd: "",
	confirm: 1,
	appName: "tengen2",
	changed: new Set<() => void>(),
	secrets: 0,
}));
vi.mock("electron", () => ({
	app: {
		get isPackaged() {
			return !!process.resourcesPath;
		},
		get name() {
			return external.appName;
		},
		getPath: () => state.home,
		getAppPath: () => state.home,
		getVersion: () => "1.0.0",
	},
	BrowserWindow: { getAllWindows: () => [] },
	dialog: {
		showOpenDialog: async () => ({ filePaths: [external.cwd] }),
		showMessageBox: async () => ({ response: external.confirm }),
	},
}));
vi.mock("../models/model-credential-store.js", () => ({
	getDesktopModelCredentialStore: () => ({
		has: () => true,
		get: () => {
			external.secrets++;
			return "isolated";
		},
	}),
}));
vi.mock("../models/model-settings-host.js", () => ({
	onDesktopModelSettingsChanged: (listener: () => void) => {
		external.changed.add(listener);
		return () => external.changed.delete(listener);
	},
}));
vi.mock("../builtin-browser/index.js", () => ({
	getBuiltinBrowserHost: () => undefined,
	createBuiltinBrowserAgentToolSource: () => ({}),
}));
vi.mock("@tengen/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({ monitorRuntimeSession() {} }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: async () => {},
	getAvailableMacosSandboxExecPath: () => undefined,
}));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../plugins/plugin-catalog.js", () => ({ pluginAgentContributionService: {} }));
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(state.home, { recursive: true, force: true, maxRetries: 3 });
});

async function fixture(name: string) {
	const cwd = join(state.home, name),
		directory = codingAgentSessionShardPath(cwd);
	await mkdir(cwd);
	await mkdir(directory, { recursive: true });
	state.settings.projects.push({ path: cwd });
	const server = await provider(new Map(), new Map());
	const lease = new AbortController();
	const kernel: string[] = [];
	function open() {
		const durable = createManagedDesktopProject({
			entries,
			directory,
			model: server.model,
			scope: { family: "first", subject: "test", revision: "v1", cwd, agentId: "coding-agent" },
			leases: new Map([
				["first", lease.signal],
				["next", lease.signal],
			]),
			interactiveTextFamilies: new Set(["first", "next"]),
			desktopText: { verify: () => lease.signal.throwIfAborted() },
			executionMode: "sandbox",
			useProxy: false,
			resolveCredential: async () => "isolated",
		});
		const runtime = new DesktopRuntimeHost({
			durable,
			decoratePromptRequest: async (_, input) => ({
				...input,
				context: [{ type: "space_sibling_projects", content: "another-project", modelVisible: true }],
			}),
			sessionBackend: {
				async createAssembly(request) {
					kernel.push(request.cwd!);
					throw new Error("Kernel route");
				},
			},
		});
		onTestFinished(() => runtime.close());
		return { runtime, service: new DesktopConversationService(runtime) };
	}
	const config = { cwd, scenario: "project" as const, executionMode: "sandbox" as const };
	return { ...server, config, kernel, directory, open, lease };
}
const input = (text: string) =>
	parsePromptRequest({ messageId: `user-${text}`, text, modelKey: "local/offline", streamingBehavior: "followUp" });

it("桌面项目新建、发送、退出后从列表仅凭路径重开，原键重提不重复派发", async () => {
	const { config, open, calls, kernel, directory } = await fixture("日常项目");
	const first = open();
	const session = await first.service.createSession(config, "conversation", "interactive");
	expect(session.sessionPath).toMatch(/session\.sqlite$/);
	expect(readDesktopSessionState(first.runtime, session.sessionId, session.profile)).toMatchObject({
		agentMode: "work",
		scenario: "project",
		executionMode: "sandbox",
	});
	const outcome = await first.service.promptInteractiveSession(session.sessionId, input("hello"), config.cwd);
	expect(outcome.status).toBe("completed");
	expect(calls[0]).toContain("Work Mode");
	expect(calls[0]).not.toContain("another-project");
	await first.runtime.close();
	const second = open();
	const [row] = await second.service.listSessions(config.cwd);
	expect(row).toMatchObject({ path: session.sessionPath, access: { readHistory: true, resume: true } });
	const restored = await second.service.createSession(
		{ ...config, sessionPath: row.path },
		"conversation",
		"interactive",
	);
	expect(restored.sessionId).toBe(session.sessionId);
	expect(second.runtime.getMessages(restored.sessionId)).toHaveLength(2);
	expect((await second.service.promptInteractiveSession(restored.sessionId, input("hello"))).turnId).toBe(
		outcome.turnId,
	);
	expect((await second.service.promptInteractiveSession(restored.sessionId, input("again"))).status).toBe("completed");
	expect(calls[1]).toContain("result-1");
	const next = await second.service.createSession(config, "conversation", "interactive");
	expect(next.sessionId).not.toBe(restored.sessionId);
	expect(second.runtime.getMessages(next.sessionId)).toEqual([]);
	await expect(second.service.createSession(config, "conversation", "interactive")).rejects.toThrow();
	expect((await readdir(directory)).filter((f) => f.endsWith(".pi"))).toHaveLength(2);
	expect(kernel).toEqual([]);
	expect(calls).toHaveLength(2);
}, 30000);

it("拒绝窗口换身份、全访问和未授权模型，失败不占用名额也不回退", async () => {
	const { config, open, calls, kernel, lease } = await fixture("拒绝");
	const { service, runtime } = open();
	for (const override of [
		{ sessionId: "first" },
		{ executionMode: "full-access" as const },
		{ agentMode: "coding" },
		{ enableBackgroundTasks: true },
		{ scenario: "conversation" as const },
	]) {
		await expect(service.createSession({ ...config, ...override }, "conversation", "interactive")).rejects.toThrow(
			"managedProjectRejected",
		);
	}
	const s = await service.createSession(config, "conversation", "interactive");
	for (const extra of [{ modelKey: "local/other" }, { reasoning: "high" }, { metadata: { unattended: true } }])
		await expect(
			service.promptInteractiveSession(s.sessionId, { ...input("forbidden"), ...extra }),
		).rejects.toThrow();
	expect(runtime.getMessages(s.sessionId)).toEqual([]);
	lease.abort();
	await expect(service.promptInteractiveSession(s.sessionId, input("late"))).rejects.toThrow();
	await expect(service.createSession(config, "conversation", "interactive")).rejects.toThrow();
	expect(calls).toEqual([]);
	expect(kernel).toEqual([]);
}, 20000);

it("同项目并发新建分配独立身份，旧记录和其他项目仍走原后端", async () => {
	const { config, open, kernel, directory } = await fixture("并发新建");
	const { service } = open();
	const create = () => service.createSession(config, "conversation", "interactive");
	const sessions = await Promise.all([create(), create()]);
	expect(new Set(sessions.map((s) => s.sessionId)).size).toBe(2);
	expect(new Set(sessions.map((s) => s.sessionPath)).size).toBe(2);
	const native = new FileConversationRepository({ rootDir: directory });
	await native.create({ sessionId: "native", cwd: config.cwd, createdAt: 1 });
	const sessionPath = native.resolveConversationPath("native");
	await native.close();
	await expect(service.createSession({ ...config, sessionPath }, "conversation", "interactive")).rejects.toThrow(
		"Kernel route",
	);
	const other = join(state.home, "未选择");
	await expect(service.createSession({ ...config, cwd: other }, "conversation", "interactive")).rejects.toThrow(
		"Kernel route",
	);
	expect(kernel).toEqual([config.cwd, other]);
}, 20000);

it("窗口用相同固定模型排队，停止首轮后保留可继续的原队列", async () => {
	const { config, open, held, calls } = await fixture("排队");
	const { service, runtime } = open();
	const { sessionId } = await service.createSession(config, "conversation", "interactive");
	held.add(1);
	const running = service.promptInteractiveSession(sessionId, input("first"));
	try {
		await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
		const queued = await service.promptInteractiveSession(sessionId, input("next"));
		expect(queued.status).toBe("queued");
		expect(await service.promptInteractiveSession(sessionId, input("next"))).toMatchObject({
			queueItemId: queued.queueItemId,
		});
	} finally {
		await runtime.abort(sessionId);
	}
	expect((await running).status).toBe("cancelled");
	await runtime.resumeQueue(sessionId);
	await expect
		.poll(() => runtime.getMessages(sessionId).at(-1), { timeout: 5000 })
		.toMatchObject({ role: "assistant", content: [{ text: "result-2" }] });
	expect(calls).toHaveLength(2);
}, 20000);

it("共存版原生选择经共享运行时真实创建窗口会话，配置变更撤权并在退出时注销", async () => {
	const { config, model, calls, directory } = await fixture("共享装配");
	external.cwd = config.cwd;
	const native = new FileConversationRepository({ rootDir: directory });
	await native.create({ sessionId: "native", cwd: config.cwd, createdAt: 1 });
	const nativePath = native.resolveConversationPath("native");
	await native.close();
	await writeModelsConfig({
		defaultModel: "local/offline",
		providers: {
			local: {
				api: model.api,
				baseUrl: model.baseUrl,
				credentialRef: "fixture",
				useProxy: false,
				models: [{ id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
			},
		},
	});
	const resourcesPath = join(state.home, "resources");
	await cp(entries, join(resourcesPath, "coding-agent", "dist"), { recursive: true });
	const window = { isDestroyed: () => false } as BrowserWindow;
	const host = Object.create(process);
	Object.defineProperties(host, {
		platform: { value: "win32" },
		execPath: { value: "C:\\test\\tengen2.exe" },
		resourcesPath: { value: resourcesPath },
	});
	vi.stubGlobal("process", host);
	const project = await (async () => {
		try {
			external.appName = "Tengen";
			await expect(chooseCoexistProject(window)).rejects.toThrow(/identity/);
			external.appName = "tengen2";
			expect(await chooseCoexistProject(window)).toBeUndefined();
			expect(external.secrets).toBe(0);
			external.confirm = 0;
			return await chooseCoexistProject(window);
		} finally {
			vi.unstubAllGlobals();
		}
	})();
	const shared = await import("../runtime.js");
	shared.bindSharedRuntimeProject(project!);
	const runtime = shared.getSharedRuntime();
	try {
		expect(shared.getSharedRuntime()).toBe(runtime);
		expect(() => shared.bindSharedRuntimeProject(project!)).toThrow();
		const service = new DesktopConversationService(runtime);
		const session = await service.createSession(config, "conversation", "interactive");
		expect((await service.promptInteractiveSession(session.sessionId, input("hello"))).status).toBe("completed");
		const rows = await service.listSessions(config.cwd);
		expect(rows.map((row) => row.path)).toEqual(expect.arrayContaining([nativePath, session.sessionPath]));
		expect(await service.resolveSessionAccess(config.cwd, nativePath)).toMatchObject({
			readHistory: true,
			resume: true,
		});
		for (const changed of external.changed) changed();
		await expect(service.promptInteractiveSession(session.sessionId, input("retired"))).rejects.toThrow();
		expect(calls).toHaveLength(1);
	} finally {
		shared.beginSharedRuntimeShutdown();
		await shared.disposeSharedRuntime();
	}
	expect(external.changed.size).toBe(0);
}, 30000);
