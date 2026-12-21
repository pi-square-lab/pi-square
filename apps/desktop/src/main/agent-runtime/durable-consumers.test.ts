import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { RemoteRequest } from "@tengen/remote-control";
import * as atomic from "@tengen/toolkit/atomic-write";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { batchSessionBinding, subscribeBatchTaskEvents } from "../batch-tasks/batch-task-executor.js";
import { BatchTaskService } from "../batch-tasks/batch-task-service.js";
import type { BatchTaskState } from "../batch-tasks/batch-task-state.js";
import type { BatchTask } from "../batch-tasks/batch-task-storage.js";
import * as conversationServices from "../conversations/desktop-conversation-service.js";
import { DesktopUserQuestionBroker } from "../conversations/user-question-broker.js";
import { DesktopRemoteMirror } from "../remote-control/desktop-remote-mirror.js";
import { SchedulerService } from "../scheduler/scheduler-service.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { createManagedDesktopProject } from "./managed-project.js";

// Scheduler 模块在加载时锁定持久化目录，必须先于产品依赖隔离。
const root = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".consumers-"));
	vi.stubEnv("TENGEN_HOME", path.join(root, "home"));
	return root;
});
const settings = vi.hoisted(() => ({
	workspacePath: "",
	defaultExecutionMode: "sandbox",
	projects: [] as { path: string; name: string }[],
	archivedProjects: [],
}));
vi.mock("../ipc/fs.js", () => ({
	allowProjectRoot() {},
	readDesktopConfig: async () => settings,
	updateDesktopConfig: async (change: (previous: typeof settings) => typeof settings) =>
		Object.assign(settings, change(settings)),
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession() {},
	recordBatchProjectCreated() {},
	recordBatchRunStarted() {},
	recordAutomationRunStarted() {},
	recordAutomationTaskCreated() {},
}));
vi.mock("../runtime.js", () => ({ getSharedRuntime: vi.fn() }));
const checkSandbox = vi.hoisted(() => vi.fn(async (): Promise<void> => {}));
vi.mock("../sandbox/capability.js", () => ({ assertSandboxAvailableForMode: checkSandbox }));
vi.mock("../webhook/index.js", () => ({ getWebhookManager: vi.fn() }));
vi.mock("../plugins/plugin-catalog.js", () => ({ pluginAgentContributionService: {} }));

vi.mock("../config/desktop-config-store.js", async (original) => ({
	...(await original<object>()),
	readConfigSync: () => settings,
}));
vi.mock("../ipc/scheduler.js", () => ({ emitTaskEvent() {} }));
vi.mock("../notifications/index.js", () => ({ recordSessionAttention() {} }));
vi.mock("../models/model-settings-host.js", () => ({ getDesktopModelSettingsService: vi.fn() }));
vi.mock("../scheduler/automation-notifier.js", () => ({ notifyAutomationFinished: async () => undefined }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));

let entries: string;
beforeAll(async () => {
	entries = join(root, "entries");
	for (const name of ["text-host", "text-worker", "durable-directory"]) {
		await promisify(execFile)(process.execPath, [
			resolve(import.meta.dirname, "../../../../cli-host/scripts/compile-standalone.mjs"),
			"--entry",
			name,
			"--outfile",
			join(entries, `${name}.mjs`),
		]);
	}
}, 60000);
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

// 只替换外部模型。传输、执行、目录、会话和任务状态均走生产实现。
async function fixture() {
	const workspace = await mkdtemp(join(root, "project-"));
	settings.workspacePath = workspace;
	settings.projects = [];
	const calls: string[] = [];
	let hold = false;
	const server = createServer(async (req, res) => {
		let input = "";
		for await (const chunk of req) input += chunk;
		if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer isolated")
			return res.writeHead(403).end();
		calls.push(input);
		const n = calls.length;
		const text = `result-${n}`;
		const item = {
			type: "message",
			id: `msg_${n}`,
			role: "assistant",
			content: [{ type: "output_text", text, annotations: [] }],
			status: "completed",
		};
		const emit = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
		res.writeHead(200, { "content-type": "text/event-stream" });
		emit({
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		});
		emit({
			type: "response.content_part.added",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		});
		emit({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text });
		if (hold) return;
		emit({ type: "response.output_item.done", output_index: 0, item });
		emit({
			type: "response.completed",
			response: {
				id: `resp_${n}`,
				object: "response",
				status: "completed",
				output: [],
				usage: { input_tokens: 8, output_tokens: 3 },
			},
		});
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback address");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	const runtimes: DesktopRuntimeHost[] = [];
	const lease = new AbortController();
	onTestFinished(async () => {
		try {
			for (const runtime of runtimes) await runtime.close();
		} finally {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		}
		const files = await readdir(workspace, { recursive: true });
		expect(files.filter((file) => file.endsWith(".jsonl"))).toEqual([]);
	});
	function open(cwd: string, directory: string, task?: BatchTask) {
		const family = task?.id ?? "family";
		const durable = createManagedDesktopProject({
			entries,
			directory,
			executionMode: "sandbox",
			scope: { cwd, family, agentId: "coding-agent", subject: "test", revision: "v1" },
			leases: new Map([[family, lease.signal]]),
			model: {
				provider: "local",
				id: "offline",
				api: "openai-responses",
				baseUrl,
				input: ["text"],
				name: "Local",
				reasoning: false,
				contextWindow: 32000,
				maxTokens: 256,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			resolveCredential: async () => "isolated",
			useProxy: false,
			batch: task && batchSessionBinding(task),
		});
		const runtime = new DesktopRuntimeHost({
			durable,
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel");
				},
			},
			decoratePromptRequest: async (_, request) => request,
		});
		runtimes.push(runtime);
		return runtime;
	}
	return {
		workspace,
		calls,
		open,
		lease,
		pauseStream(value: boolean) {
			hold = value;
		},
	};
}

async function batchFixture() {
	const f = await fixture();
	const source = join(f.workspace, "input");
	await mkdir(source);
	let runtime: DesktopRuntimeHost;
	const service = new BatchTaskService(() => runtime);
	const project = await service.createProject({
		name: "batch",
		folders: [source],
		concurrency: 1,
		prompt: "original-request",
		executionMode: "sandbox",
		modelKey: "local/offline",
	});
	const task = project.tasks[0];
	const directory = join(project.id, ".tengen", "sessions");
	const open = () => {
		runtime = f.open(task.cwd, directory, task);
		return runtime;
	};
	const events: string[] = [];
	onTestFinished(
		subscribeBatchTaskEvents((event) => {
			if (event.taskId === task.id) events.push(event.type);
		}),
	);
	async function state() {
		const raw = await readFile(join(project.id, ".tengen", "task-states.json"), "utf8").catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
			throw error;
		});
		if (!raw) return;
		return JSON.parse(raw)[task.id] as BatchTaskState | undefined;
	}
	return { ...f, service, task, directory, project, open, events, state };
}

it("Batch 按真实任务签发，暂停后重开同一会话只发送一次继续，撤权后不回退", async () => {
	const { service, project, task, open, calls, pauseStream, events, state, lease, directory } = await batchFixture();
	const first = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(async () => calls.length || (await state())?.error, { timeout: 10000 }).toBe(1);
	expect(calls[0]).toContain("original-request");
	expect(calls[0]).toContain("批量任务上下文");
	await first.abort(task.id);
	await expect.poll(state, { timeout: 5000 }).toMatchObject({ status: "paused", sessionId: task.id });
	const path = (await state())!.sessionPath!;
	await first.close();
	pauseStream(false);
	const second = open();
	await service.resumeTask(project.id, task.id, "continue-request");
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed", sessionPath: path });
	expect(events).toEqual(["task.started", "task.paused", "task.started", "task.completed"]);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("continue-request");
	expect(calls[1]).toContain("批量任务上下文");
	expect(await second.listSessions(task.cwd, directory)).toMatchObject([{ id: task.id, path }]);
	await second.close();
	const third = open();
	await service.initialize();
	expect(JSON.stringify(await third.readDesktopHistory(path)).match(/continue-request/g)).toHaveLength(1);
	lease.abort();
	await expect(third.readDesktopHistory(path)).rejects.toThrow();
	expect(calls).toHaveLength(2);
}, 30000);

it("受管 Batch 停止时先取消；删除不获准则保留暂停状态、产物和同一路径", async () => {
	const { service, project, task, open, calls, pauseStream, state, events, lease } = await batchFixture();
	const runtime = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	const path = runtime.getSessionPath(task.id);
	expect(path).toMatch(/session\.sqlite$/);
	const artifact = join(task.cwd, "answer.txt");
	await writeFile(artifact, "partial");
	await expect(service.stopTask(project.id, task.id)).rejects.toThrow("does not support delete");
	await expect.poll(state).toMatchObject({ status: "paused", sessionId: task.id, sessionPath: path });
	expect(runtime.getRunningSessionPaths()).toEqual([]);
	await expect(service.retryTask(project.id, task.id)).rejects.toThrow("does not support delete");
	await expect(service.resetProject(project.id)).rejects.toThrow("does not support delete");
	expect(await readFile(artifact, "utf8")).toBe("partial");
	expect(events).toEqual(["task.started", "task.paused"]);
	lease.abort();
	await service.resumeTask(project.id, task.id, "revoked-request");
	await expect.poll(state, { timeout: 5000 }).toMatchObject({ status: "failed", sessionPath: path });
	expect(calls).toHaveLength(1);
	expect(events).toEqual(["task.started", "task.paused", "task.failed"]);
}, 20000);

it("首次改名未返回时停止，旧链不得重新启动、覆盖暂停或清除产物", async () => {
	const { service, project, task, open, calls, state, events } = await batchFixture();
	const runtime = open();
	const gate = new EventEmitter();
	const reached = once(gate, "renamed");
	const rename = runtime.renameSessionById.bind(runtime);
	vi.spyOn(runtime, "renameSessionById").mockImplementationOnce(async (...args) => {
		await rename(...args);
		gate.emit("renamed");
		await once(gate, "release");
	});
	await service.runTask(project.id, task.id);
	await reached;
	const path = runtime.getSessionPath(task.id);
	const artifact = join(task.cwd, "in-progress.txt");
	await writeFile(artifact, "protected");
	const [stop] = await Promise.allSettled([service.stopTask(project.id, task.id)]);
	gate.emit("release");
	// 让被挂起的改名完成；读取服务状态时旧链已有机会恢复运行。
	await service.getProject(project.id);
	expect(events).toEqual(["task.paused"]);
	expect(stop).toMatchObject({
		status: "rejected",
		reason: expect.objectContaining({ message: expect.stringContaining("does not support delete") }),
	});
	expect(await state()).toMatchObject({ status: "paused", sessionId: task.id, sessionPath: path });
	expect(await readFile(artifact, "utf8")).toBe("protected");
	expect(calls).toHaveLength(0);
}, 20000);

it("恢复沙盒检查失败仍保留原身份和路径，不能通过重试抹除授权绑定", async () => {
	const { service, project, task, open, calls, pauseStream, state } = await batchFixture();
	const runtime = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	const path = runtime.getSessionPath(task.id);
	await runtime.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	checkSandbox.mockRejectedValueOnce(new Error("sandbox unavailable"));
	await service.resumeTask(project.id, task.id, "blocked");
	await expect.poll(state).toMatchObject({ status: "failed", error: "sandbox unavailable" });
	expect(await state()).toMatchObject({ sessionId: task.id, sessionPath: path });
	await expect(service.retryTask(project.id, task.id)).rejects.toThrow("does not support delete");
	expect(calls).toHaveLength(1);
}, 20000);

it("受管项目暂停并关闭宿主后，删除项目不得绕过族保护", async () => {
	const { service, project, task, open, calls, pauseStream, state } = await batchFixture();
	const runtime = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	await runtime.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	const path = (await state())!.sessionPath!;
	await runtime.close();
	open();
	await expect(service.deleteProject(project.id)).rejects.toThrow("does not support delete");
	expect(existsSync(path)).toBe(true);
	expect(await service.listProjects()).toMatchObject([{ id: project.id }]);
}, 20000);

it("未登记的会话目录阻止项目删除和重置，空项目仍可正常删除", async () => {
	const { service, project, directory, open } = await batchFixture();
	open();
	const orphan = join(directory, "unknown.pi");
	await mkdir(orphan);
	await expect(service.deleteProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
	await expect(service.resetProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
	expect(existsSync(orphan)).toBe(true);
	await rm(orphan, { recursive: true });
	await expect(service.deleteProject(project.id)).resolves.toMatchObject({ status: "accepted" });
	expect(existsSync(project.id)).toBe(false);
});

it("受管首次原子写失败不派发，后续失败状态仍能提交原会话身份", async () => {
	const { service, project, task, open, calls, state, events } = await batchFixture();
	const runtime = open();
	const write = atomic.atomicWriteJSONAsync;
	const target = join(project.id, ".tengen", "task-states.json");
	let fail = true;
	const writer = vi.spyOn(atomic, "atomicWriteJSONAsync").mockImplementation(async (path, value) => {
		if (fail && path === target) {
			fail = false;
			throw new Error("simulated storage failure");
		}
		await write(path, value);
	});
	onTestFinished(() => writer.mockRestore());
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 8000 }).toMatchObject({
		status: "failed",
		sessionId: task.id,
		error: "simulated storage failure",
	});
	expect((await state())?.sessionPath).toBe(runtime.getSessionPath(task.id));
	expect(events).toEqual(["task.failed"]);
	expect(calls).toHaveLength(0);
}, 15000);

it("受管首次派发和暂停回执前已在磁盘保存同一身份", async () => {
	const { service, project, task, open, calls, pauseStream } = await batchFixture();
	const runtime = open();
	const snapshots: unknown[] = [];
	const file = join(project.id, ".tengen", "task-states.json");
	onTestFinished(
		subscribeBatchTaskEvents((event) => {
			if (event.taskId === task.id && (event.type === "task.started" || event.type === "task.paused"))
				snapshots.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8"))[task.id] : undefined);
		}),
	);
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	await runtime.abort(task.id);
	await expect.poll(() => snapshots.length).toBe(2);
	const identity = { sessionId: task.id, sessionPath: runtime.getSessionPath(task.id) };
	expect(snapshots).toMatchObject([
		{ ...identity, status: "running" },
		{ ...identity, status: "paused" },
	]);
}, 20000);

it.each([
	{ executionMode: "full-access" as const },
	{ modelKey: "local/other" },
	{ skill: { name: "unbound", type: "skill" as const } },
])(
	"受管 Batch 拒绝未绑定选项 %j，不降权或另发普通文本",
	async (patch) => {
		const { service, task, project, open, calls, state } = await batchFixture();
		open();
		await service.updateProject(project.id, patch);
		await service.runTask(project.id, task.id);
		await expect.poll(state, { timeout: 8000 }).toMatchObject({
			status: "failed",
			...("executionMode" in patch
				? { error: "Unsupported Durable execution mode" }
				: {
						sessionId: task.id,
						sessionPath: expect.stringMatching(/session\.sqlite$/),
						error: expect.stringMatching(/.+/),
					}),
		});
		expect((await state())?.error).not.toContain("Unexpected Kernel");
		expect(calls).toHaveLength(0);
	},
	15000,
);

function mirrorFor(runtime: DesktopRuntimeHost, cwd: string) {
	const events: unknown[] = [];
	const unused = async (): Promise<never> => {
		throw new Error("Unexpected external request");
	};
	const mirror = new DesktopRemoteMirror({
		runtime,
		conversations: new conversationServices.DesktopConversationService(runtime),
		questions: new DesktopUserQuestionBroker(),
		listProjects: async () => [{ cwd, name: "project" }],
		listSkills: async () => [],
		conversationCwd: join(root, "conversation"),
		conversationLabel: "Conversation",
		isConversationCwd: () => false,
		emit: async (_, payload) => {
			events.push(payload);
		},
		deviceStatus: () => ({ deviceName: "test", lanEndpoints: [], relayEnabled: false, runningSessionCount: 0 }),
		saveUpload: unused,
		files: { list: unused, stat: unused, read: unused },
		sessionCommands: { rename: unused, delete: unused },
		pins: { list: () => new Map(), set() {}, onChanged: () => () => undefined },
	});
	onTestFinished(() => mirror.stop());
	const request = (method: RemoteRequest["method"], sessionId?: string) =>
		mirror.handleRequest({ type: "request", requestId: "r", method, sessionId });
	return { mirror, request, events };
}

it("镜像读取隔离历史、跟踪桌面新轮次并中止，重开和 Scheduler 拒绝均不重复派发", async () => {
	const { workspace: cwd, calls, open, pauseStream, lease } = await fixture();
	const directory = join(cwd, ".tengen", "sessions");
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const first = open(cwd, directory);
	const initial = await first.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = initial.sessionPath!;
	expect((await initial.prompt("desktop-turn")).status).toBe("completed");
	await first.close();
	const runtime = open(cwd, directory);
	const { mirror, request, events } = mirrorFor(runtime, cwd);
	await mirror.start();
	const { sessions } = (await request("session.list")) as { sessions: { id: string }[] };
	expect(sessions).toHaveLength(1);
	const key = sessions[0].id;
	expect(JSON.stringify(await request("session.history", key))).toContain("result-1");
	// 文本租约没有交互 Agent 的技能和后台任务策略。不可为手机打开而删去这些要求。
	await expect(request("session.open", key)).rejects.toThrow("Unsupported Desktop session binding");
	const conversations = new conversationServices.DesktopConversationService(runtime);
	const getter = vi.spyOn(conversationServices, "getDesktopConversationService").mockReturnValue(conversations);
	onTestFinished(() => getter.mockRestore());
	const scheduler = new SchedulerService({
		getRuntime: () => runtime,
		syncTask() {},
		unscheduleTask() {},
		isKnownProject: async (project) => project === cwd,
		sameProjectPath: (a, b) => a === b,
		conversationCwd: cwd,
	});
	const task = await scheduler.createTask({
		name: "automation",
		prompt: "forbidden",
		enabled: true,
		schedule: { kind: "daily", hour: 9, minute: 0 },
		runTarget: { mode: "same-session", projectCwd: cwd, sessionPath: path },
	});
	await scheduler.runNow(task.id);
	await expect
		.poll(() => scheduler.getHistory(task.id), { timeout: 10000 })
		.toMatchObject([
			{
				status: "failed",
				error: expect.stringMatching(/Unsupported (Desktop session binding|Durable execution mode)/),
			},
		]);
	expect(calls).toHaveLength(1);
	const restored = await runtime.createConversation({ cwd, sessionPath: path, executionMode: "sandbox" });
	pauseStream(true);
	const turn = restored.prompt("streaming-desktop-turn");
	await expect.poll(() => calls.length, { timeout: 8000 }).toBe(2);
	await expect.poll(() => events).toContainEqual(expect.objectContaining({ status: "running" }));
	await request("session.abort", key);
	await expect(turn).resolves.toMatchObject({ status: "cancelled" });
	expect(calls).toHaveLength(2);
	lease.abort();
	await expect(request("session.history", key)).rejects.toThrow();
	mirror.stop();
}, 30000);
