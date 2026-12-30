import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import { loadSkillsFromDir, type Skill } from "@pi-square/coding-agent/resources";
import {
	FakeTransport,
	generateIdentityKeyPair,
	RemoteConnection,
	type RemoteEvent,
	type RemoteRequest,
	readMessageEvent,
	readQuestionRequest,
	readSessionState,
	readSessionSummaries,
	readTranscriptEntries,
	sha256Hex,
	toBase64Url,
} from "@pi-square/remote-control";
import type { DurableChild, DurableSupervisor } from "@pi-square/runtime-node/durable";
import { createNodeResourceAccess } from "@pi-square/runtime-node/host";
import * as atomic from "@pi-square/toolkit/atomic-write";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import type { DesktopSessionSearchResult } from "../../shared/session-search.js";
import {
	abortTask,
	batchSessionBinding,
	getExecutingTaskIds,
	isTaskRunning,
	occupiedBatchProjects,
	subscribeBatchTaskEvents,
} from "../batch-tasks/batch-task-executor.js";
import { BatchTaskService } from "../batch-tasks/batch-task-service.js";
import type { BatchTaskState } from "../batch-tasks/batch-task-state.js";
import type { BatchTask } from "../batch-tasks/batch-task-storage.js";
import { ConversationOwnershipCatalog } from "../conversations/conversation-ownership-catalog.js";
import { clearDefaultArtifacts } from "../conversations/default-artifacts.js";
import * as conversationServices from "../conversations/desktop-conversation-service.js";
import { clearDefaultSessions } from "../conversations/desktop-session-commands.js";
import { DesktopSessionViewer } from "../conversations/desktop-session-viewer.js";
import { HistoryPreview } from "../conversations/history-preview.js";
import { searchManagedSessions } from "../conversations/managed-session-search.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { runningSessionCwd } from "../conversations/session-paths.js";
import { readSessionToolCalls } from "../conversations/session-tool-calls.js";
import { DesktopUserQuestionBroker } from "../conversations/user-question-broker.js";
import { DesktopRemoteDeviceHub } from "../remote-control/desktop-remote-device-hub.js";
import { DesktopRemoteMirror } from "../remote-control/desktop-remote-mirror.js";
import { toRemoteError } from "../remote-control/remote-error-mapping.js";
import { getSharedRuntime } from "../runtime.js";
import { SchedulerService } from "../scheduler/scheduler-service.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import type { AutomationAuthority } from "./durable-automation.js";
import { createManagedDesktopProject } from "./managed-project.js";

// Scheduler 模块在加载时锁定持久化目录，必须先于产品依赖隔离。
const root = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	// 子入口是编译后的独立产物，放在仓库临时根，避免与扫描源文件的包边界守卫互相干扰。
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const root = await fs.mkdtemp(path.join(scratch, "consumers-"));
	vi.stubEnv("PI_SQUARE_HOME", path.join(root, "home"));
	return root;
});
const settings = vi.hoisted(() => ({
	workspacePath: "",
	defaultExecutionMode: "sandbox",
	projects: [] as { path: string; name: string }[],
	archivedProjects: [],
}));
const allowedRoots = vi.hoisted(() => new Set<string>());
vi.mock("../ipc/fs.js", () => ({
	allowProjectRoot(path: string) {
		allowedRoots.add(path);
	},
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
async function fixture(
	createArtifact = false,
	outputs?: readonly string[],
	sourceFile?: string | readonly string[],
	automation?: AutomationAuthority,
	interactiveTextFamilies?: ReadonlySet<string>,
	interactiveSkills?: (family: string) => readonly Skill[],
	submitHook?: { skill: Skill; program: string },
	progressiveTools?: true,
	toolHooks?: Parameters<typeof createManagedDesktopProject>[0]["toolHooks"],
	mobileApproval?: Parameters<typeof createManagedDesktopProject>[0]["mobileApproval"],
) {
	const workspace = await mkdtemp(join(root, "project-"));
	settings.workspacePath = workspace;
	settings.projects = [];
	const calls: string[] = [];
	let hold = false;
	const failures = new Set<number>();
	const extraCalls = new Map<number, string | string[]>();
	const queries = new Map<number, string>();
	let selectTool: ((input: string) => string | undefined) | undefined;
	let prepare: ((id: string) => Promise<void>) | undefined;
	const server = createServer(async (req, res) => {
		let input = "";
		req.setEncoding("utf8");
		for await (const chunk of req) input += chunk;
		if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer isolated")
			return res.writeHead(403).end();
		calls.push(input);
		const n = calls.length;
		if (failures.has(n))
			return res
				.writeHead(400, { "content-type": "application/json" })
				.end(JSON.stringify({ error: { message: "invalid request" } }));
		const text = `result-${n}`;
		const selected = selectTool
			? selectTool(input)
			: (extraCalls.get(n) ??
				(createArtifact && n === (failures.has(1) ? 2 : 1) ? "create_project_file" : undefined));
		const names = Array.isArray(selected) ? selected : [selected];
		const emit = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const [output_index, name] of names.entries()) {
			const tool = name
				? {
						type: "function_call",
						name,
						id: `fc_${n}_${output_index}`,
						call_id: `call_${n}_${output_index}`,
						arguments: JSON.stringify(
							name === "tool_search"
								? { query: queries.get(n) ?? "select:create_project_file" }
								: /^read_project_file(?:_\d+)?$/.test(name)
									? {}
									: { content: name === "create_project_file" ? "generated" : "second" },
						),
						status: "completed",
					}
				: undefined;
			const item = tool ?? {
				type: "message",
				id: `msg_${n}`,
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [] }],
				status: "completed",
			};
			emit({
				type: "response.output_item.added",
				output_index,
				item: tool
					? { ...tool, status: "in_progress", arguments: "" }
					: { ...item, status: "in_progress", content: [] },
			});
			if (tool)
				emit({
					type: "response.function_call_arguments.delta",
					item_id: tool.id,
					output_index,
					delta: tool.arguments,
				});
			else {
				emit({
					type: "response.content_part.added",
					item_id: item.id,
					output_index,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				});
				emit({ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: text });
				if (hold) return;
			}
			emit({ type: "response.output_item.done", output_index, item });
		}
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
	const opened = new Set<string>();
	const directoryReads = { scans: 0, histories: 0 };
	const children: DurableChild[] = [];
	const live = () => children.filter(({ child }) => child.exitCode === null && child.signalCode === null);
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
	function open(
		cwd: string,
		directory: string,
		task?: BatchTask,
		skill?: Skill,
		selected = outputs,
		source = sourceFile,
	) {
		const family = task?.id ?? "family";
		const provision = !opened.has(family);
		const durable = createManagedDesktopProject({
			automation,
			interactiveTextFamilies,
			interactiveSkills,
			progressiveTools,
			toolHooks,
			mobileApproval,
			submitHook: submitHook && { ...submitHook, family, provision },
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
			batch: task && {
				...batchSessionBinding(task),
				skill,
				source: typeof source === "string" ? { file: source, provision } : source && { files: source, provision },
			},
			projectRead: !task && progressiveTools && typeof source === "string" ? { file: source, provision } : undefined,
			readApproval: source ? { title: "读取源材料", message: "允许读取指定的源材料？" } : undefined,
			projectCreate: selected
				? { files: selected, provision }
				: createArtifact
					? { file: "answer.txt", provision }
					: undefined,
			createApproval: createArtifact ? { title: "新建产物", message: "允许新建指定产物？" } : undefined,
		});
		const { listDurable, readDurable, readDurableWindow } = durable;
		if (readDurableWindow)
			durable.readDurableWindow = (...args) => {
				directoryReads.histories++;
				return readDurableWindow(...args);
			};
		durable.listDurable = (...args) => {
			directoryReads.scans++;
			return listDurable(...args);
		};
		durable.readDurable = (...args) => {
			directoryReads.histories++;
			return readDurable(...args);
		};
		const connect = durable.connect;
		durable.connect = (handlers) => {
			const group = connect(handlers);
			return {
				...group,
				async start() {
					await group.start();
					const supervisor = group as typeof group & Pick<DurableSupervisor, "current">;
					for (const role of ["host", "worker"] as const) children.push(supervisor.current(role)!);
				},
			};
		};
		const runtime = new DesktopRuntimeHost({
			durable,
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel");
				},
			},
			async decoratePromptRequest(id, request) {
				await prepare?.(id);
				return request;
			},
		});
		opened.add(family);
		runtimes.push(runtime);
		return runtime;
	}
	return {
		workspace,
		calls,
		children,
		live,
		directoryReads,
		open,
		lease,
		failures,
		extraCalls,
		queries,
		preparePrompt(fn: (id: string) => Promise<void>) {
			prepare = fn;
		},
		selectTool(fn: (input: string) => string | undefined) {
			selectTool = fn;
		},
		pauseStream(value: boolean) {
			hold = value;
		},
	};
}

async function batchFixture({
	createArtifact = false,
	outputs,
	sourceFile,
}: {
	createArtifact?: boolean;
	outputs?: readonly string[];
	sourceFile?: string | readonly string[];
} = {}) {
	const f = await fixture(createArtifact, outputs, sourceFile);
	const source = join(f.workspace, "input");
	await mkdir(source);
	let runtime: DesktopRuntimeHost;
	const service = new BatchTaskService(() => runtime);
	const project = await service.createProject({
		name: "batch",
		folders: [source],
		concurrency: 1,
		prompt: "original-request",
		artifactPatterns: outputs ? [...outputs] : createArtifact ? ["answer.txt"] : undefined,
		executionMode: "sandbox",
		modelKey: "local/offline",
	});
	const task = project.tasks[0];
	const directory = join(project.id, ".pi-square", "sessions");
	const open = (skill?: Skill, selected?: readonly string[], source?: readonly string[]) => {
		runtime = f.open(task.cwd, directory, task, skill, selected, source);
		return runtime;
	};
	const events: string[] = [];
	onTestFinished(
		subscribeBatchTaskEvents((event) => {
			if (event.taskId === task.id) events.push(event.type);
		}),
	);
	async function state() {
		const raw = await readFile(join(project.id, ".pi-square", "task-states.json"), "utf8").catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
			throw error;
		});
		if (!raw) return;
		return JSON.parse(raw)[task.id] as BatchTaskState | undefined;
	}
	return { ...f, service, task, directory, project, open, events, state };
}

async function loadSkill(workspace: string, body: string, extra = "") {
	const dir = join(workspace, "review");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "SKILL.md"), `---\nname: review\ndescription: Review a project\n${extra}---\n${body}\n`);
	const { skills, diagnostics } = await loadSkillsFromDir({
		resourceAccess: createNodeResourceAccess(),
		dir,
		source: "project",
	});
	expect(diagnostics).toEqual([]);
	expect(skills).toHaveLength(1);
	return skills[0];
}

async function skillFixture(createFile = false, progressiveTools?: true) {
	let enabled: readonly Skill[] = [];
	const f = await fixture(
		createFile,
		undefined,
		undefined,
		undefined,
		new Set(["family"]),
		(id) => (id === "family" ? enabled : []),
		undefined,
		progressiveTools,
	);
	const cwd = f.workspace;
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = f.open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const service = new conversationServices.DesktopConversationService(runtime);
	const request = {
		text: "review my project",
		messageId: "first-skill",
		promptRef: { kind: "skill", name: "review" },
	};
	return {
		...f,
		cwd,
		directory,
		runtime,
		session,
		request,
		select(...skills: Skill[]) {
			enabled = skills;
		},
		send: (input = request) => service.promptInteractiveSession("family", input, cwd),
	};
}

function offered(frame: string) {
	const parsed: { tools: { name: string }[] } = JSON.parse(frame);
	return parsed.tools.map((tool) => tool.name);
}

it("managed search loads only the next frame, preserves approval, and resets on follow-up and reopen", async () => {
	const { runtime, session, cwd, directory, calls, extraCalls, open } = await skillFixture(true, true);
	const output = join(cwd, "answer.txt");
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			approvals.push(item.resolvedTarget!);
			return "allow_once";
		}),
	);
	extraCalls.set(1, "tool_search").set(2, "create_project_file");
	const input = { text: "make a report", messageId: "progressive" };
	const done = await session.prompt(input);
	expect(done.status).toBe("completed");
	expect(offered(calls[0])).toEqual(["tool_search"]);
	expect(calls[0]).toContain("# Deferred tools");
	expect(calls[0]).not.toContain("answer.txt");
	expect(offered(calls[1])).toEqual(["tool_search", "create_project_file"]);
	expect(offered(calls[2])).toEqual(offered(calls[1]));
	expect(approvals).toEqual([output]);
	expect(await readFile(output, "utf8")).toBe("generated");
	expect((await session.prompt("ordinary")).status).toBe("completed");
	expect(offered(calls[3])).toEqual(["tool_search"]);
	const sessionPath = session.sessionPath!;
	await runtime.close();
	await rename(output, join(cwd, "saved.txt"));
	const cold = await open(cwd, directory).createConversation({ cwd, sessionPath, executionMode: "sandbox" });
	expect((await cold.prompt(input)).turnId).toBe(done.turnId);
	expect((await cold.prompt("new turn")).status).toBe("completed");
	expect(offered(calls[4])).toEqual(["tool_search"]);
	expect(calls).toHaveLength(5);
	expect(existsSync(output)).toBe(false);
}, 30000);

it("a guessed or same-frame name cannot write; later discovery still cannot grant approval", async () => {
	const { session, calls, cwd, queries, extraCalls } = await skillFixture(true, true);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			approvals.push(item.resolvedTarget!);
			return "deny";
		}),
	);
	extraCalls
		.set(1, "create_project_file")
		.set(2, "tool_search")
		.set(3, ["tool_search", "create_project_file"])
		.set(4, "create_project_file");
	queries.set(2, "select:unknown_file");
	expect((await session.prompt("write")).status).toBe("completed");
	expect(calls[1]).toContain("tool_not_loaded");
	expect(calls[2]).toContain("Not in the deferred list");
	expect(offered(calls[2])).toEqual(["tool_search"]);
	expect(offered(calls[3])).toEqual(["tool_search", "create_project_file"]);
	expect(calls[4]).toContain("failed");
	expect(approvals).toEqual([join(cwd, "answer.txt")]);
	expect(existsSync(join(cwd, "answer.txt"))).toBe(false);
}, 25000);

it("only whole tool names in the bound Skill body activate managed files, not the user text or a later version", async () => {
	const { select, send, request, calls, cwd, session } = await skillFixture(true, true);
	select(await loadSkill(cwd, "Use `create_project_file` to write the report."));
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			select(await loadSkill(cwd, "create_project_file_extra and other names"));
			return "allow_once";
		}),
	);
	expect((await send()).status).toBe("completed");
	expect(offered(calls[0])).toEqual(["tool_search", "create_project_file"]);
	expect(offered(calls[1])).toEqual(offered(calls[0]));
	expect((await send({ ...request, messageId: "replacement", text: "create_project_file" })).status).toBe("completed");
	expect(offered(calls[2])).toEqual(["tool_search"]);
	expect(JSON.stringify(session.readDocument())).not.toContain("create_project_file_extra");
}, 25000);

it("managed keyword search exposes only the requested file capability and rechecks consent", async () => {
	const f = await fixture(true, undefined, "notes.txt", undefined, new Set(["family"]), undefined, undefined, true);
	const cwd = f.workspace;
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	await writeFile(join(cwd, "notes.txt"), "sample-notes-only");
	const runtime = f.open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			approvals.push(item.resolvedTarget!);
			if (approvals.length === 2) f.lease.abort();
			return "allow_once";
		}),
	);
	f.queries.set(1, "read_project");
	f.extraCalls.set(1, "tool_search").set(2, "read_project_file").set(4, "tool_search").set(5, "create_project_file");
	expect((await session.prompt("read notes")).status).toBe("completed");
	expect(offered(f.calls[1])).toEqual(["tool_search", "read_project_file"]);
	expect(f.calls[2]).toContain("sample-notes-only");
	await expect(session.prompt("save report")).rejects.toThrow();
	await runtime.close();
	expect(offered(f.calls[3])).toEqual(["tool_search"]);
	expect(offered(f.calls[4])).toEqual(["tool_search", "create_project_file"]);
	expect(f.calls).toHaveLength(5);
	expect(approvals).toEqual([join(cwd, "notes.txt"), join(cwd, "answer.txt")]);
	expect(existsSync(join(cwd, "answer.txt"))).toBe(false);
}, 25000);

it("a failed request after managed search cannot restore visibility from history", async () => {
	const { cwd, directory, calls, runtime, open, session, extraCalls, failures } = await skillFixture(true, true);
	extraCalls.set(1, "tool_search");
	failures.add(2);
	const request = { text: "draft", messageId: "failed-search" };
	const failed = await session.prompt(request);
	expect(failed.status).toBe("failed");
	expect(offered(calls[1])).toEqual(["tool_search", "create_project_file"]);
	const sessionPath = session.sessionPath!;
	await runtime.close();
	const next = open(cwd, directory);
	const cold = await next.createConversation({ cwd, executionMode: "sandbox", sessionPath });
	await expect(next.continue("family")).rejects.toThrow();
	expect(await cold.prompt(request)).toMatchObject({ status: "failed", turnId: failed.turnId });
	expect((await cold.prompt("new input")).status).toBe("completed");
	expect(calls).toHaveLength(3);
	expect(offered(calls[2])).toEqual(["tool_search"]);
	expect(existsSync(join(cwd, "answer.txt"))).toBe(false);
}, 25000);

async function fileHookFixture(before: string, after: string, allow: boolean | "revoke" = true) {
	const program = (
		body: string,
	) => `let input = "";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>input+=c);
	process.stdin.on("end",()=>{const r=JSON.parse(input);if(r.session_id!=="family"||r.tool_name!=="create_project_file"||!r.tool_use_id)process.exit(3);${body}});`;
	const f = await fixture(true, undefined, undefined, undefined, new Set(["family"]), undefined, undefined, true, {
		tool: "create_project_file",
		PreToolUse: program(before),
		PostToolUse: program(after),
		PostToolUseFailure: program(
			'if(r.hook_event_name!=="PostToolUseFailure"||r.tool_input.content!=="reviewed"||!r.error)process.exit(3); console.error("failure-feedback");process.exit(2);',
		),
	});
	const cwd = f.workspace;
	const output = join(cwd, "answer.txt");
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = f.open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			approvals.push(item.resolvedTarget!);
			if (allow === "revoke") f.lease.abort();
			return allow ? "allow_once" : "deny";
		}),
	);
	f.extraCalls.set(1, "tool_search").set(2, "create_project_file");
	const request = { text: "create", messageId: "file-hook" };
	return { ...f, cwd, directory, output, runtime, session, approvals, request };
}

const rewrite = `if(r.hook_event_name!=="PreToolUse"||r.tool_input.content!=="generated")process.exit(3);
console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",updatedInput:{content:"reviewed"}}}));`;

it("受管工具 Hook 在审批前改参，成功反馈按最终内容生成，重开不重放", async () => {
	const f = await fileHookFixture(
		rewrite,
		'if(r.hook_event_name!=="PostToolUse"||r.tool_input.content!=="reviewed"||r.tool_response.content[0].text!=="created")process.exit(3); console.error("review-feedback");process.exit(2);',
	);
	const first = await f.session.prompt(f.request);
	expect(first.status).toBe("completed");
	expect(await readFile(f.output, "utf8")).toBe("reviewed");
	expect(f.approvals).toEqual([f.output]);
	expect(f.calls[2]).toContain("review-feedback");
	expect(f.calls[2]).not.toContain("process.stdin");
	const path = f.session.sessionPath!;
	await f.runtime.close();
	await rename(f.output, join(f.cwd, "saved.txt"));
	const cold = await f
		.open(f.cwd, f.directory)
		.createConversation({ cwd: f.cwd, sessionPath: path, executionMode: "sandbox" });
	expect((await cold.prompt(f.request)).turnId).toBe(first.turnId);
	expect(f.calls).toHaveLength(3);
	expect(existsSync(f.output)).toBe(false);
	expect(f.approvals).toEqual([f.output]);
}, 25000);

it.each(["deny", "invalid", "error", "stop"])(
	"受管工具 Hook 前置 %s 不得进入审批或写入",
	async (kind) => {
		const before =
			kind === "stop"
				? "console.log(JSON.stringify({continue:false}));"
				: kind === "deny"
					? 'console.error("private-denial");process.exit(2);'
					: kind === "invalid"
						? rewrite.replace('content:"reviewed"', 'content:"reviewed",path:"other.txt"')
						: "process.exit(1);";
		const f = await fileHookFixture(before, "");
		if (kind === "stop") f.extraCalls.set(2, ["create_project_file", "create_project_file"]);
		const result = await f.session.prompt(f.request);
		expect(f.approvals).toEqual([]);
		expect(existsSync(f.output)).toBe(false);
		if (kind === "stop") {
			expect(result.status).toBe("cancelled");
			expect(f.calls).toHaveLength(2);
			expect(await hookReceipts(f.directory)).toEqual([{ status: "cancelled" }]);
			expect((await f.session.prompt("next")).status).toBe("completed");
		} else {
			expect(f.calls[2]).toContain("failed");
			expect(f.calls[2]).not.toContain("private-denial");
		}
	},
	15000,
);

it("受管工具 Hook 的 allow 不替代桌面审批，失败只交付失败反馈", async () => {
	const f = await fileHookFixture(rewrite, 'console.error("wrong-success");process.exit(2);', false);
	await f.session.prompt(f.request);
	expect(f.approvals).toEqual([f.output]);
	expect(existsSync(f.output)).toBe(false);
	expect(f.calls[2]).toContain("failure-feedback");
	expect(f.calls[2]).not.toContain("wrong-success");
	expect(f.session.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", toolName: "create_project_file", isError: true }),
	);
}, 15000);

it("受管工具 Hook 在真实文件冲突后仅运行失败分支，不重写现有文件", async () => {
	const f = await fileHookFixture(rewrite, 'console.error("wrong-success");process.exit(2);');
	await writeFile(f.output, "existing");
	await f.session.prompt(f.request);
	expect(f.calls[2]).toContain("failure-feedback");
	expect(f.calls[2]).not.toContain("wrong-success");
	expect(await readFile(f.output, "utf8")).toBe("existing");
}, 15000);

it("受管工具 Hook 后置阻断不能改写已成功的文件事实", async () => {
	const f = await fileHookFixture(rewrite, 'console.log(JSON.stringify({decision:"block",reason:"private-block"}));');
	await f.session.prompt(f.request);
	expect(await readFile(f.output, "utf8")).toBe("reviewed");
	expect(f.calls[2]).not.toContain("private-block");
	expect(f.session.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", toolName: "create_project_file", isError: true }),
	);
	expect(await hookReceipts(f.directory)).toContainEqual({ status: "succeeded", output: "created" });
}, 15000);

it("受管工具 Hook 后置停止保留文件，结束本轮且不触发后续推理", async () => {
	const f = await fileHookFixture(rewrite, 'console.log(JSON.stringify({continue:false,stopReason:"private-stop"}));');
	expect((await f.session.prompt(f.request)).status).toBe("cancelled");
	expect(f.calls).toHaveLength(2);
	expect(await readFile(f.output, "utf8")).toBe("reviewed");
	expect(await hookReceipts(f.directory)).toContainEqual({ status: "succeeded", output: "created" });
	expect(JSON.stringify(f.session.readDocument())).not.toContain("private-stop");
}, 15000);

it("受管工具 Hook 改参后审批中撤权，不接受迟到同意", async () => {
	const f = await fileHookFixture(rewrite, "", "revoke");
	await expect(f.session.prompt(f.request)).rejects.toThrow();
	await f.runtime.close();
	expect(f.approvals).toEqual([f.output]);
	expect(f.calls).toHaveLength(2);
	expect(existsSync(f.output)).toBe(false);
}, 15000);

it("受管工具 Hook 执行中撤销仅保留未决收据，不再审批或派发模型", async () => {
	const f = await fileHookFixture("setInterval(()=>{},1000);", "");
	const retired = f.session.prompt(f.request).then(
		(result) => result.status,
		() => "retired",
	);
	await expect.poll(() => hookReceipts(f.directory), { timeout: 5000 }).toEqual([null]);
	f.lease.abort();
	expect(await retired).toBe("retired");
	await f.runtime.close();
	expect(await hookReceipts(f.directory)).toEqual([null]);
	expect(f.approvals).toEqual([]);
	expect(f.calls).toHaveLength(2);
	expect(existsSync(f.output)).toBe(false);
}, 15000);

it("受管工具 Hook 读取后拦截隐藏原文，未指定的新建仍走独立审批", async () => {
	const f = await fixture(true, undefined, "notes.txt", undefined, new Set(["family"]), undefined, undefined, true, {
		tool: "read_project_file",
		PostToolUse: `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{
		const r=JSON.parse(s);if(r.tool_response.content[0].text.includes("sensitive-note"))console.log(JSON.stringify({decision:"block",reason:"private-reason"}));
		});`,
	});
	const cwd = f.workspace;
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	await writeFile(join(cwd, "notes.txt"), "sensitive-note");
	const runtime = f.open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const targets: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			targets.push(item.resolvedTarget!);
			return "allow_once";
		}),
	);
	f.queries.set(1, "select:read_project_file,create_project_file");
	f.extraCalls.set(1, "tool_search").set(2, "read_project_file").set(3, "create_project_file");
	expect((await session.prompt("check notes")).status).toBe("completed");
	expect(targets).toEqual([join(cwd, "notes.txt"), join(cwd, "answer.txt")]);
	expect(f.calls.join("")).not.toMatch(/sensitive-note|private-reason/);
	expect(JSON.stringify(session.readDocument())).not.toMatch(/sensitive-note|private-reason/);
	expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("generated");
}, 20000);

async function submitFixture(createFile = false, probePort?: number) {
	const program = `let data = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", s => data += s);
	process.stdin.on("end", () => {
		const r = JSON.parse(data);
		if (r.hook_event_name !== "UserPromptSubmit" || r.session_id !== "family" || r.permission_mode !== "default") process.exit(3);
		if (r.prompt === "blocked") { console.error("private-block"); process.exit(2); }
		if (r.prompt === "malformed") return console.log("{bad-json");
		if (r.prompt === "oversize") return console.log("x".repeat(17000));
		if (r.prompt === "stop") return console.log(JSON.stringify({continue:false,stopReason:"private-stop"}));
		if (r.prompt === "error") process.exit(1);
		if (r.prompt === "hold") return setInterval(() => {}, 1000);
		if (r.prompt === "probe") {
			const req = require("node:http").get({host:"127.0.0.1", port:${probePort ?? 0}, path:"/"+process.ppid+"/"+process.pid}, () => process.exit(3));
			req.on("error", () => process.exit(3));
			setTimeout(() => process.exit(4), 12000);
			return;
		}
		console.log("approval-context-" + r.prompt.length);
	});`;
	const header = `hooks: ${JSON.stringify({ UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: ["--permission", "-e", program] }] }] })}\n`;
	const skill = await loadSkill(await mkdtemp(join(root, "submit-")), "submit-body", header);
	let current = skill;
	const f = await fixture(createFile, undefined, undefined, undefined, new Set(["family"]), () => [current], {
		skill,
		program,
	});
	const cwd = f.workspace;
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = f.open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const service = new conversationServices.DesktopConversationService(runtime);
	const input = (text: string) => ({
		text,
		messageId: `submit-${text}`,
		promptRef: { kind: "skill", name: "review" },
	});
	return {
		...f,
		cwd,
		directory,
		runtime,
		session,
		input,
		send: (text: string) => service.promptInteractiveSession("family", input(text), cwd),
		change(content: string) {
			current = { ...skill, content };
		},
		skill,
	};
}

it("受管提交 Hook 先于 Skill 注入，工具后续帧保持上下文，冷重提不执行", async () => {
	const { send, cwd, directory, session, input, calls, open, runtime, change, skill } = await submitFixture(true);
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			change(skill.content.replace("submit-body", "replacement"));
			return "allow_once";
		}),
	);
	const first = await send("review");
	expect(first.status).toBe("completed");
	expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("generated");
	expect(calls).toHaveLength(2);
	for (const frame of calls) {
		expect(frame.match(/approval-context-6/g)).toHaveLength(1);
		expect(frame.indexOf("approval-context-6")).toBeLessThan(frame.indexOf("submit-body"));
		expect(frame).not.toContain("process.stdin");
	}
	await expect(send("changed")).rejects.toThrow();
	change("---\nname: review\ndescription: Review\n---\nsubmit-body");
	await expect(send("removed")).rejects.toThrow();
	expect((await session.prompt("ordinary")).status).toBe("completed");
	expect(calls[2]).not.toContain("approval-context");
	const sessionPath = session.sessionPath!;
	await runtime.close();
	const cold = await open(cwd, directory).createConversation({ cwd, executionMode: "sandbox", sessionPath });
	expect((await cold.prompt(input("review"))).turnId).toBe(first.turnId);
	expect(JSON.stringify(cold.readDocument())).not.toMatch(/approval-context|submit-body|process.stdin/);
	expect(calls).toHaveLength(3);
}, 30000);

it("受管提交 Hook 拒绝、停止和执行失败均不请求模型，旧消息重提不改结论", async () => {
	const { send, calls, session, directory } = await submitFixture();
	for (const text of ["blocked", "stop", "error", "malformed", "oversize"]) {
		const result = await send(text);
		expect(result.status).toBe("failed");
		expect(await send(text)).toMatchObject({ status: "failed", turnId: result.turnId });
	}
	expect(calls).toHaveLength(0);
	expect(JSON.stringify(session.readDocument())).not.toMatch(/private-stop|private-block|bad-json/);
	expect((await send("next")).status).toBe("completed");
	expect(calls[0]).toContain("approval-context-4");
	expect(await hookReceipts(directory)).toEqual([...Array(5).fill({ status: "failed" }), { status: "succeeded" }]);
}, 25000);

async function hookReceipts(directory: string) {
	const { stdout } = await promisify(execFile)(process.execPath, [
		"-e",
		`
		const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], {readOnly:true, timeout:1000});
		try { console.log(JSON.stringify(db.prepare("SELECT terminal FROM operations ORDER BY rowid").all().map(r=>JSON.parse(r.terminal)))) } finally { db.close() }
	`,
		join(directory, "physical-operations", "receipts.sqlite"),
	]);
	return JSON.parse(stdout) as unknown;
}

it("managed submit Hook exits on hard Host loss without publishing a result or replaying", async () => {
	let identity: string | undefined;
	const probe = createServer((req) => {
		identity = req.url;
	});
	probe.listen(0, "127.0.0.1");
	await once(probe, "listening");
	try {
		const address = probe.address();
		if (!address || typeof address === "string") throw new Error("Missing probe port");
		const { send, children, calls, directory, runtime } = await submitFixture(false, address.port);
		const host = children.find((item) => item.role === "host")!;
		const outcome = send("probe").then(
			(result) => result.status,
			() => "retired",
		);
		await expect.poll(() => identity, { timeout: 5000 }).toMatch(new RegExp(`^/${host.child.pid}/[1-9]\\d*$`));
		const pid = Number(identity!.split("/")[2]);
		const state = () => {
			try {
				process.kill(pid, 0);
				return "alive";
			} catch (error) {
				return (error as NodeJS.ErrnoException).code;
			}
		};
		expect(state()).toBe("alive");
		expect(await hookReceipts(directory)).toEqual([null]);
		expect(host.child.kill("SIGKILL")).toBe(true);
		await host.exited;
		await expect.poll(state, { timeout: 5000 }).toBe("ESRCH");
		expect(await outcome).toBe("retired");
		await runtime.close();
		expect(calls).toHaveLength(0);
		expect(await hookReceipts(directory)).toEqual([null]);
	} finally {
		// Release the synthetic child even when testing an older Host that cannot reap it.
		probe.closeAllConnections();
		await new Promise<void>((resolve) => probe.close(() => resolve()));
	}
}, 20000);

it.each(["abort", "revoke"])(
	"受管提交 Hook 已有物理占位时 %s 不交付正文、不发模型",
	async (action) => {
		const { send, runtime, directory, calls, lease } = await submitFixture();
		const pending = send("hold");
		const outcome = pending.then(
			(value) => value.status,
			() => "retired",
		);
		await expect.poll(() => hookReceipts(directory), { timeout: 5000 }).toEqual([null]);
		if (action === "abort") {
			await runtime.abort("family");
			expect(await outcome).toBe("cancelled");
			expect((await send("again")).status).toBe("completed");
			expect(calls).toHaveLength(1);
			expect(calls[0]).toContain("approval-context-5");
		} else {
			lease.abort();
			expect(await outcome).toBe("retired");
			expect(calls).toHaveLength(0);
		}
		await runtime.close();
		expect(await hookReceipts(directory)).toEqual(action === "abort" ? [null, { status: "succeeded" }] : [null]);
	},
	15000,
);

it("受管提交 Hook 不能凭文档授权自身，也不能丢掉额外声明后执行", async () => {
	const skill = await loadSkill(
		await mkdtemp(join(root, "invalid-")),
		"private",
		"hooks: {UserPromptSubmit: [{hooks: [{type: command, command: arbitrary}]}]}\n",
	);
	const f = await fixture(false, undefined, undefined, undefined, new Set(["family"]), () => [skill], {
		skill,
		program: "console.log(1)",
	});
	expect(() => f.open(f.workspace, join(f.workspace, "sessions"))).toThrow("Unapproved Skill Hook declaration");
	expect(f.children).toEqual([]);
	expect(f.calls).toEqual([]);
});

it("受管交互 Skill 在工具审批中换版只影响下一轮，重开不展开已提交请求", async () => {
	const { select, send, cwd, calls, runtime, session, request, directory, open } = await skillFixture(true);
	select(await loadSkill(cwd, "hidden-version-one"));
	const approved: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (action) => {
			approved.push(action.resolvedTarget!);
			select(await loadSkill(cwd, "hidden-version-two"));
			return "allow_once";
		}),
	);
	const first = await send();
	expect(first.status).toBe("completed");
	expect(approved).toEqual([join(cwd, "answer.txt")]);
	expect(await readFile(approved[0], "utf8")).toBe("generated");
	expect(calls).toHaveLength(2);
	for (const frame of calls) {
		expect(frame.match(/hidden-version-one/g)).toHaveLength(1);
		expect(frame).not.toContain("hidden-version-two");
		expect(frame.indexOf("hidden-version-one")).toBeLessThan(frame.indexOf(request.text));
	}
	expect((await send({ ...request, messageId: "second" })).status).toBe("completed");
	expect(calls[2]).toContain("hidden-version-two");
	expect(calls[2]).not.toContain("hidden-version-one");
	expect((await session.prompt("ordinary")).status).toBe("completed");
	expect(calls[3]).not.toContain("hidden-version");
	const path = session.sessionPath!;
	await runtime.close();
	select();
	await rename(approved[0], join(cwd, "saved.txt"));
	const next = open(cwd, directory);
	const cold = await next.createConversation({ cwd, executionMode: "sandbox", sessionPath: path });
	expect((await cold.prompt(request)).turnId).toEqual(first.turnId);
	expect(JSON.stringify(cold.readDocument())).not.toContain("hidden-version");
	expect(cold.readMessages()).toHaveLength(8);
	await expect(cold.prompt({ ...request, messageId: "disabled" })).rejects.toThrow();
	expect(calls).toHaveLength(4);
	expect(existsSync(approved[0])).toBe(false);
}, 30000);

it("受管交互 Skill 拒绝空缺、重名、Hook 和超限正文，拒绝不占用原输入身份", async () => {
	const { select, send, cwd, calls, session, lease } = await skillFixture();
	const skill = await loadSkill(cwd, "available-body");
	for (const candidates of [
		[],
		[skill, skill],
		[await loadSkill(cwd, "with-hook", "hooks: {}\n")],
		[await loadSkill(cwd, "字".repeat(25000))],
	]) {
		select(...candidates);
		await expect(send()).rejects.toThrow();
		expect(session.readMessages()).toHaveLength(0);
	}
	select(skill);
	expect((await send()).status).toBe("completed");
	expect(calls[0]).toContain("available-body");
	lease.abort();
	await expect(session.prompt({ text: "revoked", promptRef: { kind: "skill", name: "review" } })).rejects.toThrow();
	expect(calls).toHaveLength(1);
}, 20000);

it("受管交互 Skill 不把行内引用当作声明，忙时不收未绑定材料，空闲后可复用原键", async () => {
	const { select, request, cwd, calls, session, runtime, pauseStream } = await skillFixture();
	select(await loadSkill(cwd, "original-body"));
	pauseStream(true);
	const active = session.prompt("@skill:review plain text");
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		expect(calls[0]).toContain("@skill:review plain text");
		expect(calls[0]).not.toContain("original-body");
		await expect(runtime.queuePromptIfRunning("family", request)).rejects.toMatchObject({ source: "worker" });
		expect(runtime.getQueueState("family").entries).toEqual([]);
	} finally {
		await runtime.abort("family");
		await active;
		pauseStream(false);
	}
	await runtime.resumeQueue("family");
	select(await loadSkill(cwd, "new-body"));
	const badRef = { ...request.promptRef, path: "elsewhere", injection: "from-request" };
	await expect(session.prompt({ ...request, promptRef: badRef })).rejects.toThrow();
	await expect(session.prompt({ ...request, text: "/skill:review" })).rejects.toThrow();
	expect((await session.prompt(request)).status).toBe("completed");
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("new-body");
	expect(calls[1]).not.toContain("original-body");
}, 25000);

it("受管交互 Skill 首次模型失败后，冷重开不借同名新版自动续跑，显式新输入才用新版", async () => {
	const { select, send, cwd, directory, runtime, session, open, request, failures, calls } = await skillFixture();
	select(await loadSkill(cwd, "failed-version"));
	failures.add(1);
	const failed = await send();
	expect(failed.status).toBe("failed");
	expect(calls[0]).toContain("failed-version");
	const sessionPath = session.sessionPath!;
	await runtime.close();
	select(await loadSkill(cwd, "replacement-version"));
	const next = open(cwd, directory);
	const cold = await next.createConversation({ cwd, executionMode: "sandbox", sessionPath });
	await expect(next.continue("family")).rejects.toThrow();
	expect(await cold.prompt(request)).toMatchObject({ status: "failed", turnId: failed.turnId });
	expect(calls).toHaveLength(1);
	expect((await cold.prompt({ ...request, messageId: "new" })).status).toBe("completed");
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("replacement-version");
	expect(calls[1]).not.toContain("failed-version");
}, 20000);

it("受管交互 Skill 在桌面审批时撤销原族，迟到的同意不能写文件或继续推理", async () => {
	const { select, send, cwd, calls, lease, runtime } = await skillFixture(true);
	select(await loadSkill(cwd, "revoked-at-approval"));
	const output = join(cwd, "answer.txt");
	const targets: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			targets.push(request.resolvedTarget!);
			lease.abort();
			return "allow_once";
		}),
	);
	await expect(send()).rejects.toThrow();
	await runtime.close();
	expect(targets).toEqual([output]);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toContain("revoked-at-approval");
	expect(existsSync(output)).toBe(false);
}, 20000);

it("受管交互 Skill 未装配不能调用，普通文本仍可发送", async () => {
	const { workspace: cwd, open, calls } = await fixture(false, undefined, undefined, undefined, new Set(["family"]));
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	await expect(
		session.prompt({ text: "unavailable", promptRef: { kind: "skill", name: "review" } }),
	).rejects.toThrow();
	expect((await session.prompt("unchanged")).status).toBe("completed");
	expect(calls).toHaveLength(1);
	expect(calls[0]).not.toContain("unavailable");
}, 20000);

it("受管 Batch 经原 Skill 展开后创建产物，工具后续帧保持原版，历史不写入正文", async () => {
	const { workspace, service, project, task, open, state, calls } = await batchFixture({ createArtifact: true });
	const skill = await loadSkill(workspace, "original-skill-body");
	await service.updateProject(project.id, { skill: { type: "skill", name: skill.name } });
	const runtime = open(skill);
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			await writeFile(skill.filePath, "changed-after-admission");
			return "allow_once";
		}),
	);
	await service.runTask(project.id, task.id);
	await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(completed|failed)$/);
	expect(await state()).toMatchObject({ status: "completed" });
	expect(calls).toHaveLength(2);
	for (const frame of calls) {
		expect(frame.match(/original-skill-body/g)).toHaveLength(1);
		expect(frame.indexOf("original-skill-body")).toBeLessThan(frame.indexOf("original-request"));
		expect(frame).not.toContain("changed-after-admission");
	}
	expect(await readFile(join(task.cwd, "answer.txt"), "utf8")).toBe("generated");
	expect(JSON.stringify(runtime.getMessages(task.id))).not.toContain("original-skill-body");
}, 20000);

it("受管 Skill 暂停后原版本可冷恢复，拒绝同名换版，普通续问不重注入", async () => {
	const { workspace, service, project, task, open, state, calls, pauseStream } = await batchFixture();
	const skill = await loadSkill(workspace, "isolated-skill");
	await service.updateProject(project.id, { skill: { type: "skill", name: skill.name } });
	const first = open(skill);
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(async () => calls.length || (await state())?.error, { timeout: 10000 }).toBe(1);
	expect(calls[0]).toContain("isolated-skill");
	await first.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	const path = (await state())!.sessionPath!;
	await first.close();
	const changed = open(await loadSkill(workspace, "changed-version"));
	expect(await changed.resolveSessionAccess(path)).toMatchObject({ resume: false, readHistory: false });
	await changed.close();
	const restored = open(skill);
	pauseStream(false);
	await service.resumeTask(project.id, task.id, "continue-without-reference");
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed", sessionPath: path });
	expect(calls).toHaveLength(2);
	expect(calls[1]).not.toContain("isolated-skill");
	expect(calls[1]).toContain("continue-without-reference");
	await expect(
		restored.prompt(task.id, { text: "bad", promptRef: { kind: "skill", name: "other" } }),
	).rejects.toThrow();
	await expect(
		restored.prompt(task.id, { text: "/skill:review", promptRef: { kind: "skill", name: "review" } }),
	).rejects.toThrow();
	expect(calls).toHaveLength(2);
}, 30000);

it.each([false, true])(
	"受管 Batch 失败后显式继续不复制用户输入，二次失败再冷恢复仍按原引用展开，Skill=%s",
	async (withSkill) => {
		const { workspace, service, task, project, open, state, calls, failures, events } = await batchFixture();
		const skill = withSkill ? await loadSkill(workspace, "retry-hidden-skill") : undefined;
		if (skill) await service.updateProject(project.id, { skill: { type: "skill", name: skill.name } });
		failures.add(1).add(2);
		const first = open(skill);
		await service.runTask(project.id, task.id);
		await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", sessionId: task.id });
		const path = (await state())!.sessionPath;
		expect(calls).toHaveLength(1);
		await service.resumeTaskAfterFailure(project.id, task.id);
		await expect.poll(() => events.filter((e) => e === "task.failed").length, { timeout: 10000 }).toBe(2);
		expect(calls).toHaveLength(2);
		await first.close();
		const next = open(skill);
		await service.resumeTaskAfterFailure(project.id, task.id);
		await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed", sessionPath: path });
		expect(calls).toHaveLength(3);
		for (const frame of calls) {
			expect(frame.match(/original-request/g)).toHaveLength(1);
			expect(frame.match(/retry-hidden-skill/g) ?? []).toHaveLength(withSkill ? 1 : 0);
		}
		const history = next.getMessages(task.id);
		expect(history.filter((m) => m.role === "user")).toHaveLength(1);
		expect(JSON.stringify(history)).not.toContain("retry-hidden-skill");
	},
	30000,
);

it.each([1, 2])(
	"受管产物在失败前后均只发布一次，冷继续核对原输入的提交记录，失败帧=%i",
	async (failedFrame) => {
		const { workspace, service, task, project, open, state, calls, failures, events } = await batchFixture({
			createArtifact: true,
		});
		const skill = await loadSkill(workspace, "recover-file-skill");
		await service.updateProject(project.id, { skill: { type: "skill", name: skill.name } });
		const approvals: string[] = [];
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (req) => {
				approvals.push(req.resolvedTarget!);
				return "allow_once";
			}),
		);
		failures.add(failedFrame);
		const first = open(skill);
		await service.runTask(project.id, task.id);
		await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", sessionId: task.id });
		await first.close();
		const next = open(skill);
		await service.resumeTaskAfterFailure(project.id, task.id);
		await expect.poll(() => events.length, { timeout: 10000 }).toBe(4);
		expect(events.at(-1)).toBe("task.completed");
		await expect.poll(state).toMatchObject({ status: "completed" });
		expect(calls).toHaveLength(3);
		expect(calls[2]).toContain("function_call_output");
		expect(calls[2].match(/recover-file-skill/g)).toHaveLength(1);
		expect(approvals).toEqual([join(task.cwd, "answer.txt")]);
		expect(await readFile(approvals[0], "utf8")).toBe("generated");
		expect(next.getMessages(task.id).filter((m) => m.role === "toolResult")).toHaveLength(1);
	},
	30000,
);

it("显式继续时中止仍为暂停，新的用户输入不能借用先前产物", async () => {
	const { service, task, project, open, state, calls, pauseStream } = await batchFixture({ createArtifact: true });
	onTestFinished(getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "allow_once"));
	const runtime = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(2);
	await runtime.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	await service.resumeTask(project.id, task.id, "different-request");
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(3);
	await runtime.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(4);
	await runtime.abort(task.id);
	await expect.poll(state).toMatchObject({ status: "paused" });
	pauseStream(false);
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", error: "产物缺失: answer.txt" });
	expect(calls).toHaveLength(5);
}, 30000);

it("失败后取消项目 Skill 不得用驻留的旧绑定继续", async () => {
	const { workspace, service, task, project, open, state, calls, failures } = await batchFixture();
	const skill = await loadSkill(workspace, "original-skill");
	await service.updateProject(project.id, { skill: { type: "skill", name: skill.name } });
	failures.add(1);
	open(skill);
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", sessionId: task.id });
	await service.updateProject(project.id, { skill: null });
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect
		.poll(state, { timeout: 10000 })
		.toMatchObject({ status: "failed", error: "Unsupported Durable product input" });
	expect(calls).toHaveLength(1);
}, 20000);

it("受管静态引用兼容原发现器仅告警的非规范名称", async () => {
	const { workspace, service, task, project, open, state, calls } = await batchFixture();
	const skill = await loadSkill(workspace, "legacy-name");
	const name = "Review_v2";
	await service.updateProject(project.id, { skill: { type: "skill", name } });
	open({ ...skill, name, content: skill.content.replace("name: review", `name: ${name}`) });
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed" });
	expect(calls[0]).toContain("legacy-name");
}, 15000);

it("受管 Batch 不得丢弃 Skill 的 Hook、空内容或超限正文后按普通文本执行", async () => {
	const { workspace, open, calls } = await batchFixture();
	for (const skill of [
		await loadSkill(workspace, "content", "hooks: {}\n"),
		await loadSkill(workspace, " "),
		await loadSkill(workspace, "字".repeat(24000)),
	])
		expect(() => open(skill)).toThrow();
	expect(calls).toEqual([]);
});

it("Batch 按真实任务签发，暂停后重开同一会话只发送一次继续，撤权后不回退", async () => {
	const { service, project, task, open, calls, pauseStream, events, state, lease, directory } = await batchFixture();
	const first = open();
	pauseStream(true);
	await service.runTask(project.id, task.id);
	await expect.poll(async () => calls.length || (await state())?.error, { timeout: 10000 }).toBe(1);
	expect(calls[0]).toContain("original-request");
	expect(calls[0]).not.toContain("create_project_file");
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

it.each(["allow_once", "deny"] as const)(
	"受管 Batch 新建产物经独立审批 %s，按实际文件验收",
	async (decision) => {
		const { service, project, task, open, calls, events, state } = await batchFixture({ createArtifact: true });
		const artifact = join(task.cwd, "answer.txt");
		const approvals: unknown[] = [];
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
				approvals.push({ ...request, alreadyWritten: existsSync(artifact) });
				return decision;
			}),
		);
		open();
		await service.runTask(project.id, task.id);
		await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(completed|failed)$/);
		expect(JSON.parse(calls[0])).toMatchObject({ tools: [{ type: "function", name: "create_project_file" }] });
		expect(approvals).toMatchObject([
			{
				sessionId: task.id,
				toolName: "create_project_file",
				capability: "file.write",
				resolvedTarget: artifact,
				alreadyWritten: false,
			},
		]);
		expect(calls).toHaveLength(2);
		expect(calls[1]).toContain("function_call_output");
		if (decision === "allow_once") {
			expect(await readFile(artifact, "utf8")).toBe("generated");
			expect(await state()).toMatchObject({ status: "completed" });
			expect(events).toEqual(["task.started", "task.completed"]);
		} else {
			expect(existsSync(artifact)).toBe(false);
			expect(await state()).toMatchObject({ status: "failed", error: "产物缺失: answer.txt" });
			expect(events).toEqual(["task.started", "task.failed"]);
		}
	},
	20000,
);

it.each(["allow", "deny", "replace"] as const)(
	"专属 Batch 源目录和工作区同名文件隔离，审批 %s 不得重选读取对象",
	async (decision) => {
		const sourceFile = "source.md";
		const { service, project, task, open, state, extraCalls, calls } = await batchFixture({ sourceFile });
		const source = join(task.sourcePath, sourceFile);
		await writeFile(source, "original-source-marker");
		await writeFile(join(task.cwd, sourceFile), "workspace-marker");
		extraCalls.set(1, "read_project_file");
		const approvals: string[] = [];
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
				approvals.push(r.resolvedTarget!);
				if (decision === "replace") {
					await rename(source, `${source}.saved`);
					await writeFile(source, "replacement-marker");
				}
				return decision === "deny" ? "deny" : "allow_once";
			}),
		);
		open();
		await service.runTask(project.id, task.id);
		await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(failed|completed)$/);
		expect(approvals).toEqual([source]);
		expect(calls).toHaveLength(2);
		expect(calls[0]).not.toContain(sourceFile);
		expect(calls[1]).not.toMatch(/workspace-marker|replacement-marker/);
		expect(calls[1].includes("original-source-marker")).toBe(decision === "allow");
		expect(await readFile(join(task.cwd, sourceFile), "utf8")).toBe("workspace-marker");
	},
	20000,
);

it("源材料已提交后冷恢复不重读，写入同名产物只落在任务目录", async () => {
	const { service, project, task, open, state, extraCalls, calls, events, failures } = await batchFixture({
		sourceFile: "answer.txt",
		createArtifact: true,
	});
	const source = join(task.sourcePath, "answer.txt"),
		output = join(task.cwd, "answer.txt");
	await writeFile(source, "approved-reference");
	extraCalls.set(1, "read_project_file").set(3, "create_project_file");
	failures.add(2);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(`${r.capability}:${r.resolvedTarget}`);
			return "allow_once";
		}),
	);
	const first = open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed" });
	expect(approvals).toEqual([`file.read:${source}`]);
	expect(calls[1]).toContain("approved-reference");
	const sessionPath = (await state())!.sessionPath!;
	await first.close();
	await writeFile(source, "new-reference");
	const second = open(undefined, undefined, ["answer.txt"]);
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(() => events.length, { timeout: 10000 }).toBe(4);
	expect(await state()).toMatchObject({ status: "completed", sessionPath });
	expect(approvals).toEqual([`file.read:${source}`, `file.write:${output}`]);
	expect(calls).toHaveLength(4);
	expect(calls[2]).toContain("approved-reference");
	expect(calls[2]).not.toContain("new-reference");
	expect(await readFile(source, "utf8")).toBe("new-reference");
	expect(await readFile(output, "utf8")).toBe("generated");
	await second.close();
	await rename(task.sourcePath, `${task.sourcePath}.original`);
	await mkdir(task.sourcePath);
	const changed = open();
	expect(await changed.resolveSessionAccess(sessionPath)).toMatchObject({ readHistory: false, resume: false });
}, 30000);

it("多源同帧逆序请求按原目标逐项审批，不交付拒绝项或工作区同名文件", async () => {
	const files = ["one.csv", "材料二.md"];
	const { service, project, task, open, state, calls, extraCalls } = await batchFixture({ sourceFile: files });
	const paths = files.map((file) => join(task.sourcePath, file));
	await writeFile(paths[0], "denied-source");
	await writeFile(paths[1], "selected-source");
	await writeFile(join(task.cwd, files[1]), "workspace-copy");
	extraCalls.set(1, ["read_project_file_2", "read_project_file"]);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(`${r.toolName}:${r.resolvedTarget}`);
			return r.toolName === "read_project_file_2" ? "allow_once" : "deny";
		}),
	);
	open();
	files.reverse();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed" });
	expect(approvals).toEqual([`read_project_file_2:${paths[1]}`, `read_project_file:${paths[0]}`]);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("selected-source");
	expect(calls.join("")).not.toMatch(/denied-source|workspace-copy|one\.csv|材料二\.md/);
}, 20000);

it("多源冷继续拒绝换序，恢复原清单时只批准尚未读取的文件", async () => {
	const files = ["first.md", "second.md"];
	const { service, project, task, open, state, calls, extraCalls, failures, events } = await batchFixture({
		sourceFile: files,
	});
	const paths = files.map((file) => join(task.sourcePath, file));
	await writeFile(paths[0], "original-first");
	await writeFile(paths[1], "original-second");
	extraCalls.set(1, "read_project_file").set(3, "read_project_file_2");
	failures.add(2);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(r.resolvedTarget!);
			return "allow_once";
		}),
	);
	const first = open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed" });
	const path = (await state())!.sessionPath!;
	await first.close();
	expect(approvals).toEqual([paths[0]]);
	await writeFile(paths[0], "changed-first");
	const reordered = open(undefined, undefined, [...files].reverse());
	expect(await reordered.resolveSessionAccess(path)).toMatchObject({ readHistory: false, resume: false });
	await expect(reordered.readDesktopHistory(path)).rejects.toThrow();
	await reordered.close();
	open();
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(() => events.length, { timeout: 10000 }).toBe(4);
	expect(await state()).toMatchObject({ status: "completed", sessionPath: path });
	expect(calls).toHaveLength(4);
	expect(calls[3]).toContain("original-first");
	expect(calls[3]).toContain("original-second");
	expect(calls[3]).not.toContain("changed-first");
	expect(approvals).toEqual(paths);
}, 30000);

it("多源清单末项按原传入顺序审批，替换文件不交付新内容", async () => {
	const files = Array.from({ length: 8 }, (_, i) => `reference-${i}.csv`);
	const { open, task, service, project, calls, extraCalls, state } = await batchFixture({ sourceFile: files });
	const last = join(task.sourcePath, files[7]);
	await writeFile(last, "before-replacement");
	await writeFile(join(task.sourcePath, "unlisted.txt"), "outside-selection");
	extraCalls.set(1, "read_project_file_8");
	const approved: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approved.push(r.resolvedTarget!);
			await rename(last, `${last}.saved`);
			await writeFile(last, "after-replacement");
			return "allow_once";
		}),
	);
	open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed" });
	expect(approved).toEqual([last]);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("failed");
	expect(calls.join("")).not.toMatch(/reference-7\.csv|after-replacement|outside-selection|read_project_file_9/);
}, 20000);

it("多源清单仅允许一至八个互异的顶层源文件", async () => {
	const { open, calls } = await batchFixture();
	for (const files of [
		[],
		["first.txt", "FIRST.TXT"],
		["one.csv", "../other.txt"],
		["NUL.txt"],
		Array.from({ length: 9 }, (_, i) => `file${i}.md`),
	]) {
		expect(() => open(undefined, undefined, files)).toThrow();
	}
	expect(calls).toEqual([]);
});

it("宿主签发后任务源目录与原始策略不符，模型不得接收任何输入", async () => {
	const { task, open, service, project, state, workspace, calls } = await batchFixture({ sourceFile: "ref.txt" });
	task.sourcePath = join(workspace, "changed");
	await mkdir(task.sourcePath);
	open();
	await service.runTask(project.id, task.id);
	await expect
		.poll(state, { timeout: 10000 })
		.toMatchObject({ status: "failed", error: "Invalid batch session binding" });
	expect(calls).toEqual([]);
}, 15000);

it("拒绝源目录与写入区或会话存储重叠，不开始任何模型请求", async () => {
	const { task, open, directory, workspace, calls } = await batchFixture({ sourceFile: "ref.txt" });
	for (const root of [workspace, task.cwd, directory, join(task.cwd, "input"), join(directory, "nested")]) {
		await mkdir(root, { recursive: true });
		task.sourcePath = root;
		expect(() => open()).toThrow("Invalid batch source root");
	}
	expect(calls).toEqual([]);
});

it("受管 Batch 未绑定新建时，目录已有文件不是本次产物", async () => {
	const { service, project, task, open, state } = await batchFixture();
	await service.updateProject(project.id, { artifactPatterns: ["answer.txt"] });
	await writeFile(join(task.cwd, "answer.txt"), "previous");
	open();
	await service.runTask(project.id, task.id);
	await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(failed|completed)$/);
	expect(await state()).toMatchObject({ status: "failed", error: "产物缺失: answer.txt" });
}, 20000);

it.each(["allow_once", "deny"] as const)(
	"受管 Batch 双产物逐个审批，第二项 %s 不影响首项且不能冒认同名文件",
	async (decision) => {
		const outputs = ["answer.txt", "结论.md"];
		const { service, project, task, open, state, calls, extraCalls } = await batchFixture({
			createArtifact: true,
			outputs,
		});
		extraCalls.set(2, "create_project_file_2");
		const approved: string[] = [];
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
				approved.push(request.resolvedTarget!);
				if (approved.length === 1) return "allow_once";
				if (decision === "deny") await writeFile(join(task.cwd, outputs[1]), "outside", { flag: "wx" });
				return decision;
			}),
		);
		open();
		await service.runTask(project.id, task.id);
		await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(failed|completed)$/);
		expect(approved).toEqual(outputs.map((file) => join(task.cwd, file)));
		expect(calls).toHaveLength(3);
		expect(calls[0]).toContain("create_project_file_2");
		expect(calls[0]).not.toContain(outputs[1]);
		expect(await readFile(approved[0], "utf8")).toBe("generated");
		expect(await readFile(approved[1], "utf8")).toBe(decision === "deny" ? "outside" : "second");
		expect(await state()).toMatchObject(
			decision === "deny" ? { status: "failed", error: "产物缺失: 结论.md" } : { status: "completed" },
		);
	},
	20000,
);

it("同帧逆序调用两个目标，审批与缺失项按工具身份而非到达顺序结算", async () => {
	const { service, project, task, open, state, extraCalls, calls } = await batchFixture({
		createArtifact: true,
		outputs: ["answer.txt", "summary.md"],
	});
	extraCalls.set(1, ["create_project_file_2", "create_project_file"]);
	const approved: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approved.push(r.resolvedTarget!);
			return r.toolName === "create_project_file_2" ? "allow_once" : "deny";
		}),
	);
	open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", error: "产物缺失: answer.txt" });
	expect(approved).toEqual([join(task.cwd, "summary.md"), join(task.cwd, "answer.txt")]);
	expect(await readFile(approved[0], "utf8")).toBe("second");
	expect(existsSync(approved[1])).toBe(false);
	expect(calls).toHaveLength(2);
}, 20000);

it("单文件绑定切换为同一项清单后可以原地继续，既有结果不再执行", async () => {
	const { service, project, task, open, state, failures, calls, events } = await batchFixture({
		createArtifact: true,
	});
	failures.add(2);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(r.resolvedTarget!);
			return "allow_once";
		}),
	);
	const first = open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed" });
	const sessionPath = (await state())!.sessionPath;
	await first.close();
	open(undefined, ["answer.txt"]);
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(() => events.length, { timeout: 10000 }).toBe(4);
	expect(await state()).toMatchObject({ status: "completed", sessionPath });
	expect(approvals).toEqual([join(task.cwd, "answer.txt")]);
	expect(calls).toHaveLength(3);
}, 30000);

it.each(["resumeTaskAfterFailure", "deleteTask", "deleteAllTasks"] as const)(
	"部分产物拒绝后的 %s 不得重开已正常结束的轮次或删除已批准文件",
	async (action) => {
		const { service, project, task, open, state, calls, extraCalls, events } = await batchFixture({
			createArtifact: true,
			outputs: ["answer.txt", "summary.md"],
		});
		extraCalls.set(2, "create_project_file_2");
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) =>
				r.toolName === "create_project_file" ? "allow_once" : "deny",
			),
		);
		const first = open();
		await service.runTask(project.id, task.id);
		await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed", error: "产物缺失: summary.md" });
		const original = await state();
		await first.close();
		open();
		const result =
			action === "deleteAllTasks" ? service.deleteAllTasks(project.id) : service[action](project.id, task.id);
		await expect(result).rejects.toMatchObject({
			code: action === "resumeTaskAfterFailure" ? "BATCH_TASK_NOT_RESUMABLE" : "BATCH_PROJECT_SESSION_PROTECTED",
		});
		expect(await state()).toEqual(original);
		expect(events).toEqual(["task.started", "task.failed"]);
		expect(calls).toHaveLength(3);
		expect(await readFile(join(task.cwd, "answer.txt"), "utf8")).toBe("generated");
		expect(existsSync(join(task.cwd, "summary.md"))).toBe(false);
	},
	20000,
);

it("受管 Batch 双产物中途失败，原清单冷继续只创建第二项，换序不能接管", async () => {
	const outputs = ["answer.txt", "summary.md"];
	const { service, project, task, open, state, calls, extraCalls, failures, events } = await batchFixture({
		createArtifact: true,
		outputs,
	});
	extraCalls.set(3, "create_project_file_2");
	failures.add(2);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(r.resolvedTarget!);
			return "allow_once";
		}),
	);
	const original = open();
	await service.runTask(project.id, task.id);
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "failed" });
	const path = (await state())!.sessionPath!;
	await original.close();
	expect(approvals).toEqual([join(task.cwd, "answer.txt")]);
	outputs.reverse();
	const changed = open();
	expect(await changed.resolveSessionAccess(path)).toMatchObject({ resume: false, readHistory: false });
	await changed.close();
	outputs.reverse();
	const next = open();
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(() => events.length, { timeout: 10000 }).toBe(4);
	expect(events.at(-1)).toBe("task.completed");
	await expect.poll(state).toMatchObject({ status: "completed", sessionPath: path });
	expect(approvals).toEqual(outputs.map((file) => join(task.cwd, file)));
	expect(calls).toHaveLength(4);
	expect(
		next
			.getMessages(task.id)
			.filter((m) => m.role === "toolResult")
			.map((m) => m.toolName),
	).toEqual(["create_project_file", "create_project_file_2"]);
	expect(await Promise.all(approvals.map((file) => readFile(file, "utf8")))).toEqual(["generated", "second"]);
}, 30000);

it("受管 Batch 输出清单拒绝空项、规范化重名、目录、设备及超额", async () => {
	const outputs = ["first.txt"];
	const { open, calls } = await batchFixture({ createArtifact: true, outputs });
	for (const names of [
		[],
		["foo.txt", "FOO.TXT"],
		["first.txt", "../other.md"],
		["CON.txt"],
		Array.from({ length: 9 }, (_, n) => `file${n}.txt`),
	]) {
		outputs.splice(0, outputs.length, ...names);
		expect(() => open()).toThrow();
	}
	expect(calls).toEqual([]);
});

it("受管 Batch 审批期间其他写者抢建同名文件，不能用它冒充任务产物", async () => {
	const { service, project, task, open, events, state } = await batchFixture({ createArtifact: true });
	const artifact = join(task.cwd, "answer.txt");
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			await writeFile(artifact, "outside", { flag: "wx" });
			return "allow_once";
		}),
	);
	open();
	await service.runTask(project.id, task.id);
	await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(completed|failed)$/);
	expect(await readFile(artifact, "utf8")).toBe("outside");
	expect(await state()).toMatchObject({ status: "failed" });
	expect(events).toEqual(["task.started", "task.failed"]);
}, 20000);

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

async function groupFixture(files = false, dedicated = false) {
	const f = await fixture(files, undefined, files ? "reference.txt" : undefined);
	const roots = ["source-a", "source-b", "source-c"].map((name) => join(f.workspace, name));
	for (const path of roots) await mkdir(path);
	const runtimes = new Map<string, DesktopRuntimeHost>();
	const service = new BatchTaskService((task) => {
		if (dedicated)
			return {
				createDedicated: () => {
					const runtime = f.open(task.cwd, directory(task), task);
					runtimes.set(task.id, runtime);
					return runtime;
				},
			};
		const runtime = runtimes.get(task.id);
		if (!runtime) throw new Error("Missing managed task route");
		return runtime;
	});
	const project = await service.createProject({
		name: "group",
		folders: roots,
		concurrency: 2,
		prompt: "batch-input",
		executionMode: "sandbox",
		modelKey: "local/offline",
		artifactPatterns: files ? ["answer.txt"] : undefined,
	});
	function directory(task: BatchTask) {
		return join(project.id, ".pi-square", "sessions", task.id);
	}
	if (!dedicated)
		for (const task of project.tasks) {
			runtimes.set(task.id, f.open(task.cwd, directory(task), task));
		}
	const started: string[] = [];
	const failures: string[] = [];
	onTestFinished(
		subscribeBatchTaskEvents((event) => {
			if (event.projectId !== project.id) return;
			if (event.type === "task.started") started.push(event.taskId);
			if (event.type === "task.failed") failures.push(`${event.taskId}: ${event.error}`);
		}),
	);
	const statuses = async () => (await service.getProject(project.id)).tasks.map((t) => t.status);
	return { f, project, service, runtimes, started, directory, statuses, failures };
}

it.each(["deleteTask", "deleteAllTasks", "retryTask", "runTask"] as const)(
	"没有状态回执的专属会话目录不得被 %s 清空或回退普通执行",
	async (action) => {
		const { project, directory, f } = await groupFixture();
		const task = project.tasks[0];
		await mkdir(directory(task));
		await writeFile(join(directory(task), "reserved"), "reserved");
		const marker = join(task.cwd, "protected.txt");
		await writeFile(marker, "original");
		const shared = f.open(f.workspace, join(f.workspace, ".pi-square", "sessions"));
		const service = new BatchTaskService(() => shared);
		if (action === "runTask") {
			await service.runTask(project.id, task.id);
			await expect
				.poll(async () => (await service.getProject(project.id)).tasks[0])
				.toMatchObject({
					status: "failed",
					error: "Invalid batch session binding",
				});
			expect(existsSync(join(task.cwd, ".tmp"))).toBe(false);
		} else {
			const result =
				action === "deleteAllTasks" ? service.deleteAllTasks(project.id) : service[action](project.id, task.id);
			await expect(result).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
		}
		expect(await readFile(join(directory(task), "reserved"), "utf8")).toBe("reserved");
		expect(await readFile(marker, "utf8")).toBe("original");
		expect(f.calls).toEqual([]);
	},
	15000,
);

it("独占批次单槽连续执行，前一组子进程必须先退出再启动下一组", async () => {
	const { f, project, statuses, service } = await groupFixture(false, true);
	await service.updateProject(project.id, { concurrency: 1 });
	const counts: number[] = [];
	f.preparePrompt(async () => {
		counts.push(f.live().length);
	});
	await service.startProject(project.id);
	await expect.poll(statuses, { timeout: 15000 }).toEqual(["completed", "completed", "completed"]);
	expect(counts).toEqual([2, 2, 2]);
	await expect.poll(() => f.live().length, { timeout: 5000 }).toBe(0);
	expect(f.children.map(({ child }) => child.exitCode)).toEqual([0, 0, 0, 0, 0, 0]);
	expect(f.calls).toHaveLength(3);
}, 30000);

it("独占批次在中止后释放两端，撤回的排队项没有实例，原路径显式续问", async () => {
	const { f, project, service, runtimes, statuses } = await groupFixture(false, true);
	const [task] = project.tasks;
	await service.updateProject(project.id, { concurrency: 1 });
	f.pauseStream(true);
	await service.startProject(project.id);
	await expect.poll(() => f.calls.length, { timeout: 10000 }).toBe(1);
	const path = runtimes.get(task.id)!.getSessionPath(task.id);
	await expect(service.stopProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
	await expect.poll(() => f.live().length, { timeout: 5000 }).toBe(0);
	expect([...runtimes.keys()]).toEqual([task.id]);
	expect(await statuses()).toEqual(["paused", "pending", "pending"]);
	f.pauseStream(false);
	await service.resumeTask(project.id, task.id, "only-this-resume");
	await expect.poll(statuses, { timeout: 10000 }).toEqual(["completed", "pending", "pending"]);
	await expect.poll(() => f.live().length, { timeout: 5000 }).toBe(0);
	expect((await service.getProject(project.id)).tasks[0].sessionPath).toBe(path);
	expect(f.calls).toHaveLength(2);
	expect(f.calls[1]).toContain("only-this-resume");
	expect(f.children.map(({ child }) => child.exitCode)).toEqual([0, 0, 0, 0]);
}, 30000);

it("独占批次失败后交锁，原操作库冷继续不重复审批或新建", async () => {
	const { f, project, service, statuses } = await groupFixture(true, true);
	const [task] = project.tasks;
	f.failures.add(2);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(r.resolvedTarget!);
			return "allow_once";
		}),
	);
	await service.runTask(project.id, task.id);
	await expect.poll(statuses, { timeout: 10000 }).toEqual(["failed", "pending", "pending"]);
	await expect.poll(() => f.live().length, { timeout: 5000 }).toBe(0);
	const path = (await service.getProject(project.id)).tasks[0].sessionPath;
	await service.resumeTaskAfterFailure(project.id, task.id);
	await expect.poll(statuses, { timeout: 10000 }).toEqual(["completed", "pending", "pending"]);
	await expect.poll(() => f.live().length, { timeout: 5000 }).toBe(0);
	expect((await service.getProject(project.id)).tasks[0].sessionPath).toBe(path);
	expect(approvals).toEqual([join(task.cwd, "answer.txt")]);
	expect(f.calls).toHaveLength(3);
	expect(await readFile(approvals[0], "utf8")).toBe("generated");
	await expect(service.deleteTaskSession(project.id, task.id)).rejects.toMatchObject({
		code: "BATCH_PROJECT_SESSION_PROTECTED",
	});
	expect(f.children).toHaveLength(4);
}, 30000);

it("独占批次正在交锁时停止项目，必须报告在途关闭失败并保留原句柄", async () => {
	const { f, project, service, runtimes, statuses } = await groupFixture(false, true);
	const [task] = project.tasks;
	await service.updateProject(project.id, { concurrency: 1 });
	const gate = new EventEmitter();
	const closing = once(gate, "closing");
	const withdrawn = once(gate, "withdrawn");
	onTestFinished(
		subscribeBatchTaskEvents((event) => {
			if (event.projectId === project.id && event.type === "task.dequeued") gate.emit("withdrawn");
		}),
	);
	f.preparePrompt(async (id) => {
		if (id === task.id)
			vi.spyOn(runtimes.get(id)!, "close").mockImplementationOnce(async () => {
				gate.emit("closing");
				await once(gate, "release");
				throw new Error("interrupted shutdown");
			});
	});
	await service.startProject(project.id);
	await closing;
	expect.soft(occupiedBatchProjects()).toContain(project.id);
	const stop = service.stopProject(project.id);
	await withdrawn;
	gate.emit("release");
	try {
		await expect(stop).rejects.toThrow("interrupted shutdown");
		expect(occupiedBatchProjects()).toContain(project.id);
		await service.stopProject(project.id);
		expect(occupiedBatchProjects()).not.toContain(project.id);
		expect(f.live()).toHaveLength(0);
		expect(await statuses()).toEqual(["completed", "pending", "pending"]);
		expect(f.calls).toHaveLength(1);
	} finally {
		await abortTask(project.id, task.id);
	}
}, 20000);

it("独占批次关闭未确认时保留槽和完成状态，项目停止只重试清理并撤回等待项", async () => {
	const { f, project, service, runtimes, statuses } = await groupFixture(false, true);
	const [task] = project.tasks;
	await service.updateProject(project.id, { concurrency: 1 });
	f.preparePrompt(async (id) => {
		if (id === task.id) vi.spyOn(runtimes.get(id)!, "close").mockRejectedValueOnce(new Error("unconfirmed close"));
	});
	await service.startProject(project.id);
	await expect
		.poll(
			async () =>
				(await statuses())[0] === "completed" && !getExecutingTaskIds().includes(task.id) && isTaskRunning(task.id),
			{ timeout: 10000 },
		)
		.toBe(true);
	expect(f.live()).toHaveLength(2);
	expect(f.calls).toHaveLength(1);
	try {
		await service.stopProject(project.id);
		expect(f.live()).toHaveLength(0);
		expect(await statuses()).toEqual(["completed", "pending", "pending"]);
		expect(f.calls).toHaveLength(1);
	} finally {
		await abortTask(project.id, task.id);
	}
}, 20000);

it("批次运行中路由撤销，整批停止仍须中止原宿主并撤回排队项", async () => {
	const { f, project, service, runtimes, started, statuses, directory } = await groupFixture();
	const [a, , c] = project.tasks;
	f.pauseStream(true);
	await service.startProject(project.id);
	await expect.poll(() => f.calls.length, { timeout: 10000 }).toBe(2);
	const owner = runtimes.get(a.id)!;
	runtimes.delete(a.id);
	try {
		await expect(service.stopProject(project.id)).rejects.toThrow("Missing managed task route");
		await expect.poll(statuses, { timeout: 3000 }).toEqual(["paused", "paused", "pending"]);
		expect(started).toHaveLength(2);
		expect(existsSync(directory(c))).toBe(false);
		expect(f.calls).toHaveLength(2);
	} finally {
		runtimes.set(a.id, owner);
		await Promise.allSettled(project.tasks.map((t) => abortTask(project.id, t.id)));
	}
}, 20000);

it("三个任务同名来源与产物逐项审批，只有拒绝的任务验收失败", async () => {
	const { f, project, service, statuses } = await groupFixture(true);
	const denied = project.tasks[1];
	f.selectTool((input) => {
		const request = JSON.parse(input) as { input: { type: string }[] };
		const results = request.input.filter((item) => item.type === "function_call_output");
		return ["read_project_file", "create_project_file"][results.length];
	});
	const approvals: string[] = [];
	for (const task of project.tasks) await writeFile(join(task.sourcePath, "reference.txt"), `material-${task.id}`);
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (r) => {
			approvals.push(`${r.sessionId}:${r.resolvedTarget}`);
			return r.sessionId === denied.id && r.capability === "file.write" ? "deny" : "allow_once";
		}),
	);
	await service.startProject(project.id);
	await expect.poll(statuses, { timeout: 20000 }).toEqual(["completed", "failed", "completed"]);
	expect(approvals).toHaveLength(6);
	expect(f.calls).toHaveLength(9);
	for (const task of project.tasks) {
		const output = join(task.cwd, "answer.txt");
		expect(approvals).toContain(`${task.id}:${join(task.sourcePath, "reference.txt")}`);
		expect(approvals).toContain(`${task.id}:${output}`);
		const inputs = f.calls.filter((body) => body.includes(task.name));
		expect(inputs).toHaveLength(3);
		expect(inputs[1]).toContain(`material-${task.id}`);
		for (const other of project.tasks)
			if (other !== task) expect(inputs.join("")).not.toContain(`material-${other.id}`);
		if (task === denied) expect(existsSync(output)).toBe(false);
		else expect(await readFile(output, "utf8")).toBe("generated");
	}
}, 30000);

it("批量启动三个独占任务按项目并发上限运行，中止一个只给排队项让位，重开不串历史", async () => {
	const { f, project, service, runtimes, started, directory, statuses, failures } = await groupFixture();
	const [a, b, c] = project.tasks;
	f.pauseStream(true);
	const last = runtimes.get(c.id)!;
	runtimes.delete(c.id);
	await expect(service.startProject(project.id)).rejects.toThrow("Missing managed task route");
	expect(project.tasks.some((t) => isTaskRunning(t.id))).toBe(false);
	runtimes.set(c.id, last);
	const start = await service.startProject(project.id);
	expect(start.queuedTaskIds).toEqual([c.id]);
	await expect.poll(() => f.calls.length, { timeout: 10000 }).toBe(2);
	expect(failures).toEqual([]);
	expect([...started].sort()).toEqual([a.id, b.id].sort());
	expect(await statuses()).toEqual(["running", "running", "pending"]);
	await expect(service.stopTask(project.id, a.id)).rejects.toThrow("does not support delete");
	await expect.poll(() => f.calls.length, { timeout: 10000 }).toBe(3);
	expect(started[2]).toBe(c.id);
	expect(await statuses()).toEqual(["paused", "running", "running"]);
	for (const task of [b, c]) await runtimes.get(task.id)!.abort(task.id);
	await expect.poll(statuses).toEqual(["paused", "paused", "paused"]);
	const saved = (await service.getProject(project.id)).tasks;
	for (const task of saved) {
		expect(task.sessionId).toBe(task.id);
		expect(dirname(dirname(task.sessionPath!))).toBe(directory(task));
		await runtimes.get(task.id)!.close();
		runtimes.set(task.id, f.open(task.cwd, directory(task), task));
	}
	f.pauseStream(false);
	await service.startProject(project.id);
	await expect.poll(statuses, { timeout: 20000 }).toEqual(["completed", "completed", "completed"]);
	expect(f.calls).toHaveLength(6);
	for (const task of saved) {
		const runtime = runtimes.get(task.id)!;
		expect(runtime.getSessionPath(task.id)).toBe(task.sessionPath);
		expect(runtime.getMessages(task.id).filter((m) => m.role === "user")).toHaveLength(2);
		expect(f.calls.filter((body) => body.includes(task.name))).toHaveLength(2);
	}
	await expect(service.resetProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
}, 60000);

it("任务专属根不能指向兄弟任务，回执目录不应在拒绝后创建", async () => {
	const f = await fixture();
	const source = join(f.workspace, "source");
	await mkdir(source);
	let runtime: DesktopRuntimeHost;
	const service = new BatchTaskService(() => runtime);
	const project = await service.createProject({
		name: "group",
		folders: [source],
		concurrency: 1,
		prompt: "blocked",
		executionMode: "sandbox",
	});
	const [task] = project.tasks;
	const wrong = join(project.id, ".pi-square", "sessions", "sibling");
	runtime = f.open(task.cwd, wrong, task);
	await service.runTask(project.id, task.id);
	await expect
		.poll(async () => (await service.getProject(project.id)).tasks[0])
		.toMatchObject({ status: "failed", error: "Invalid batch session binding" });
	expect(existsSync(wrong)).toBe(false);
	expect(f.calls).toEqual([]);
});

it.each(["sandbox", "opening"] as const)(
	"首发前在 %s 中止，迟到回执不可派发或遗失已建会话",
	async (phase) => {
		const { service, project, task, open, calls, state, events } = await batchFixture();
		const runtime = open();
		const gate = new EventEmitter();
		const entered = once(gate, "waiting");
		async function block() {
			gate.emit("waiting");
			await once(gate, "release");
		}
		if (phase === "sandbox") checkSandbox.mockImplementationOnce(block);
		else {
			const create = runtime.createSession.bind(runtime);
			vi.spyOn(runtime, "createSession").mockImplementationOnce(async (config) => {
				const session = await create(config);
				await block();
				return session;
			});
		}
		await service.runTask(project.id, task.id);
		await entered;
		const occupied = isTaskRunning(task.id);
		const stopping = abortTask(project.id, task.id);
		gate.emit("release");
		await stopping;
		await expect
			.poll(async () => events.length > 0 || (!isTaskRunning(task.id) && occupied), { timeout: 10000 })
			.toBe(true);
		expect(calls).toHaveLength(0);
		expect(occupied).toBe(true);
		if (phase === "opening") {
			expect(await state()).toMatchObject({
				status: "paused",
				sessionId: task.id,
				sessionPath: runtime.getSessionPath(task.id),
			});
			expect(events).toEqual(["task.paused"]);
			await service.resumeTask(project.id, task.id, "new-explicit-input");
		} else {
			expect(await state()).toBeUndefined();
			await service.runTask(project.id, task.id);
		}
		await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed" });
		expect(calls).toHaveLength(1);
		if (phase === "opening") expect(calls[0]).not.toContain("original-request");
	},
	25000,
);

it("受管会话首开回执在途时不能删除任务或清空其工作目录", async () => {
	const { service, project, task, open, calls, state } = await batchFixture();
	const runtime = open();
	const gate = new EventEmitter();
	const entered = once(gate, "opened");
	const create = runtime.createSession.bind(runtime);
	vi.spyOn(runtime, "createSession").mockImplementationOnce(async (config) => {
		const session = await create(config);
		gate.emit("opened");
		await once(gate, "release");
		return session;
	});
	await service.runTask(project.id, task.id);
	await entered;
	const marker = join(task.cwd, "preserve.txt");
	await writeFile(marker, "before");
	const [result] = await Promise.allSettled([service.deleteTask(project.id, task.id)]);
	gate.emit("release");
	await expect.poll(async () => (await state())?.status, { timeout: 10000 }).toMatch(/^(failed|completed)$/);
	expect(result).toMatchObject({ status: "rejected", reason: { code: "BATCH_TASK_RUNNING" } });
	expect(await readFile(marker, "utf8")).toBe("before");
	expect(await state()).toMatchObject({ status: "completed", sessionId: task.id });
	expect(calls).toHaveLength(1);
}, 20000);

it.each([false, true])(
	"模式不兼容且未开库时不新建或删除专属目录，预先存在=%s",
	async (existing) => {
		const { f, service, project, directory, statuses } = await groupFixture();
		const [task] = project.tasks;
		if (existing) await mkdir(directory(task));
		await service.updateProject(project.id, { executionMode: "full-access" });
		await service.runTask(project.id, task.id);
		await expect.poll(statuses).toEqual(["failed", "pending", "pending"]);
		expect(f.calls).toEqual([]);
		expect(existsSync(directory(task))).toBe(existing);
		await service.updateProject(project.id, { executionMode: "sandbox" });
		if (existing) {
			await expect(service.retryTask(project.id, task.id)).rejects.toMatchObject({
				code: "BATCH_PROJECT_SESSION_PROTECTED",
			});
			return;
		}
		await service.retryTask(project.id, task.id);
		await expect.poll(statuses, { timeout: 10000 }).toEqual(["completed", "pending", "pending"]);
		expect(f.calls).toHaveLength(1);
	},
	20000,
);

it("临时目录准备失败未开库，排除冲突后允许显式重试", async () => {
	const { f, service, project, directory, statuses } = await groupFixture();
	const [task] = project.tasks;
	const tmp = join(task.cwd, ".tmp");
	await writeFile(tmp, "block");
	await service.runTask(project.id, task.id);
	await expect.poll(statuses).toEqual(["failed", "pending", "pending"]);
	expect(await readFile(tmp, "utf8")).toBe("block");
	expect(existsSync(directory(task))).toBe(false);
	await rm(tmp);
	await service.retryTask(project.id, task.id);
	await expect.poll(statuses, { timeout: 10000 }).toEqual(["completed", "pending", "pending"]);
	expect(f.calls).toHaveLength(1);
}, 20000);

it("停止后改名尚未返回，立即继续须入原队列，旧请求不复活", async () => {
	const { service, project, task, open, calls, state } = await batchFixture();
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
	try {
		await expect(service.stopTask(project.id, task.id)).rejects.toThrow("does not support delete");
		const resumed = await service.resumeTask(project.id, task.id, "only-after-stop");
		expect(resumed.queuedTaskIds).toEqual([task.id]);
	} finally {
		gate.emit("release");
	}
	await expect.poll(state, { timeout: 10000 }).toMatchObject({ status: "completed", sessionId: task.id });
	expect(calls).toHaveLength(1);
	expect(calls[0]).toContain("only-after-stop");
	expect(calls[0]).not.toContain("original-request");
}, 20000);

it("准备提示词时停止，排队项接手时不得已发出上一项请求", async () => {
	const { f, project, service, statuses } = await groupFixture();
	const [a, b] = project.tasks;
	await service.updateProject(project.id, { concurrency: 1 });
	const gate = new EventEmitter();
	const reached = once(gate, "preparing");
	f.preparePrompt(async (id) => {
		if (id !== a.id) return;
		gate.emit("preparing");
		await once(gate, "release");
	});
	await service.runTask(project.id, a.id);
	await reached;
	try {
		await service.runTask(project.id, b.id);
		await expect(service.stopTask(project.id, a.id)).rejects.toThrow("does not support delete");
	} finally {
		gate.emit("release");
	}
	await expect.poll(statuses, { timeout: 10000 }).toEqual(["paused", "completed", "pending"]);
	expect(f.calls).toHaveLength(1);
	expect(f.calls[0]).toContain(b.name);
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

it.each(["deleteProject", "resetProject", "deleteTask", "deleteAllTasks", "retryTask"] as const)(
	"批次 %s 保留任务工作区内的嵌套会话和任务登记",
	async (action) => {
		const { service, project, task, open, calls } = await batchFixture();
		open();
		const store = join(task.cwd, "child", ".pi-square", "sessions", "unknown.pi");
		await mkdir(store, { recursive: true });
		const marker = join(store, "writer.lock");
		await writeFile(marker, "kept");
		const result =
			action === "deleteTask" || action === "retryTask"
				? service[action](project.id, task.id)
				: service[action](project.id);
		await expect(result).rejects.toMatchObject({ code: "BATCH_PROJECT_SESSION_PROTECTED" });
		expect(await readFile(marker, "utf8")).toBe("kept");
		expect(await service.listProjects()).toMatchObject([
			{ id: project.id, tasks: [{ id: task.id, status: "pending" }] },
		]);
		expect(calls).toHaveLength(0);
	},
	20000,
);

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

it("受管完成状态原子写失败不能先发成功；失败回执保留会话和文件", async () => {
	const { service, project, task, open, calls, state, events } = await batchFixture({ createArtifact: true });
	onTestFinished(getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "allow_once"));
	const runtime = open();
	const write = atomic.atomicWriteJSONAsync;
	const target = join(project.id, ".pi-square", "task-states.json");
	const writer = vi.spyOn(atomic, "atomicWriteJSONAsync").mockImplementation(async (path, value) => {
		if (path === target && (value as Record<string, BatchTaskState>)[task.id]?.status === "completed")
			throw new Error("terminal write failed");
		await write(path, value);
	});
	onTestFinished(() => writer.mockRestore());
	await service.runTask(project.id, task.id);
	await expect
		.poll(state, { timeout: 10000 })
		.toMatchObject({ status: "failed", error: "terminal write failed", sessionId: task.id });
	expect((await state())?.sessionPath).toBe(runtime.getSessionPath(task.id));
	expect(events).toEqual(["task.started", "task.failed"]);
	expect(await readFile(join(task.cwd, "answer.txt"), "utf8")).toBe("generated");
	expect(calls).toHaveLength(2);
}, 20000);

it("受管首次原子写失败不派发，后续失败状态仍能提交原会话身份", async () => {
	const { service, project, task, open, calls, state, events } = await batchFixture();
	const runtime = open();
	const write = atomic.atomicWriteJSONAsync;
	const target = join(project.id, ".pi-square", "task-states.json");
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
	const file = join(project.id, ".pi-square", "task-states.json");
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
						error: "Unsupported Durable product input",
					}),
		});
		expect((await state())?.error).not.toContain("Unexpected Kernel");
		expect(calls).toHaveLength(0);
	},
	15000,
);

it("单条长输入保持原轮次，冷重开不重复派发，排队撤回和清空不丢原文", async () => {
	const { workspace: cwd, open, calls, pauseStream } = await fixture();
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const first = open(cwd, directory);
	const config = { cwd, executionMode: "sandbox" as const };
	const initial = await first.createConversation({ ...config, sessionId: "family" });
	const path = initial.sessionPath!;
	expect(path).toBeTruthy();
	const request = { text: `续问-${"汉".repeat(49000)}`, messageId: "large-input" };
	const completed: string[] = [];
	const off = initial.subscribe((event) => {
		if (event.type === "conversation.turn.completed") completed.push(event.turnId);
	});
	const result = await initial.prompt(request);
	off();
	expect(completed).toEqual([result.turnId]);
	expect(result.status).toBe("completed");
	expect(calls).toHaveLength(1);
	expect(calls[0].includes(request.text)).toBe(true);
	await first.close();
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ ...config, sessionPath: path });
	expect((await session.prompt(request)).turnId).toBe(result.turnId);
	expect(session.readMessages()).toHaveLength(2);
	expect(calls).toHaveLength(1);
	pauseStream(true);
	const active = session.prompt("hold");
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(2);
		expect(calls[1].includes(request.text)).toBe(true);
		const text = "🌊".repeat(38000);
		const cancel = new AbortController();
		const waiting = runtime.promptWhenAvailable("family", { text, messageId: "cancel-me" }, cancel.signal);
		const finished = expect(waiting).rejects.toThrow();
		const queued = await runtime.queuePromptIfRunning("family", { text, messageId: "recall-me" });
		if (queued.status !== "queued" || !queued.id) throw new Error("Expected queued prompt ID");
		cancel.abort();
		await finished;
		const recalled = await runtime.recallQueuedMessageAsync("family", queued.id);
		expect(recalled?.text === text).toBe(true);
		expect(recalled?.messageId).toBe("recall-me");
		expect((await runtime.queuePromptIfRunning("family", { text, messageId: "clear-me" })).status).toBe("queued");
		const cleared = await runtime.clearQueueAsync("family");
		expect(cleared.followUp.length === 1 && cleared.followUp[0] === text).toBe(true);
		expect(runtime.getQueueState("family").entries).toEqual([]);
		expect(calls).toHaveLength(2);
	} finally {
		await runtime.abort("family");
		await active;
	}
}, 30000);

it("受管队列并发越过累计上限时不改原队列，仍能跨帧清空并复用被拒的键", async () => {
	const { workspace: cwd, open, calls, pauseStream } = await fixture();
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, executionMode: "sandbox", sessionId: "family" });
	pauseStream(true);
	const active = session.prompt("hold");
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		const text = "海".repeat(300000);
		const enqueue = (messageId: string) => runtime.queuePromptIfRunning("family", { text, messageId });
		const results = await Promise.allSettled(["a", "b", "c", "d"].map(enqueue));
		expect(results.filter((r) => r.status === "fulfilled" && r.value.status === "queued")).toHaveLength(3);
		const index = results.findIndex((r) => r.status === "rejected");
		expect(results[index]).toMatchObject({ reason: { code: "failed", source: "worker" } });
		expect(runtime.getQueueState("family").entries).toHaveLength(3);
		const cleared = await runtime.clearQueueAsync("family");
		expect(cleared.followUp).toHaveLength(3);
		expect(cleared.followUp.every((item) => item === text)).toBe(true);
		const messageId = "abcd"[index];
		expect((await runtime.queuePromptIfRunning("family", { text: "edited", messageId })).status).toBe("queued");
		expect(await runtime.clearQueueAsync("family")).toEqual({ steering: [], followUp: ["edited"] });
		expect(calls).toHaveLength(1);
	} finally {
		await runtime.abort("family");
		await active;
	}
}, 30000);

it("未签认的普通副本不能接管会话，原路径仍可恢复和重提", async () => {
	const { workspace, open, calls } = await fixture();
	const fromHome = join(workspace, "source");
	const toHome = join(workspace, "destination");
	const cwd = join(fromHome, "workspace", "sample");
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = session.sessionPath!;
	const request = { text: "original", messageId: "before-migration" };
	const original = await session.prompt(request);
	expect(original.status).toBe("completed");
	await runtime.close();
	const before = await readFile(path);
	await cp(fromHome, toHome, { recursive: true });
	const other = join(toHome, "workspace", "sample");
	const target = join(other, ".pi-square", "sessions");
	await expect(open(other, target).listSessions(other, target)).rejects.toThrow("Desktop directory read failed");
	expect((await readFile(path)).equals(before)).toBe(true);
	const next = open(cwd, directory);
	const restored = await next.createConversation({ cwd, sessionPath: path, executionMode: "sandbox" });
	expect((await restored.prompt(request)).turnId).toBe(original.turnId);
	expect(calls).toHaveLength(1);
}, 30000);

it.each([".pi-square/sessions", "separate-store"])(
	"清空默认产物保留嵌套受管库 %s，交锁后原路径仍可续问",
	async (store) => {
		const { workspace, open, calls } = await fixture();
		const cwd = join(workspace, "11111111-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const directory = join(cwd, store);
		await mkdir(directory, { recursive: true });
		const runtime = open(cwd, directory);
		const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
		const path = session.sessionPath!;
		const request = { text: "keep history", messageId: "before-clear" };
		const original = await session.prompt(request);
		expect(original.status).toBe("completed");
		const artifact = join(cwd, "output.txt");
		await writeFile(artifact, "temporary");
		const clear = () => clearDefaultArtifacts(workspace, "conversation", () => runtime.protectedSessionRoots());
		expect(await clear()).toBe("running");
		expect(await readFile(artifact, "utf8")).toBe("temporary");
		await runtime.close();
		const before = await readFile(path);
		expect(await clear()).toBeUndefined();
		expect(existsSync(artifact)).toBe(false);
		expect((await readFile(path)).equals(before)).toBe(true);
		const next = open(cwd, directory);
		const restored = await next.createConversation({ cwd, sessionPath: path, executionMode: "sandbox" });
		expect((await restored.prompt(request)).turnId).toBe(original.turnId);
		expect(calls).toHaveLength(1);
		expect((await restored.prompt("next")).status).toBe("completed");
		expect(calls).toHaveLength(2);
	},
	30000,
);

it("受管会话运行时解析原工作区，空闲与撤权都不代表写者已交锁", async () => {
	const { workspace: cwd, open, calls, pauseStream, lease } = await fixture();
	const directory = join(cwd, ".pi-square", "sessions");
	await mkdir(directory, { recursive: true });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = session.sessionPath!;
	pauseStream(true);
	const pending = session.prompt("hold");
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		expect(await runningSessionCwd(runtime, path)).toBe(cwd);
		expect(await runningSessionCwd(runtime, join(directory, "other.pi", "session.sqlite"))).toBeUndefined();
	} finally {
		await runtime.abort("family");
		await pending;
	}
	expect(await runningSessionCwd(runtime, path)).toBeUndefined();
	expect(runtime.protectedSessionRoots()).toEqual([cwd, directory]);
	lease.abort();
	expect(runtime.activeManagedCwd(path)).toBeUndefined();
	expect(runtime.protectedSessionRoots()).toEqual([cwd, directory]);
	await runtime.close();
	expect(runtime.protectedSessionRoots()).toEqual([]);
	expect(calls).toHaveLength(1);
}, 30000);

it("调试面板在受管文件调用后在线及离线读取同一结果，撤权不重开或重新派发", async () => {
	const { workspace: cwd, open, calls, live, lease } = await fixture(true);
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const owners = new ConversationOwnershipCatalog(join(cwd, "owners.json"));
	const service = vi.spyOn(conversationServices, "getDesktopConversationService");
	onTestFinished(() => {
		service.mockRestore();
		vi.mocked(getSharedRuntime).mockReset();
	});
	function connect() {
		const runtime = open(cwd, directory);
		vi.mocked(getSharedRuntime).mockReturnValue(runtime);
		service.mockReturnValue(new conversationServices.DesktopConversationService(runtime, owners));
		return runtime;
	}
	const runtime = connect();
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	onTestFinished(getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "allow_once"));
	expect((await session.prompt("create")).status).toBe("completed");
	const path = session.sessionPath!;
	const records = await readSessionToolCalls(path);
	expect(records).toMatchObject([{ toolName: "create_project_file", args: { content: "generated" }, isError: false }]);
	expect(records[0].result).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text" })]));
	await runtime.close();
	connect();
	expect(await readSessionToolCalls(path)).toEqual(records);
	lease.abort();
	await expect(readSessionToolCalls(path)).rejects.toThrow();
	expect(live()).toHaveLength(0);
	expect(allowedRoots.has(cwd)).toBe(false);
	expect(calls).toHaveLength(2);
}, 60000);

it("受管检索在线与离线都能命中尾页之前正文，不启动写者、不授权文件或交付 Team 历史", async () => {
	const { workspace: cwd, open, calls, live, lease } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const owners = new ConversationOwnershipCatalog(join(cwd, "owners.json"));
	const search = async (runtime: DesktopRuntimeHost, query: string) => {
		const conversations = new conversationServices.DesktopConversationService(runtime, owners);
		const results: DesktopSessionSearchResult[] = [];
		await searchManagedSessions(
			runtime,
			conversations,
			{ query },
			[{ cwd, kind: "project", name: "sample" }],
			new AbortController().signal,
			(r) => results.push(r),
		);
		return results;
	};
	const first = open(cwd, directory);
	const session = await first.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = session.sessionPath!;
	for (let i = 0; i < 21; i++) expect((await session.prompt(`turn-${i}`)).status).toBe("completed");
	const start = session.readHistory()[0];
	if (start.type !== "message" || !start.entryId) throw new Error("Missing committed first message");
	const expected = await search(first, "turn-0");
	expect(expected).toMatchObject([
		{
			session: { path, access: { readHistory: true } },
			match: { field: "userMessage", entryId: start.entryId, snippet: "turn-0" },
		},
	]);
	expect(expected[0].session).not.toHaveProperty("familyPath");
	expect(live()).toHaveLength(2);
	await first.close();
	const runtime = open(cwd, directory);
	expect((await search(runtime, "turn-0"))[0].match).toEqual(expected[0].match);
	expect((await search(runtime, "result-21"))[0].match.field).toBe("assistantMessage");
	const conversations = new conversationServices.DesktopConversationService(runtime, owners);
	expect(await conversations.resolveSearchAccess(cwd, path, "family", "other")).toBeUndefined();
	expect(await conversations.resolveSearchAccess(cwd, path, "other", "coding-agent")).toBeUndefined();
	settings.projects = [];
	expect(await search(runtime, "turn-0")).toEqual([]);
	settings.projects.push({ path: cwd, name: "sample" });
	await owners.register([
		{
			sessionPath: path,
			owner: { kind: "agent-team", teamId: "team", teamSessionId: "s", role: "member" },
			title: "member",
			createdAt: 1,
			updatedAt: 1,
		},
	]);
	expect(await search(runtime, "turn-0")).toEqual([]);
	await owners.removeByTeamSession("team", "s");
	lease.abort();
	expect(await search(runtime, "turn-0")).toEqual([]);
	expect(live()).toHaveLength(0);
	expect(allowedRoots.has(cwd)).toBe(false);
	expect(calls).toHaveLength(21);
}, 60000);

it("桌面查看器离线不启写者，原会话重新运行后更新，转交 Team 或硬撤权立即清空", async () => {
	const { workspace: cwd, open, calls, live, lease, directoryReads } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const first = open(cwd, directory);
	const session = await first.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = session.sessionPath!;
	for (let i = 0; i < 21; i++) expect((await session.prompt(`turn-${i}`)).status).toBe("completed");
	const history = session.readHistory();
	await first.close();
	const runtime = open(cwd, directory);
	const owners = new ConversationOwnershipCatalog(join(cwd, "owners.json"));
	const conversations = new conversationServices.DesktopConversationService(runtime, owners);
	const errors: unknown[] = [];
	const fail = (error: unknown) => errors.push(error);
	const viewer = new DesktopSessionViewer(runtime, conversations, fail);
	onTestFinished(() => viewer.reset());
	const updates: unknown[] = [];
	const beforeClear = await readFile(path);
	const rows = await conversations.listSessions(cwd);
	expect(rows).toMatchObject([{ path, access: { delete: false } }]);
	expect(
		await clearDefaultSessions({
			dir: directory,
			commands: { delete: (target) => runtime.deleteSession(target) },
			runningPaths: () => runtime.getRunningSessionPaths(),
			list: () => conversations.listSessions(cwd),
			onError: (_, error) => {
				throw error;
			},
		}),
	).toBe("incomplete");
	expect((await readFile(path)).equals(beforeClear)).toBe(true);
	const id = await viewer.subscribe(path, (key, snapshot) => updates.push({ key, snapshot }));
	for (const preview of [undefined, new HistoryPreview()]) {
		const { scans, histories } = directoryReads;
		expect((await viewer.open(path, preview)).history).toEqual(preview ? history.slice(-40) : history);
		expect(directoryReads.scans - scans).toBeLessThanOrEqual(6);
		expect(directoryReads.histories - histories).toBe(1);
	}
	expect(live()).toHaveLength(0);
	expect(runtime.getSessionPath("family")).toBeUndefined();
	expect(calls).toHaveLength(21);
	const resumed = await runtime.createConversation({ cwd, sessionPath: path, executionMode: "sandbox" });
	expect((await resumed.prompt("next")).status).toBe("completed");
	await expect
		.poll(() => updates.at(-1), { timeout: 10000 })
		.toEqual({ key: id, snapshot: { history: resumed.readHistory() } });
	await owners.register([
		{
			sessionPath: path,
			owner: { kind: "agent-team", teamId: "team", teamSessionId: "s", role: "member" },
			title: "member",
			createdAt: 1,
			updatedAt: 1,
		},
	]);
	const withdrawn = { history: [], unavailable: true };
	expect(updates.at(-1)).toEqual({ key: id, snapshot: withdrawn });
	await expect(viewer.open(path)).rejects.toThrow();
	await expect(viewer.open(path, new HistoryPreview())).rejects.toThrow();
	await expect(viewer.subscribe(path, fail)).rejects.toThrow();
	await owners.removeByTeamSession("team", "s");
	const next = await viewer.subscribe(path, (key, snapshot) => updates.push({ key, snapshot }));
	const before = updates.length;
	lease.abort();
	expect(updates.slice(before)).toEqual([{ key: next, snapshot: withdrawn }]);
	await expect(viewer.open(path)).rejects.toThrow();
	expect(errors).toEqual([]);
	expect(calls).toHaveLength(22);
}, 60000);

function mirrorFor(runtime: DesktopRuntimeHost, cwd: string, hub?: DesktopRemoteDeviceHub) {
	const projects = [{ cwd, name: "project" }];
	const teamPaths = new Set<string>();
	const terminal: { key: string | undefined; result: string }[] = [];
	const events: unknown[] = [];
	const unused = async (): Promise<never> => {
		throw new Error("Unexpected external request");
	};
	const mirror = new DesktopRemoteMirror({
		runtime,
		conversations: new conversationServices.DesktopConversationService(runtime, {
			filterUserSessions: async (rows) => rows.filter((row) => !teamPaths.has(row.path)),
		}),
		questions: new DesktopUserQuestionBroker(),
		listProjects: async () => projects,
		listSkills: async () => [],
		conversationCwd: join(root, "conversation"),
		conversationLabel: "Conversation",
		isConversationCwd: () => false,
		emit: async (name, payload, key) => {
			if (hub) return hub.broadcast(name, payload, key);
			events.push(payload);
			if (!payload || typeof payload !== "object") return;
			if (name === "session.message" && "kind" in payload && payload.kind === "turn_end")
				terminal.push({ key, result: "turn_end" });
			if (
				name === "session.state" &&
				"status" in payload &&
				typeof payload.status === "string" &&
				["completed", "aborted", "error"].includes(payload.status)
			)
				terminal.push({ key, result: payload.status });
		},
		deviceStatus: () => ({ deviceName: "test", lanEndpoints: [], relayEnabled: false, runningSessionCount: 0 }),
		saveUpload: unused,
		files: { list: unused, stat: unused, read: unused },
		sessionCommands: { rename: unused, delete: unused },
		pins: { list: () => new Map(), set() {}, onChanged: () => () => undefined },
	});
	onTestFinished(() => mirror.stop());
	const request = (method: RemoteRequest["method"], sessionId?: string, payload?: RemoteRequest["payload"]) =>
		mirror.handleRequest({ type: "request", requestId: "r", method, sessionId, payload });
	return { mirror, request, events, terminal, projects, teamPaths };
}

it("受管项目退出手机目录或转交 Team 后，旧键不能继续打开和交付历史", async () => {
	const { workspace: cwd, open, calls } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	expect((await session.prompt("original")).status).toBe("completed");
	const { mirror, request, projects, teamPaths } = mirrorFor(runtime, cwd);
	await mirror.start();
	const [row] = readSessionSummaries(await request("session.list"));
	await request("session.open", row.id);
	const project = projects.pop()!;
	await expect.soft(request("session.open", row.id)).rejects.toMatchObject({ code: "not_found" });
	await expect.soft(request("session.history", row.id)).rejects.toMatchObject({ code: "not_found" });
	projects.push(project);
	const read = runtime.readDesktopHistoryPage.bind(runtime);
	const inFlight = vi.spyOn(runtime, "readDesktopHistoryPage").mockImplementationOnce(async (path, query) => {
		const result = await read(path, query);
		teamPaths.add(path);
		return result;
	});
	await expect.soft(request("session.history", row.id)).rejects.toMatchObject({ code: "not_found" });
	inFlight.mockRestore();
	expect(teamPaths.has(session.sessionPath!)).toBe(true);
	await expect.soft(request("session.history", row.id, { limit: 1 })).rejects.toMatchObject({ code: "not_found" });
	teamPaths.clear();
	expect(await request("session.history", row.id)).toMatchObject({
		entries: [{ text: "original" }, { text: "result-1" }],
	});
	expect(calls).toHaveLength(1);
}, 30000);

it("手机打开受管历史后收到桌面正常和失败终态各一次，随后释放旁观订阅", async () => {
	const { workspace: cwd, open, calls, failures } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const { mirror, request, terminal, events } = mirrorFor(runtime, cwd);
	await mirror.start();
	const { sessions } = (await request("session.list")) as { sessions: { id: string }[] };
	const key = sessions[0].id;
	await request("session.open", key);
	expect(await request("session.history", key, { limit: 40 })).toMatchObject({
		entries: [],
		state: { status: "idle" },
	});
	failures.add(2);
	expect((await session.prompt("success")).status).toBe("completed");
	expect(mirror.diagnostics().liveSessionCount).toBe(0);
	expect((await session.prompt("failure")).status).toBe("failed");
	expect(mirror.diagnostics().liveSessionCount).toBe(0);
	expect(calls).toHaveLength(2);
	expect(events).toContainEqual(expect.objectContaining({ kind: "assistant_delta", text: "result-1" }));
	expect(terminal).toEqual(["turn_end", "completed", "turn_end", "error"].map((result) => ({ key, result })));
}, 30000);

// 使用正式设备路由与会话协议，只将传输介质替换为进程内链路。
function mobileLink(runtime: DesktopRuntimeHost, cwd: string, mobileIdentity = generateIdentityKeyPair()) {
	const desktopIdentity = generateIdentityKeyPair();
	const capabilities = { chat: true, sessionRead: true };
	const events: RemoteEvent[] = [];
	let mirror: DesktopRemoteMirror | undefined;
	let ready: Promise<void> | undefined;
	const hub = new DesktopRemoteDeviceHub(
		{
			onDeviceOnline() {
				mirror = mirrorFor(runtime, cwd, hub).mirror;
				ready = mirror.start();
			},
			onDeviceOffline() {
				mirror?.stop();
				mirror = undefined;
			},
			handleRequest: async (device, request, link) => {
				if (!mirror) throw new Error("No mobile mirror");
				return mirror.handleRequest(
					request,
					hub.captureLink(device, link),
					sha256Hex(JSON.stringify([device, link.connection.getSnapshot().peerIdentityKey])),
					hub.approvalLink(device, link),
				);
			},
			toRemoteError,
		},
		{ offlineGraceMs: 0 },
	);
	onTestFinished(() => hub.dropAll());
	return async () => {
		const client = new FakeTransport();
		const server = new FakeTransport();
		client.connectPeer(server);
		const phone = new RemoteConnection(client, {
			role: "mobile",
			deviceId: "phone",
			deviceName: "Phone",
			capabilities,
			identity: mobileIdentity,
			expectedPeerIdentityKey: desktopIdentity.publicKey,
			resumeFrom: events.at(-1)?.sequence,
		});
		const desktop = new RemoteConnection(server, {
			role: "desktop",
			handshake: "accept",
			deviceId: "desktop",
			deviceName: "Desktop",
			capabilities,
			identity: desktopIdentity,
			expectedPeerIdentityKey: mobileIdentity.publicKey,
			journal: hub.journalFor("phone"),
		});
		hub.attach("phone", { channel: "lan", connection: desktop });
		phone.onEvent((event) => {
			if (event.type === "remote-event") events.push(event.event);
		});
		onTestFinished(async () => {
			await phone.close();
			await desktop.close();
		});
		await desktop.connect();
		await phone.connect();
		await expect.poll(() => hub.isOnline("phone") && phone.getSnapshot().state === "online").toBe(true);
		await ready;
		const [row] = readSessionSummaries(await phone.request("session.list"));
		const key = row.id;
		const request = (method: RemoteRequest["method"], payload?: unknown) => phone.request(method, payload, key);
		return {
			key,
			request,
			events,
			async disconnect() {
				await phone.close();
				await expect.poll(() => hub.isOnline("phone")).toBe(false);
			},
		};
	};
}

it("手机按显式交互授权发起受管文本，桌面批准文件后手机读回并续问，撤权后不再发送", async () => {
	const families = new Set(["family"]);
	const { workspace: cwd, open, calls, lease } = await fixture(true, undefined, undefined, undefined, families);
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	families.clear();
	await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			approvals.push(request.resolvedTarget!);
			return "allow_once";
		}),
	);
	const connect = mobileLink(runtime, cwd);
	const phone = await connect();
	await phone.request("session.open");
	expect(await phone.request("session.prompt", { text: "mobile create" })).toEqual({ accepted: true });
	await expect.poll(() => runtime.getMessages("family").length, { timeout: 10000 }).toBe(4);
	await expect.poll(() => runtime.getState("family").isStreaming).toBe(false);
	expect(approvals).toEqual([join(cwd, "answer.txt")]);
	expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("generated");
	await phone.disconnect();
	const second = await connect();
	await second.request("session.open");
	expect(readTranscriptEntries(await second.request("session.history"))).toMatchObject([
		{ kind: "user", text: "mobile create" },
		{ kind: "assistant", toolCalls: [{ isError: false }] },
		{ kind: "assistant", text: "result-2" },
	]);
	expect(await second.request("session.prompt", { text: "mobile follow-up" })).toEqual({ accepted: true });
	await expect.poll(() => runtime.getMessages("family").length, { timeout: 10000 }).toBe(6);
	expect(calls[2]).toContain("result-2");
	lease.abort();
	await expect(second.request("session.prompt", { text: "retired" })).rejects.toThrow();
	expect(calls).toHaveLength(3);
	await second.disconnect();
}, 45000);

it.each(["allow", "deny", "desktop", "disconnect", "revoke"] as const)(
	"手机单轮文件审批 %s 只接受原设备的一次有效决定",
	async (mode) => {
		const identity = generateIdentityKeyPair();
		const authority = new AbortController();
		const {
			workspace: cwd,
			open,
			calls,
		} = await fixture(
			true,
			undefined,
			undefined,
			undefined,
			new Set(["family"]),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				family: "family",
				pairingId: "phone",
				mobileIdentityKey: toBase64Url(identity.publicKey),
				tool: "create_project_file",
				signal: authority.signal,
			},
		);
		const directory = codingAgentSessionShardPath(cwd);
		await mkdir(directory, { recursive: true });
		settings.projects.push({ path: cwd, name: "sample" });
		const runtime = open(cwd, directory);
		await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
		let desktop!: (allow: boolean) => void;
		let retired = false;
		onTestFinished(
			getDesktopSandboxAuthorizationBroker().setInteractiveHandler(
				async (_, signal) =>
					new Promise((resolve) => {
						desktop = (allow) => resolve(allow ? "allow_once" : "deny");
						signal?.addEventListener(
							"abort",
							() => {
								retired = true;
								resolve("deny");
							},
							{ once: true },
						);
					}),
			),
		);
		const connect = mobileLink(runtime, cwd, identity);
		const phone = await connect();
		await phone.request("session.open");
		await phone.request("session.prompt", {
			text: "mobile create",
			submissionId: "14c3c0b1-b10c-4963-b883-d2756478197a",
		});
		const find = () => phone.events.find((e) => e.name === "session.input" && e.sessionId === phone.key)?.payload;
		try {
			await expect.poll(find).toMatchObject({ kind: "question" });
			const q = readQuestionRequest((find() as { request: unknown }).request)!;
			expect(q.questions).toHaveLength(2);
			expect(JSON.stringify(q)).toContain("answer.txt");
			expect(JSON.stringify(q)).not.toContain("generated");
			if (mode === "allow")
				expect(await phone.request("session.history")).toMatchObject({
					state: { status: "waiting_input", pendingQuestion: { requestId: q.requestId } },
				});
			const answers = q.questions.map((item) => ({ question: item.question, answers: [item.options[0].label] }));
			const decision = { requestId: q.requestId, cancelled: false, answers };
			await expect(phone.request("session.respond", { ...decision, answers: answers.slice(1) })).rejects.toThrow();
			const target = join(cwd, "answer.txt");
			expect(existsSync(target)).toBe(false);
			if (mode === "disconnect") {
				await phone.disconnect();
				const second = await connect();
				await second.request("session.open");
				await expect(second.request("session.respond", decision)).rejects.toThrow();
				desktop(false);
			} else if (mode === "desktop" || mode === "revoke") {
				if (mode === "revoke") {
					authority.abort();
					await expect(phone.request("session.respond", decision)).rejects.toThrow();
					expect(retired).toBe(false);
				}
				desktop(false);
				await expect
					.poll(() =>
						phone.events.some(
							(e) => e.name === "session.input" && (e.payload as { kind: string }).kind === "resolved",
						),
					)
					.toBe(true);
				await expect(phone.request("session.respond", decision)).rejects.toThrow();
			} else {
				if (mode === "deny") answers[1].answers = [q.questions[1].options[1].label];
				expect(await phone.request("session.respond", decision)).toEqual({ responded: true });
				expect(retired).toBe(true);
				desktop(mode === "deny");
				await expect(phone.request("session.respond", decision)).rejects.toThrow();
			}
			await expect.poll(() => runtime.getMessages("family").length).toBe(4);
			expect(calls).toHaveLength(2);
			expect(existsSync(target)).toBe(mode === "allow");
			if (mode === "allow") expect(await readFile(target, "utf8")).toBe("generated");
		} finally {
			desktop?.(false);
			await expect.poll(() => runtime.getState("family").isStreaming).toBe(false);
		}
	},
	30000,
);

it("普通配对手机没有受托设备身份时不能审批，仍由桌面完成原操作", async () => {
	const { workspace: cwd, open } = await fixture(
		true,
		undefined,
		undefined,
		undefined,
		new Set(["family"]),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			family: "family",
			pairingId: "phone",
			mobileIdentityKey: toBase64Url(generateIdentityKeyPair().publicKey),
			tool: "create_project_file",
			signal: new AbortController().signal,
		},
	);
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	let allow!: () => void;
	const gate = new Promise<void>((resolve) => {
		allow = resolve;
	});
	let asked = false;
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			asked = true;
			await gate;
			return "allow_once";
		}),
	);
	const phone = await mobileLink(runtime, cwd)();
	try {
		await phone.request("session.prompt", { text: "create", submissionId: "4bfdf670-a465-4e89-9099-7088a5466097" });
		await expect.poll(() => asked).toBe(true);
		expect(await phone.request("session.history")).not.toHaveProperty("state.pendingQuestion");
		expect(phone.events.some((e) => e.name === "session.input")).toBe(false);
	} finally {
		allow();
	}
	await expect.poll(() => runtime.getMessages("family").length).toBe(4);
	expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("generated");
}, 20000);

it("手机重连和冷重开按原草稿取回提交，不重复广播、推理、审批或写入", async () => {
	const {
		workspace: cwd,
		open,
		calls,
		lease,
	} = await fixture(true, undefined, undefined, undefined, new Set(["family"]));
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const original = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = original.sessionPath!;
	const approvals: string[] = [];
	let allow!: () => void;
	const gate = new Promise<void>((resolve) => {
		allow = resolve;
	});
	onTestFinished(allow);
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (item) => {
			approvals.push(item.resolvedTarget!);
			await gate;
			return "allow_once";
		}),
	);
	const identity = generateIdentityKeyPair();
	const connect = mobileLink(runtime, cwd, identity);
	const phone = await connect();
	const draft = { submissionId: "172c049f-5293-432f-83b5-99a308b94e47", text: "mobile create" };
	await phone.request("session.open");
	try {
		expect(await phone.request("session.prompt", draft)).toEqual({ accepted: true });
		await expect.poll(() => approvals.length).toBe(1);
		await expect(phone.request("session.prompt", draft)).rejects.toThrow();
		expect(calls).toHaveLength(1);
	} finally {
		allow();
	}
	const users = () =>
		phone.events.filter((e) => e.name === "session.message" && readMessageEvent(e.payload)?.kind === "user");
	await expect
		.poll(() =>
			phone.events.some((e) => e.name === "session.message" && readMessageEvent(e.payload)?.kind === "turn_end"),
		)
		.toBe(true);
	expect(users()).toHaveLength(1);
	await phone.disconnect();
	const next = await connect();
	await next.request("session.open");
	const replay = { accepted: true, replayed: true };
	expect(await next.request("session.prompt", draft)).toEqual(replay);
	expect(users()).toHaveLength(1);
	await next.disconnect();
	await runtime.close();
	const output = join(cwd, "answer.txt");
	await rename(output, join(cwd, "saved.txt"));
	const cold = open(cwd, directory);
	const third = await mobileLink(cold, cwd, identity)();
	await third.request("session.open");
	expect(await third.request("session.prompt", draft)).toEqual(replay);
	expect(cold.getSessionPath("family")).toBe(path);
	await expect(third.request("session.prompt", { ...draft, text: "changed" })).rejects.toThrow();
	expect(third.events.filter((e) => e.name === "session.message")).toHaveLength(0);
	expect(calls).toHaveLength(2);
	expect(approvals).toEqual([output]);
	expect(existsSync(output)).toBe(false);
	expect(
		await third.request("session.prompt", { ...draft, submissionId: "d3369c0f-255b-473a-b476-432e53f39f29" }),
	).toEqual({ accepted: true });
	await expect.poll(() => cold.getMessages("family").length).toBe(6);
	expect(calls).toHaveLength(3);
	lease.abort();
	await expect(third.request("session.prompt", draft)).rejects.toThrow();
	await third.disconnect();
}, 30000);

it("手机断开期间桌面批准一次，重连取回工具结果，冷重提不补写", async () => {
	const { workspace: cwd, open, calls } = await fixture(true);
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const path = session.sessionPath!;
	const gate = new EventEmitter();
	const approval = once(gate, "approval");
	const targets: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			targets.push(request.resolvedTarget!);
			gate.emit("approval");
			await once(gate, "allow");
			return "allow_once";
		}),
	);
	const connect = mobileLink(runtime, cwd);
	const first = await connect();
	await first.request("session.open");
	const input = { messageId: "approved-on-desktop", text: "create" };
	const pending = session.prompt(input);
	try {
		await approval;
		await first.disconnect();
	} finally {
		gate.emit("allow");
	}
	const original = await pending;
	expect(original.status).toBe("completed");
	const output = join(cwd, "answer.txt");
	expect(await readFile(output, "utf8")).toBe("generated");
	const second = await connect();
	expect(second.key).toBe(first.key);
	expect(await second.request("session.open")).toMatchObject({ state: { status: "idle" } });
	const history = readTranscriptEntries(await second.request("session.history"));
	expect(history).toMatchObject([
		{ kind: "user", text: "create" },
		{ kind: "assistant", toolCalls: [{ toolName: "create_project_file", isError: false }] },
		{ kind: "assistant", text: "result-2" },
	]);
	const tool = history[1];
	if (tool.kind !== "assistant") throw new Error("Missing mobile tool result");
	expect(await second.request("tool.result", { toolCallId: tool.toolCalls[0].toolCallId })).toMatchObject({
		toolName: "create_project_file",
		isError: false,
	});
	await second.disconnect();
	await runtime.close();
	await rename(output, join(cwd, "saved.txt"));
	const next = open(cwd, directory);
	const restored = await next.createConversation({ cwd, sessionPath: path, executionMode: "sandbox" });
	expect((await restored.prompt(input)).turnId).toBe(original.turnId);
	expect(existsSync(output)).toBe(false);
	expect(calls).toHaveLength(2);
	expect(targets).toEqual([output]);
}, 30000);

it("手机重连后中止桌面审批等待，迟到的允许不执行写入", async () => {
	const { workspace: cwd, open, calls } = await fixture(true);
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const gate = new EventEmitter();
	const reached = once(gate, "approval");
	const targets: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			targets.push(request.resolvedTarget!);
			gate.emit("approval");
			await once(gate, "release");
			return "allow_once";
		}),
	);
	const connect = mobileLink(runtime, cwd);
	const first = await connect();
	await first.request("session.open");
	const pending = session.prompt("request-write");
	await reached;
	try {
		await expect
			.poll(() =>
				first.events.some((e) => e.name === "session.state" && readSessionState(e.payload).status === "running"),
			)
			.toBe(true);
		await first.disconnect();
		const second = await connect();
		expect(second.key).toBe(first.key);
		expect(await second.request("session.open")).toMatchObject({ state: { status: "running" } });
		const page = await second.request("session.history", { limit: 40 });
		expect(readTranscriptEntries(page)[0]).toMatchObject({ kind: "user", text: "request-write" });
		expect(page).toMatchObject({ state: { status: "running" } });
		await expect(second.request("session.abort")).resolves.toEqual({ aborted: true });
		await expect(pending).resolves.toMatchObject({ status: "cancelled" });
		const { events, key } = second;
		await expect
			.poll(() =>
				events.filter(
					(e) =>
						e.sessionId === key && e.name === "session.state" && readSessionState(e.payload).status === "aborted",
				),
			)
			.toHaveLength(1);
		expect(
			events.filter(
				(e) =>
					e.sessionId === key && e.name === "session.message" && readMessageEvent(e.payload)?.kind === "turn_end",
			),
		).toHaveLength(1);
		expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
		expect(events.some((e) => e.name === "session.input")).toBe(false);
		await second.disconnect();
	} finally {
		try {
			if (runtime.getRunningSessionPaths().length) await runtime.abort("family");
		} finally {
			gate.emit("release");
			await pending;
		}
	}
	await runtime.close();
	expect(calls).toHaveLength(1);
	expect(targets).toEqual([join(cwd, "answer.txt")]);
	expect(existsSync(targets[0])).toBe(false);
}, 20000);

it("手机先连接再旁观桌面任务，不得复用旁观订阅打开交互会话", async () => {
	const { workspace: cwd, open, calls, pauseStream } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const { mirror, request } = mirrorFor(runtime, cwd);
	await mirror.start();
	const { sessions } = (await request("session.list")) as { sessions: { id: string }[] };
	pauseStream(true);
	const pending = session.prompt("desktop-in-flight");
	try {
		await expect.poll(() => mirror.diagnostics().liveSessionCount, { timeout: 8000 }).toBe(1);
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		const key = sessions[0].id;
		expect(await request("session.open", key)).toMatchObject({
			session: { id: key, live: true },
			state: { status: "running" },
		});
		expect(await request("session.history", key)).toMatchObject({ state: { status: "running" } });
		await expect(request("session.configure", key, { thinkingLevel: "off" })).rejects.toThrow(
			"Unsupported Desktop session binding",
		);
		await expect(request("session.prompt", key, { text: "blocked" })).rejects.toThrow(
			"Unsupported Desktop session binding",
		);
	} finally {
		await runtime.abort("family");
		await pending;
	}
	expect(calls).toHaveLength(1);
}, 20000);

it("手机在桌面推理中途接入和重连，旁观不授予交互权，中止只作用于在途轮次", async () => {
	const { workspace: cwd, open, calls, pauseStream } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const runtime = open(cwd, directory);
	const session = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	pauseStream(true);
	const pending = session.prompt("desktop-in-flight");
	try {
		await expect.poll(() => calls.length, { timeout: 8000 }).toBe(1);
		const first = mirrorFor(runtime, cwd);
		await first.mirror.start();
		expect(first.mirror.diagnostics().liveSessionCount).toBe(1);
		const { sessions } = (await first.request("session.list")) as { sessions: { id: string }[] };
		const key = sessions[0].id;
		first.mirror.stop();
		expect(first.mirror.diagnostics().liveSessionCount).toBe(0);
		const second = mirrorFor(runtime, cwd);
		await second.mirror.start();
		expect(second.mirror.diagnostics().liveSessionCount).toBe(1);
		expect(await second.request("session.list")).toMatchObject({ sessions: [{ id: key, status: "running" }] });
		expect(await second.request("session.open", key)).toMatchObject({
			session: { id: key, live: true },
			state: { status: "running" },
		});
		expect(await second.request("session.history", key, { limit: 40 })).toMatchObject({
			entries: [{ text: "desktop-in-flight" }],
			state: { status: "running" },
		});
		await expect(second.request("session.prompt", key, { text: "should-not-send" })).rejects.toThrow(
			"Unsupported Desktop session binding",
		);
		expect(await second.request("session.abort", key)).toEqual({ aborted: true });
		await expect(pending).resolves.toMatchObject({ status: "cancelled" });
		expect(second.terminal).toEqual([
			{ key, result: "turn_end" },
			{ key, result: "aborted" },
		]);
		expect(first.terminal).toEqual([]);
		await expect(second.request("session.abort", key)).rejects.toMatchObject({ code: "not_found" });
		expect(second.mirror.diagnostics().liveSessionCount).toBe(0);
		expect(calls).toHaveLength(1);
	} finally {
		if (runtime.getRunningSessionPaths().length) await runtime.abort("family");
		await pending;
	}
}, 30000);

it("手机从活动会话和离线目录回看超过 128 行，四页均不全读且保留相同游标", async () => {
	const { workspace: cwd, open, calls } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const owner = open(cwd, directory);
	const session = await owner.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	const expected: string[] = [];
	for (let n = 1; n <= 70; n++) {
		expect((await session.prompt(`question-${n}`)).status).toBe("completed");
		expected.push(`question-${n}`, `result-${n}`);
	}
	const path = session.sessionPath!;
	const originalIds = session.readHistory().map((row) => row.type === "message" && row.entryId);
	async function readPages(runtime: ReturnType<typeof open>) {
		const { mirror, request } = mirrorFor(runtime, cwd);
		await mirror.start();
		const { sessions } = (await request("session.list")) as { sessions: { id: string }[] };
		const key = sessions[0].id;
		await request("session.open", key);
		const blocked = vi.spyOn(runtime, "readDesktopHistory").mockRejectedValue(new Error("Unexpected full history"));
		const viewer = new DesktopSessionViewer(
			runtime,
			new conversationServices.DesktopConversationService(runtime),
			(error) => {
				throw error;
			},
		);
		const tail = await viewer.open(path);
		expect(tail.history).toHaveLength(128);
		if (!("before" in tail) || !tail.before) throw new Error("Missing viewer cursor");
		const head = await viewer.open(path, undefined, tail.before);
		expect(head).not.toHaveProperty("before");
		expect([...head.history, ...tail.history].map((row) => row.type === "message" && row.entryId)).toEqual(
			originalIds,
		);
		viewer.reset();
		let before: string | undefined;
		const ids: string[] = [];
		try {
			for (const end of [140, 100, 60, 20]) {
				const page = (await request("session.history", key, { limit: 40, before })) as {
					entries: { id: string; text: string }[];
					hasMore: boolean;
				};
				expect(page.entries.map((e) => e.text)).toEqual(expected.slice(Math.max(end - 40, 0), end));
				expect(page.hasMore).toBe(end !== 20);
				ids.unshift(...page.entries.map((e) => e.id));
				before = page.entries[0].id;
			}
			return ids;
		} finally {
			blocked.mockRestore();
			mirror.stop();
		}
	}
	const active = await readPages(owner);
	expect(new Set(active).size).toBe(140);
	await owner.close();
	const offline = open(cwd, directory);
	expect(await readPages(offline)).toEqual(active);
	expect(offline.getSessionPath("family")).toBeUndefined();
	expect(calls).toHaveLength(70);
}, 30000);

it("手机离线首屏只取授权尾页，原游标可回看，撤权不降级到全量读取", async () => {
	const { workspace: cwd, open, lease } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "sample" });
	const first = open(cwd, directory);
	const session = await first.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	for (const text of ["earlier", "latest"]) expect((await session.prompt(text)).status).toBe("completed");
	await first.close();
	const runtime = open(cwd, directory);
	const { mirror, request } = mirrorFor(runtime, cwd);
	await mirror.start();
	const { sessions } = (await request("session.list")) as { sessions: { id: string }[] };
	const key = sessions[0].id;
	expect(await request("session.open", key)).toMatchObject({
		session: { id: key, live: false },
		state: { status: "idle" },
	});
	expect(runtime.getSessionPath("family")).toBeUndefined();
	expect(mirror.diagnostics().liveSessionCount).toBe(0);
	const blockFull = () =>
		vi.spyOn(runtime, "readDesktopHistory").mockRejectedValue(new Error("Unexpected full history"));
	const blocked = blockFull();
	const page = (await request("session.history", key, { limit: 2 })) as { entries: { id: string }[] };
	expect(page).toMatchObject({ entries: [{ text: "latest" }, { text: "result-2" }], hasMore: true });
	blocked.mockRestore();
	expect(await request("session.history", key, { limit: 2, before: page.entries[0].id })).toMatchObject({
		entries: [{ text: "earlier" }, { text: "result-1" }],
		hasMore: false,
	});
	const denied = blockFull();
	lease.abort();
	await expect(request("session.open", key)).rejects.toThrow();
	await expect(request("session.history", key, { limit: 2 })).rejects.toThrow(/unverified|unavailable/i);
	denied.mockRestore();
}, 30000);

async function automationFixture(createFile = false, authorizeCreate = createFile) {
	const permission = new AbortController();
	const authorized = new Set<string>();
	const f = await fixture(createFile, undefined, undefined, ({ task }) =>
		authorized.has(task.id)
			? {
					family: "family",
					executionMode: "full-access",
					signal: permission.signal,
					createFile: authorizeCreate ? "answer.txt" : undefined,
				}
			: undefined,
	);
	const cwd = f.workspace;
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	settings.projects.push({ path: cwd, name: "automation" });
	const runtime = f.open(cwd, directory);
	const conversations = new conversationServices.DesktopConversationService(runtime);
	const getter = vi.spyOn(conversationServices, "getDesktopConversationService").mockReturnValue(conversations);
	onTestFinished(() => getter.mockRestore());
	const scheduler = new SchedulerService({
		getRuntime: () => runtime,
		syncTask() {},
		unscheduleTask() {},
		isKnownProject: async (project) => settings.projects.some((item) => item.path === project),
		sameProjectPath: (a, b) => a === b,
		conversationCwd: cwd,
	});
	async function create(path?: string | null) {
		const task = await scheduler.createTask({
			name: "automation",
			prompt: "authorized report",
			model: { key: "local/offline" },
			enabled: true,
			schedule: { kind: "daily", hour: 9, minute: 0 },
			runTarget:
				path === undefined
					? { mode: "new-session", projectCwd: cwd }
					: { mode: "same-session", projectCwd: cwd, sessionPath: path },
		});
		authorized.add(task.id);
		return task.id;
	}
	return { ...f, cwd, directory, runtime, scheduler, create, permission, authorized };
}

it("受管自动化公开运行记录不能让同内容的普通提交抢先领取执行权", async () => {
	const { scheduler, create, runtime, preparePrompt, calls } = await automationFixture();
	const id = await create();
	let submitted: PromiseSettledResult<unknown>[] | undefined;
	let finished = false;
	preparePrompt(async () => {
		if (finished) return;
		finished = true;
		const [record] = await scheduler.getHistory(id);
		const duplicate = {
			text: record.prompt,
			modelKey: "local/offline",
			messageId: record.id,
			metadata: { unattended: true, automationTaskId: id },
		};
		submitted = await Promise.allSettled([
			runtime.prompt("family", duplicate),
			runtime.promptWhenAvailable("family", duplicate, new AbortController().signal),
		]);
	});
	await scheduler.runNow(id);
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.completedAt, { timeout: 10000 }).toBeTruthy();
	expect(submitted).toMatchObject([
		{ status: "rejected", reason: { message: "Untrusted automation submission" } },
		{ status: "rejected", reason: { message: "Untrusted automation submission" } },
	]);
	expect((await scheduler.getHistory(id))[0]?.status).toBe("success");
	expect(calls).toHaveLength(1);
}, 20000);

it("受管自动化首次运行中止后重用已落盘的原会话，不新建第二个写者", async () => {
	const { scheduler, create, runtime, calls, pauseStream } = await automationFixture();
	const id = await create(null);
	pauseStream(true);
	await scheduler.runNow(id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	await scheduler.abort(id);
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.status, { timeout: 8000 }).toBe("aborted");
	const path = runtime.getSessionPath("family");
	expect(path).toBeTruthy();
	expect((await scheduler.getTask(id)).runTarget).toMatchObject({ sessionPath: path });
	pauseStream(false);
	await scheduler.runNow(id);
	await expect
		.poll(() => scheduler.getHistory(id), { timeout: 10000 })
		.toMatchObject([
			{ status: "success", responsePreview: "result-2", sessionPath: path },
			{ status: "aborted", sessionPath: path },
		]);
	expect(calls).toHaveLength(2);
}, 30000);

it("受管自动化等待提交期间改绑任务不签发旧请求，也不回写旧路径", async () => {
	const { scheduler, create, calls, preparePrompt, cwd } = await automationFixture();
	const id = await create(null);
	const next = join(cwd, "other");
	await mkdir(next);
	settings.projects.push({ path: next, name: "another" });
	const target = { mode: "same-session" as const, projectCwd: next, sessionPath: null };
	preparePrompt(async () => {
		await scheduler.updateTask(id, { runTarget: target });
	});
	await scheduler.runNow(id);
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.status, { timeout: 10000 }).toBe("failed");
	expect((await scheduler.getTask(id)).runTarget).toEqual(target);
	expect(calls).toHaveLength(0);
}, 20000);

it("受管自动化准备期间释放旧会话并重开同路径，新进程槽不继承授权", async () => {
	const { scheduler, create, calls, preparePrompt, runtime, cwd } = await automationFixture();
	const id = await create(null);
	let replaced = false;
	preparePrompt(async () => {
		const sessionPath = runtime.getSessionPath("family")!;
		await runtime.disposeSession("family");
		await runtime.createConversation({ cwd, sessionPath, executionMode: "sandbox" });
		replaced = true;
	});
	await scheduler.runNow(id);
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.completedAt, { timeout: 10000 }).toBeTruthy();
	expect(replaced).toBe(true);
	expect((await scheduler.getHistory(id))[0].status).toBe("failed");
	expect(calls).toHaveLength(0);
}, 20000);

it("受管自动化未获文件预授权不得落盘或请求页面代批", async () => {
	const { scheduler, create, cwd, calls } = await automationFixture(true, false);
	const id = await create();
	await scheduler.runNow(id);
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.completedAt, { timeout: 10000 }).toBeTruthy();
	expect(existsSync(join(cwd, "answer.txt"))).toBe(false);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("failed");
	expect((await scheduler.getHistory(id))[0]).toMatchObject({ status: "failed", responsePreview: "" });
}, 20000);

it("受管自动化在独立会话静默推理时硬撤权，中止原请求并保持沙盒", async () => {
	const { scheduler, create, runtime, permission, calls, pauseStream } = await automationFixture();
	const id = await create();
	pauseStream(true);
	await scheduler.runNow(id);
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	expect(runtime.getState("family").executionMode).toBe("sandbox");
	permission.abort();
	await expect.poll(async () => (await scheduler.getHistory(id))[0]?.status, { timeout: 8000 }).toBe("failed");
	await expect.poll(() => runtime.getState("family").isStreaming).toBe(false);
	pauseStream(false);
	expect((await runtime.prompt("family", { text: "interactive" })).status).toBe("completed");
	expect(calls).toHaveLength(2);
}, 25000);

it("取消等待用户对话的受管自动化，不取消用户轮次也不补发", async () => {
	const { scheduler, create, runtime, cwd, calls, pauseStream } = await automationFixture();
	const conversation = await runtime.createConversation({ cwd, sessionId: "family", executionMode: "sandbox" });
	await conversation.prompt("seed");
	const id = await create(conversation.sessionPath);
	pauseStream(true);
	const active = conversation.prompt("still mine");
	try {
		await expect.poll(() => calls.length).toBe(2);
		await scheduler.runNow(id);
		await expect.poll(async () => (await scheduler.getHistory(id))[0]?.status, { timeout: 10000 }).toBe("running");
		await scheduler.abort(id);
		await expect.poll(async () => (await scheduler.getHistory(id))[0]?.status, { timeout: 8000 }).toBe("aborted");
		expect(runtime.getState("family").isStreaming).toBe(true);
	} finally {
		await runtime.abort("family");
	}
	expect((await active).status).toBe("cancelled");
	expect(calls).toHaveLength(2);
}, 25000);

it("受管自动化首次绑定、新建产物与原会话续跑只授予单轮，手动输入不能复用授权", async () => {
	const { runtime, scheduler, create, cwd, calls, authorized, open, directory } = await automationFixture(true);
	const id = await create(null);
	await scheduler.runNow(id);
	const history = () => scheduler.getHistory(id);
	await expect.poll(async () => (await history())[0]?.completedAt, { timeout: 10000 }).toBeTruthy();
	const [first] = await history();
	expect(first, first.error).toMatchObject({ status: "success", responsePreview: "result-2" });
	expect((await scheduler.getTask(id)).runTarget).toMatchObject({ sessionPath: first.sessionPath });
	expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("generated");
	expect(runtime.getState("family").executionMode).toBe("sandbox");
	await expect(
		runtime.prompt("family", {
			text: "fake",
			modelKey: "local/offline",
			messageId: "forged",
			metadata: { unattended: true, automationTaskId: id },
		}),
	).rejects.toThrow();
	expect(calls).toHaveLength(2);
	await scheduler.runNow(id);
	await expect
		.poll(history, { timeout: 10000 })
		.toMatchObject([{ status: "success", responsePreview: "result-3" }, { id: first.id }]);
	authorized.delete(id);
	await scheduler.runNow(id);
	await expect.poll(async () => (await history())[0]?.status).toBe("failed");
	expect(calls).toHaveLength(3);
	expect((await runtime.prompt("family", { text: "ordinary" })).status).toBe("completed");
	expect(calls).toHaveLength(4);
	const ids = runtime
		.getSessionView("family")
		.readDocument()
		.entries.map((entry) => entry.id);
	expect(ids.length).toBeGreaterThanOrEqual(8);
	expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
	await runtime.close();
	const output = join(cwd, "answer.txt");
	await rename(output, join(cwd, "saved.txt"));
	const next = open(cwd, directory);
	const cold = await next.createConversation({ cwd, executionMode: "sandbox", sessionPath: first.sessionPath });
	expect(cold.readDocument().entries.map((entry) => entry.id)).toEqual(ids);
	await expect(
		next.promptWhenAvailable("family", {
			text: first.prompt,
			modelKey: "local/offline",
			messageId: first.id,
			metadata: { unattended: true, automationTaskId: id },
		}),
	).rejects.toThrow("Untrusted automation submission");
	expect(existsSync(output)).toBe(false);
	expect(calls).toHaveLength(4);
}, 30000);

it("镜像读取隔离历史、跟踪桌面新轮次并中止，重开和 Scheduler 拒绝均不重复派发", async () => {
	const { workspace: cwd, calls, open, pauseStream, lease } = await fixture();
	const directory = codingAgentSessionShardPath(cwd);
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
	expect(await request("session.open", key)).toMatchObject({
		session: { id: key, live: false },
		state: { status: "idle" },
	});
	expect(JSON.stringify(await request("session.history", key))).toContain("result-1");
	// 查看不等于交互准入，不能为手机发送删除技能和后台任务策略。
	await expect(request("session.prompt", key, { text: "blocked" })).rejects.toThrow(
		"Unsupported Desktop session binding",
	);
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
				error: "runtime.automationUnsupported",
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
