import { execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runPrintMode } from "@tengen/coding-agent/bootstrap";
import { type RpcSessionInitialization, runRpcModeWithCapabilities } from "@tengen/coding-agent/rpc";
import type { SessionInputQueueSnapshot } from "@tengen/runtime-core/kernel";
import { FileConversationRepository, resolveConversationFilePath } from "@tengen/runtime-node/conversation";
import { createOperationHost, type DurableApproval, operationDigest } from "@tengen/runtime-node/durable";
import { createNodeLegacySessionHost, nodeRuntimeQueueSidecarStore } from "@tengen/runtime-node/host";
import { listDurableSessions } from "@tengen/runtime-pi-durable";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { type CliDurableOptions, startCliDurableRuntime, startCliTextRuntime } from "../src/durable/cli-runtime.js";
import { issueProjectBranch } from "../src/durable/project-family.js";
import { textBinding } from "../src/durable/text-binding.js";
import { runCli } from "../src/index.js";
import { createCliRuntimeSessionCatalog } from "../src/rpc/cli-session-format-compatibility.js";
import { NodeRpcJsonlTransport } from "../src/rpc/node-rpc-jsonl-transport.js";
import {
	prepareImRuntimeHost,
	preparePrintRuntimeHost,
	prepareRpcRuntimeHost,
	type RpcRuntimeHostReady,
} from "../src/rpc/runtime-host/runtime-host.js";
import { legacyRuntimeContract } from "./support/legacy-runtime-contract.js";
import {
	LEGACY_EXECUTION_MARKERS,
	writeLegacyExecutionSessionFixture,
} from "./support/legacy-session-execution-fixture.js";

const entry = resolve(import.meta.dirname, "../../../packages/coding-agent/test/durable-backend/process-entry.ts");
const hosts = new Set<RpcRuntimeHostReady>();
let runtime: Awaited<ReturnType<typeof startCliDurableRuntime>> | undefined;
let cwd: string;

afterEach(async () => {
	try {
		for (const host of hosts) await host.capabilities.dispose();
	} finally {
		hosts.clear();
		try {
			await runtime?.close();
		} finally {
			runtime = undefined;
			vi.unstubAllEnvs();
			if (cwd) await rm(cwd, { recursive: true, force: true });
		}
	}
});

async function fixture(approve?: CliDurableOptions["approve"], baseUrl = "https://example.invalid") {
	cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	for (const key of ["HOME", "USERPROFILE", "TENGEN_HOME"]) vi.stubEnv(key, cwd);
	vi.stubEnv("TENGEN_KNOWLEDGE_DISABLED", "1");
	const agentDir = join(cwd, "agent");
	const conversationDir = join(cwd, "sessions");
	await mkdir(agentDir);
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				offline: {
					baseUrl,
					api: "openai-responses",
					models: [
						{
							id: "fixed",
							name: "Offline",
							reasoning: false,
							input: ["text"],
							cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 32000,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	const sessionCatalog = createCliRuntimeSessionCatalog({ cwd, agentDir, sessionDir: conversationDir });
	const scope = { family: "family", subject: "sandbox", revision: "v1", agentId: "agent", cwd };
	const binding: CliDurableOptions = {
		executionMode: "sandbox",
		directory: conversationDir,
		scope,
		resolveScope: (family) => (["family", "shared-1"].includes(family) ? { ...scope, family } : undefined),
		host: entry,
		worker: entry,
		approve,
	};
	async function options(args: string[] = [], id = scope.family) {
		const bootstrap = await createCliCodingAgentBootstrap({ args: ["--mode", "rpc", ...args], cwd, agentDir });
		const model = bootstrap.modelRegistry.getAll().find((item) => item.provider === "offline" && item.id === "fixed");
		if (!model) throw new Error("Missing offline RPC model");
		if (baseUrl === "https://example.invalid")
			bootstrap.authStorage.setRuntimeApiKey(model.provider, "control-only-placeholder");
		bootstrap.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		return { bootstrap, conversationDir, sessionCatalog, createSessionId: () => id };
	}
	async function open(
		args: string[],
		id: string,
		newSessions: "kernel" | "durable" = "durable",
		setup = options(args, id),
	) {
		const result = await prepareRpcRuntimeHost({
			...(await setup),
			durable: runtime && { runtime, newSessions },
		});
		if (result.kind !== "rpc") throw new Error("Expected RPC session");
		hosts.add(result);
		await result.capabilities.initialize({
			uiContext: {} as RpcSessionInitialization["uiContext"],
			onShutdownRequested: vi.fn(),
			onExtensionError: vi.fn(),
		});
		return result;
	}
	return { binding, open, options, conversationDir };
}

it("本机 Completions 目录只接纳同服务同协议模型，推理策略和兼容选项随修订锁定", async () => {
	const { binding, options } = await fixture();
	const original = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const model = { ...original, api: "openai-completions" as const, compat: { supportsStrictMode: false } };
	const signal = new AbortController().signal;
	const settings = {
		executionMode: "sandbox" as const,
		entries: cwd,
		directory: binding.directory,
		scope: binding.scope,
		leases: new Map([[binding.scope.family, signal]]),
		resolveCredential: async () => "isolated",
		desktopInstructions: "work",
		codingInstructions: "coding",
		projectFamilies: true as const,
		model,
	};
	const actual = textBinding(settings);
	const root = actual.issueFamily!("coding");
	expect(actual.canFork(root)).toBe(true);
	expect(actual.canFork(issueProjectBranch(root))).toBe(false);
	expect(actual.canFork(binding.scope.family)).toBe(false);
	expect(actual.matches(model)).toBe(true);
	expect(actual.matches(original)).toBe(false);
	expect(actual.args().join("")).not.toContain(model.baseUrl);
	const changed = { ...model, compat: { supportsStrictMode: true } };
	expect(actual.matches(changed)).toBe(false);
	expect(textBinding({ ...settings, model: changed }).scope.revision).not.toBe(actual.scope.revision);
	const second = { ...model, provider: "separate", baseUrl: "https://second.invalid" };
	const additionalService = { model: second, resolveCredential: async () => "synthetic-second" };
	const multi = textBinding({ ...settings, additionalService });
	expect(multi.modelKeys).toEqual(["offline/fixed", "separate/fixed"]);
	expect(multi.scope.revision).not.toBe(actual.scope.revision);
	expect(multi.args().join("")).not.toMatch(/second.invalid|synthetic-second/);
	expect((await multi.workerInput!(1, signal)).toString()).not.toMatch(/second.invalid|synthetic-second/);
	expect(JSON.parse((await multi.hostInput(1, signal)).toString()).service).toEqual({
		baseUrl: second.baseUrl,
		apiKey: "synthetic-second",
	});
	const other = { ...additionalService, model: { ...second, baseUrl: "https://changed.invalid" } };
	expect(textBinding({ ...settings, additionalService: other }).scope.revision).not.toBe(multi.scope.revision);
	for (const invalid of [
		{ provider: model.provider },
		{ reasoning: true },
		{ api: "openai-responses" },
		{ baseUrl: "http://second.invalid" },
	])
		expect(() =>
			textBinding({ ...settings, additionalService: { ...additionalService, model: { ...second, ...invalid } } }),
		).toThrow();
	const denied = textBinding({
		...settings,
		additionalService: { model: second, resolveCredential: async () => undefined },
	});
	await expect(denied.hostInput(1, signal)).rejects.toThrow(/authorization unavailable/);
	expect(() => textBinding({ ...settings, projectFamilies: undefined, codingInstructions: undefined })).toThrow();
	for (const other of [
		{ api: "openai-responses" },
		{ api: "openai-completions-deepseek" },
		{ baseUrl: "https://other.invalid" },
		{ provider: "other" },
		{ reasoning: true, compat: { requiresThinkingAsText: true } },
		{ reasoning: true, compat: { supportsReasoningEffort: false } },
		{ compat: { openRouterRouting: { only: ["other"] } } },
	]) {
		expect(() => textBinding({ ...settings, additionalModels: [{ ...model, id: "other", ...other }] })).toThrow();
	}
});

it("共存版 MCP 端点仅进 Host，工具修订隔离且换代不重复开通", async () => {
	const { binding, options } = await fixture();
	const signal = new AbortController().signal;
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const desktopMcp = {
		server: "docs",
		url: "http://127.0.0.1:31000/mcp",
		tool: {
			name: "query",
			description: "private-tool-description",
			inputSchema: { type: "object" as const, properties: {} },
		},
		provision: true,
	};
	const settings = {
		executionMode: "sandbox" as const,
		entries: cwd,
		directory: binding.directory,
		scope: binding.scope,
		model,
		leases: new Map([[binding.scope.family, signal]]),
		resolveCredential: async () => "isolated",
		desktopInstructions: "work",
		desktopMcp,
	};
	const selected = textBinding(settings);
	expect(selected.args().join("")).not.toMatch(/127\.0\.0\.1|private-tool-description/);
	const materials = (await selected.workerInput!(1, signal)).toString();
	expect(materials).toContain("private-tool-description");
	expect(materials).not.toContain(desktopMcp.url);
	const first = JSON.parse((await selected.hostInput(1, signal)).toString());
	expect(first.mcp).toMatchObject({ url: desktopMcp.url, provision: true });
	expect(JSON.parse((await selected.hostInput(2, signal)).toString()).mcp.provision).toBe(false);
	expect(textBinding({ ...settings, desktopMcp: { ...desktopMcp, provision: false } }).scope.revision).toBe(
		selected.scope.revision,
	);
	expect(
		textBinding({ ...settings, desktopMcp: { ...desktopMcp, url: "http://127.0.0.1:31001/mcp" } }).scope.revision,
	).not.toBe(selected.scope.revision);
	expect(() => textBinding({ ...settings, desktopInstructions: undefined })).toThrow();
	expect(() => textBinding({ ...settings, projectRead: { file: "file.txt", provision: true } })).toThrow();
	for (const url of ["https://example.invalid/mcp", `${desktopMcp.url}?key=bad`, "http://user@127.0.0.1:31000/mcp"])
		expect(() => textBinding({ ...settings, desktopMcp: { ...desktopMcp, url } })).toThrow();
});

it("知识批次的来源只进 Host 私有通道，禁止换代重签或叠加文件工具", async () => {
	const { options, binding } = await fixture();
	const root = join(cwd, "processing_records");
	await mkdir(root);
	const family = "1fce0928-4f39-4924-8476-28830b169d16";
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const settings = {
		executionMode: "sandbox" as const,
		entries: cwd,
		directory: binding.directory,
		scope: { ...binding.scope, cwd: root, family },
		model,
		leases: new Map([[family, new AbortController().signal]]),
		resolveCredential: async () => "isolated",
	};
	const source = { source: "docs", source_path: "docs/secret.md", source_hash: "a".repeat(64) };
	const batch = { family, promptDigest: operationDigest("first"), sources: [source] };
	const plan = { root: cwd, batches: [batch] };
	const bind = (guide = "text", options = settings) =>
		textBinding(options, undefined, undefined, undefined, undefined, { plan, guide });
	const first = bind();
	expect(first.args().join("")).not.toContain(source.source_path);
	expect(first.workerInput).toBeUndefined();
	expect(bind("second").scope.revision).not.toBe(first.scope.revision);
	source.source_path = "docs/changed.md";
	expect(bind().scope.revision).not.toBe(first.scope.revision);
	const signal = new AbortController().signal;
	expect(JSON.parse((await first.hostInput(1, signal)).toString()).knowledge.batches[0].sources[0].source_path).toBe(
		"docs/secret.md",
	);
	await expect(first.hostInput(2, signal)).rejects.toThrow("reissued");
	const extended = { ...settings, projectRead: { file: "notes.md", provision: true } };
	expect(() => bind("first", extended)).toThrow("knowledge scope");
	source.source_path = "docs/../secret.md";
	expect(() => bind()).toThrow();
});

it("文本运行时拒绝缺失工作区和目录别名，不得先创建路径或请求凭据", async () => {
	const { options, binding } = await fixture();
	const model = (await options()).bootstrap.modelRegistry
		.getAll()
		.find((item) => item.provider === "offline" && item.id === "fixed")!;
	const resolveCredential = async () => {
		await writeFile(join(cwd, "issued"), "synthetic grant", { flag: "wx" });
		return "synthetic-credential";
	};
	const trusted = {
		executionMode: "sandbox" as const,
		entries: cwd,
		scope: binding.scope,
		model,
		leases: new Map([["family", new AbortController().signal]]),
		resolveCredential,
	};
	const missing = join(cwd, "missing");
	const target = join(cwd, "target");
	const alias = join(cwd, "alias");
	await mkdir(target);
	await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
	const before = await readdir(cwd);
	const projectCreate = { file: "report.txt", provision: true };
	const output = { ...trusted, directory: binding.directory, projectCreate };
	const toolHooks = { tool: "create_project_file", PreToolUse: "console.log('private-program')" } as const;
	const hooked = textBinding({ ...output, toolHooks });
	expect(hooked.args().join("")).not.toContain("private-program");
	expect(hooked.scope.revision).not.toBe(textBinding(output).scope.revision);
	expect(hooked.scope.revision).not.toBe(
		textBinding({ ...output, toolHooks: { ...toolHooks, PreToolUse: "process.exit(1)" } }).scope.revision,
	);
	expect(() => textBinding({ ...output, toolHooks: { tool: toolHooks.tool } })).toThrow();
	expect(() => textBinding({ ...output, toolHooks: { ...toolHooks, tool: "read_project_file" } })).toThrow(
		"Invalid file Hook scope",
	);
	expect(() => textBinding({ ...output, toolHooks }, "batch")).toThrow("Invalid file Hook scope");
	const progressive = textBinding({ ...output, progressiveTools: true });
	expect(progressive.scope.revision).not.toBe(textBinding(output).scope.revision);
	expect(progressive.args().join("")).not.toContain(projectCreate.file);
	expect(() => textBinding({ ...output, progressiveTools: true }, "batch")).toThrow(
		"interactive project tool catalog",
	);
	expect(() => textBinding({ ...output, progressiveTools: true, singleDispatch: true })).toThrow(
		"interactive project tool catalog",
	);
	expect(() => textBinding({ ...trusted, directory: binding.directory, progressiveTools: true })).toThrow(
		"interactive project tool catalog",
	);
	const ambiguous = { file: "one.txt", files: ["two.txt"], provision: true };
	expect(() => textBinding({ ...output, projectRead: ambiguous })).toThrow();
	const batch = { ...output, scope: { ...output.scope, cwd: join(cwd, "agent") } };
	const source = { root: target, file: "one.txt", provision: true };
	const legacy = textBinding(batch, "batch", undefined, source);
	const single = textBinding(batch, "batch", undefined, { root: target, files: [source.file], provision: true });
	expect(single.readTarget).toBe(legacy.readTarget);
	expect(single.readFile).toBe(source.file);
	expect(single.args().join("")).not.toContain(source.file);
	expect(() =>
		textBinding(batch, "batch", undefined, { root: target, files: [source.file], provision: false }),
	).toThrow("Invalid project output binding");
	expect(() => textBinding(batch, undefined, undefined, source)).toThrow("Invalid batch source binding");
	expect(() =>
		Reflect.apply(textBinding, undefined, [{ ...output, projectRead: { files: [source.file], provision: true } }]),
	).toThrow();
	expect(single.scope.revision).toBe(legacy.scope.revision);
	expect(() => textBinding(batch, "batch", undefined, { ...ambiguous, root: target })).toThrow();
	await expect(startCliTextRuntime({ ...output, imText: true })).rejects.toThrow("Unsupported IM file capabilities");
	for (const file of ["../report.txt", "CON.txt", "result.exe", "answer.txt:stream", ".gitignore"]) {
		await expect(startCliTextRuntime({ ...output, projectCreate: { ...projectCreate, file } })).rejects.toThrow();
	}
	await expect(
		startCliTextRuntime({ ...output, projectRead: { file: "REPORT.txt", provision: true } }),
	).rejects.toThrow();
	await expect(
		startCliTextRuntime({ ...output, projectRead: { file: "input.txt", provision: false } }),
	).rejects.toThrow();
	await expect(startCliTextRuntime({ ...output, singleDispatch: true })).rejects.toThrow();
	const files = ["answer.txt", "summary.md"];
	await expect(startCliTextRuntime({ ...output, projectCreate: { files, provision: true } })).rejects.toThrow(
		"Expected dedicated batch outputs",
	);
	await expect(startCliTextRuntime({ ...output, projectCreate: { ...projectCreate, files } })).rejects.toThrow();
	await expect(
		startCliTextRuntime({
			...trusted,
			scope: { ...binding.scope, cwd: missing },
			directory: join(missing, "sessions"),
		}),
	).rejects.toThrow();
	await expect(startCliTextRuntime({ ...trusted, directory: join(alias, "nested", "sessions") })).rejects.toThrow();
	expect(await readdir(cwd)).toEqual(before);
	expect(await readdir(target)).toEqual([]);
}, 15000);

async function compileTextEntries() {
	const entries = join(cwd, "entries");
	for (const name of ["text-host", "text-worker"])
		await promisify(execFile)(process.execPath, [
			resolve(import.meta.dirname, "../scripts/compile-standalone.mjs"),
			"--entry",
			name,
			"--outfile",
			join(entries, `${name}.mjs`),
		]);
	return entries;
}

async function loopback(createOutput: boolean | "attachment" = false) {
	const received: string[] = [];
	let arrive!: () => void, disconnect!: () => void;
	const waiting = new Promise<void>((done) => {
		arrive = done;
	});
	const disconnected = new Promise<void>((done) => {
		disconnect = done;
	});
	let requests = 0;
	const server = createServer(async (req, res) => {
		requests++;
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.headers.authorization !== "Bearer local-model-credential" || req.url !== "/v1/responses") {
			res.writeHead(403).end();
			return;
		}
		received.push(body);
		if (body.includes("wait-until-revoked") && !body.includes("after-im-abort")) {
			res.once("close", disconnect);
			arrive();
			return;
		}
		if (createOutput && (received.length === 1 || (createOutput === true && received.length === 3))) {
			const item = {
				type: "function_call",
				id: `fc_${requests}`,
				call_id: `call_${requests}`,
				name: createOutput === "attachment" ? "im_send_attachment" : "create_project_file",
				arguments: JSON.stringify(createOutput === "attachment" ? {} : { content: "CLI output" }),
				status: "completed",
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, status: "in_progress", arguments: "" },
				},
				{
					type: "response.function_call_arguments.delta",
					item_id: item.id,
					output_index: 0,
					delta: item.arguments,
				},
				{ type: "response.output_item.done", item, output_index: 0 },
				{
					type: "response.completed",
					response: {
						id: `resp_${requests}`,
						object: "response",
						status: "completed",
						output: [],
						usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
					},
				},
			])
				res.write(`data: ${JSON.stringify(event)}\n\n`);
			res.end("data: [DONE]\n\n");
			return;
		}
		const text = `reply-${received.length}`;
		const item = {
			type: "message",
			id: `msg_${received.length}`,
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text, annotations: [] }],
		};
		const events = [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
			{
				type: "response.content_part.added",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			},
			{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
			{ type: "response.output_item.done", item, output_index: 0 },
			{
				type: "response.completed",
				response: {
					id: `resp_${received.length}`,
					object: "response",
					status: "completed",
					output: [],
					usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
				},
			},
		];
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback port");
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, received, waiting, disconnected, count: () => requests };
}

it("CLI 仅恢复策略先于 ID 分配，不能用新建路由或空目录继续绕过，重启可重新开放", async () => {
	const { baseUrl, received } = await loopback();
	const { binding, open, options, conversationDir } = await fixture(undefined, baseUrl);
	const trusted = {
		executionMode: "sandbox" as const,
		scope: binding.scope,
		directory: conversationDir,
		entries: await compileTextEntries(),
		model: (await options()).bootstrap.modelRegistry.find("offline", "fixed")!,
		leases: new Map(["family", "shared-1"].map((id) => [id, new AbortController().signal])),
		resolveCredential: async () => "local-model-credential",
	};
	const paused = { ...trusted, resumeOnly: true as const };
	await mkdir(conversationDir);
	runtime = await startCliTextRuntime(paused);
	const allocated: string[] = [];
	for (const args of [[], ["--continue"]]) {
		for (const newSessions of ["durable", "kernel"] as const) {
			await expect(
				prepareRpcRuntimeHost({
					...(await options(args)),
					durable: { runtime, newSessions },
					createSessionId: () => {
						allocated.push(newSessions);
						throw new Error("Unexpected allocation");
					},
				}),
			).rejects.toThrow("CLI session creation paused");
		}
	}
	expect(allocated).toEqual([]);
	const mixed = runtime.openDirectory(cwd, conversationDir, "durable");
	await expect(
		mixed.workerBackend.createAssembly({
			cwd,
			sessionDir: conversationDir,
			sessionId: "family",
			executionMode: "sandbox",
			getSessionId: () => undefined,
		}),
	).rejects.toThrow("CLI session creation paused");
	expect(await readdir(conversationDir)).toEqual([]);
	await runtime.close();
	runtime = await startCliTextRuntime(trusted);
	const first = await open([], "family");
	const path = first.session.sessionPath!;
	await first.capabilities.turn!.prompt("before-pause", { source: "rpc" });
	await first.capabilities.dispose();
	await runtime.close();
	runtime = await startCliTextRuntime(paused);
	const restored = await open(["--continue"], "unused", "kernel");
	expect(restored.worker).toBe(true);
	expect(restored.session.sessionPath).toBe(path);
	expect(JSON.stringify(restored.session.readMessages())).toContain("before-pause");
	await expect(open([], "shared-1")).rejects.toThrow("CLI session creation paused");
	await restored.capabilities.turn!.prompt("while-paused", { source: "rpc" });
	expect(received[1]).toContain("before-pause");
	await restored.capabilities.dispose();
	const old = await writeLegacyExecutionSessionFixture({ conversationDir, root: cwd, workspace: cwd });
	const imported = await open(["--session", old.sourcePath], "unused");
	expect(imported.worker).toBe(false);
	expect(await readFile(old.sourcePath, "utf8")).toBe(old.content);
	await imported.capabilities.dispose();
	await runtime.close();
	runtime = await startCliTextRuntime(trusted);
	const next = await open([], "shared-1");
	expect(next.worker).toBe(true);
	expect(next.session.sessionPath).not.toBe(path);
	expect(received).toHaveLength(2);
}, 45000);

it("运行中停发覆盖旧目录和未派发的新建，不打断在途审批与原路径重开", async () => {
	const { baseUrl, received } = await loopback(true);
	const { binding, open, options, conversationDir } = await fixture(undefined, baseUrl);
	const approvals: string[] = [];
	let show!: () => void, approve!: (allowed: boolean) => void;
	const shown = new Promise<void>((resolve) => {
		show = resolve;
	});
	const decision = new Promise<boolean>((resolve) => {
		approve = resolve;
	});
	const group = await startCliTextRuntime({
		scope: binding.scope,
		directory: conversationDir,
		executionMode: "sandbox",
		entries: await compileTextEntries(),
		model: (await options()).bootstrap.modelRegistry.find("offline", "fixed")!,
		leases: new Map(["family", "shared-1"].map((id) => [id, new AbortController().signal])),
		resolveCredential: async () => "local-model-credential",
		useProxy: false,
		projectCreate: { file: "answer.md", provision: true },
		async approve(item) {
			approvals.push(item.approvalId);
			show();
			return decision;
		},
	});
	runtime = group;
	const first = await open([], "family");
	const original = first.session.sessionPath!;
	const directory = group.openDirectory(cwd, conversationDir, "durable");
	const request = { messageId: "write-once", text: "write before pause" };
	const turn = first.session.prompt(request);
	try {
		await Promise.race([
			shown,
			turn.then(() => {
				throw new Error("Expected pending approval");
			}),
		]);
		const entries = await readdir(conversationDir);
		// 已选路并进入异步目录检查，尚未通过预留内的最后一次新建检查。
		const opening = directory.workerBackend.createAssembly({
			cwd,
			sessionDir: conversationDir,
			sessionId: "shared-1",
			executionMode: "sandbox",
			getSessionId: () => undefined,
		});
		group.pauseCreation();
		group.pauseCreation();
		await expect(opening).rejects.toThrow("CLI session creation paused");
		for (const route of ["durable", "kernel"] as const)
			await expect(open([], "shared-1", route)).rejects.toThrow("CLI session creation paused");
		expect(await readdir(conversationDir)).toEqual(entries);
		expect(received).toHaveLength(1);
	} finally {
		approve(true);
	}
	const receipt = await turn;
	expect(receipt.status).toBe("completed");
	expect(await readFile(join(cwd, "answer.md"), "utf8")).toBe("CLI output");
	await first.capabilities.dispose();
	const resumed = await open(["--continue"], "unused", "kernel");
	expect(resumed.session.sessionPath).toBe(original);
	expect((await resumed.session.prompt(request)).turnId).toBe(receipt.turnId);
	expect(received).toHaveLength(2);
	expect(approvals).toHaveLength(1);
}, 30000);

it("受管 CLI 仅在原族逐次批准后新建；无审批端和重提均不落新文件", async () => {
	const { baseUrl, received } = await loopback(true);
	const { binding, open, options } = await fixture(undefined, baseUrl);
	const entries = await compileTextEntries();
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed");
	if (!model || model.baseUrl !== baseUrl) throw new Error("Expected local model");
	const file = join(cwd, "answer.md");
	const trusted = {
		executionMode: "sandbox" as const,
		scope: binding.scope,
		entries,
		directory: binding.directory,
		model,
		leases: new Map([["family", new AbortController().signal]]),
		resolveCredential: async () => "local-model-credential",
		useProxy: false,
	};
	const paused = { ...trusted, resumeOnly: true as const };
	await expect(
		startCliTextRuntime({ ...paused, projectCreate: { file: "answer.md", provision: true } }),
	).rejects.toThrow("provision");
	await expect(startCliTextRuntime(paused)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(readdir(binding.directory)).rejects.toMatchObject({ code: "ENOENT" });
	runtime = await startCliTextRuntime({ ...trusted, projectCreate: { file: "answer.md", provision: true } });
	const first = await open([], "family");
	const path = first.session.sessionPath!;
	expect((await first.session.prompt("no approval")).status).toBe("completed");
	expect(received[1]).toContain("failed");
	await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
	await first.capabilities.dispose();
	await runtime.close();
	const approved: { family: string; allowed: boolean }[] = [];
	runtime = await startCliTextRuntime({
		...paused,
		projectCreate: { file: "answer.md", provision: false },
		approve: async (item, family) => {
			const allowed =
				family === "family" &&
				item.target.startsWith("file:create:") &&
				item.digest === operationDigest({ content: "CLI output" });
			approved.push({ family, allowed });
			return allowed;
		},
	});
	const second = await open(["--session", path], "unused");
	const request = { text: "approved", messageId: "create-cli" };
	const original = await second.session.prompt(request);
	expect(original.status).toBe("completed");
	expect(approved).toEqual([{ family: "family", allowed: true }]);
	expect(JSON.parse(received[3]).input).toContainEqual(
		expect.objectContaining({ type: "function_call_output", call_id: "call_3", output: "created" }),
	);
	expect(await readFile(file, "utf8")).toBe("CLI output");
	await rm(file);
	expect((await second.session.prompt(request)).turnId).toBe(original.turnId);
	await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
	expect(approved).toHaveLength(1);
	expect(received).toHaveLength(4);
}, 60000);

it("受管文本 Print 逐条执行，路径重开以 JSON 输出并复用同一会话续接 RPC", async () => {
	const { baseUrl, received } = await loopback();
	const { binding, options, open } = await fixture(undefined, baseUrl);
	const grant = new AbortController();
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const entries = await compileTextEntries();
	const group = await startCliTextRuntime({
		executionMode: "sandbox",
		directory: binding.directory,
		scope: binding.scope,
		entries,
		model,
		leases: new Map([["family", grant.signal]]),
		resolveCredential: async () => "local-model-credential",
	});
	runtime = group;
	async function prepare(args: string[]) {
		const setup = await options(args);
		vi.spyOn(setup.bootstrap.settingsManager, "getMcpDebug").mockImplementation(() => {
			throw new Error("Unexpected Kernel initialization");
		});
		const prepared = await preparePrintRuntimeHost({ ...setup, durable: { runtime: group, newSessions: "durable" } });
		if (prepared.kind !== "print") throw new Error("Unexpected Print result");
		expect(prepared).not.toHaveProperty("runtime");
		return prepared;
	}
	const lines: string[] = [];
	const output = {
		writeLine: (line: string) => {
			lines.push(line);
		},
		writeErrorLine: (error: string) => {
			throw new Error(error);
		},
		exit: () => {
			throw new Error("Unexpected exit");
		},
		flush: async () => {},
	};
	await expect(prepare(["--mode", "text", "@private.txt"])).rejects.toThrow(/file/i);
	const first = await prepare(["--mode", "text", "first", "second"]);
	const path = first.session.sessionPath!;
	try {
		await runPrintMode(first.printSession, { mode: "text", messages: first.bootstrap.parsed.messages }, output);
	} finally {
		await first.printSession.dispose();
	}
	expect(lines.splice(0)).toEqual(["reply-2"]);
	expect(received[1]).toContain("reply-1");
	const next = await prepare(["--mode", "json", "--session", path, "third"]);
	try {
		await runPrintMode(next.printSession, { mode: "json", messages: next.bootstrap.parsed.messages }, output);
	} finally {
		await next.printSession.dispose();
	}
	const frames = lines.map((line) => JSON.parse(line));
	expect(frames[0]).toMatchObject({ type: "session", version: 3, id: "family" });
	expect(frames.slice(1).map((frame) => frame.type)).toEqual(legacyRuntimeContract.print.coreEventTypes);
	expect(lines.join("")).toContain("reply-3");
	expect(lines.join("")).not.toMatch(/local-model-credential|127\.0\.0\.1/);
	const rpc = await open(["--session", path], "unused", "kernel");
	expect(rpc.worker).toBe(true);
	await rpc.capabilities.turn!.prompt("fourth", { source: "rpc" });
	expect(received[3]).toContain("reply-3");
	expect(rpc.session.readMessages()).toHaveLength(8);
	await rpc.capabilities.dispose();
	grant.abort();
	await expect(prepare(["--mode", "text", "--session", path, "denied"])).rejects.toThrow();
	expect(received).toHaveLength(4);
	await group.close();
	runtime = undefined;

	// 另一进程按原授权重开，通过真正的 stdin 与 stdout 运行 CLI，而非直接调用适配器。
	const source = (file: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../src", file)).href);
	const child = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
		import {runAgentRuntimeCli} from ${source("agent-runtime-selection.ts")};
		import {startCliTextRuntime} from ${source("durable/cli-runtime.ts")};
		const params=JSON.parse(process.argv[1]);
		const runtime=await startCliTextRuntime({...params,resumeOnly:true,executionMode:"sandbox",leases:new Map([["family",new AbortController().signal]]),resolveCredential:async()=>"local-model-credential"});
		try{
			try { await runAgentRuntimeCli(["--session-dir",params.directory,"--mode","text","blocked"],{durable:{runtime,newSessions:"durable",createSessionId:()=>"family"}}); throw new Error("Unexpected print admission"); }
			catch(error){ if (!error.message.includes("CLI session creation paused")) throw error; }
			await runAgentRuntimeCli(["--session-dir",params.directory,"--session",process.argv[2]],{durable:{runtime}});
		}finally{await runtime.close();}
	`,
			JSON.stringify({ directory: binding.directory, scope: binding.scope, entries, model }),
			path,
		],
		{ cwd, env: { ...process.env, TENGEN_CODING_AGENT_DIR: join(cwd, "agent") }, stdio: "pipe", timeout: 25000 },
	);
	let stdout = "",
		stderr = "";
	child.stdout.on("data", (data) => {
		stdout += data;
	});
	child.stderr.on("data", (data) => {
		stderr += data;
	});
	const exited = once(child, "close");
	child.stdin.end("piped-fifth");
	expect((await exited)[0], stderr).toBe(0);
	expect(stdout.trim()).toBe("reply-5");
	expect(received[4]).toContain("piped-fifth");
	expect(received[4]).toContain("reply-4");
}, 60000);

it("顶层绑定只接受 Worker 会话命令，拒绝指定旧执行器、外部扩展和桌面控制", async () => {
	const { binding } = await fixture();
	runtime = await startCliDurableRuntime(binding);
	const options = { durable: { runtime } };
	for (const args of [
		["action", "--help"],
		["debug", "--help"],
		["agent", "--extension", "other"],
		["agent", "--no-extensions", "-e", "other"],
		["agent", "--extension=other"],
		["agent", "--model=other"],
		["agent", "--durable", "fake"],
		["agent", "--mode", "rpc", "--session"],
		["agent", "--session=missing", "--mode=rpc"],
		["agent", "--mode", "--print"],
		["agent", "list"],
	])
		await expect(runCli(args, options)).rejects.toThrow(/bound/i);
	const wrong = { durable: { runtime, newSessions: "kernel" } };
	// JS 嵌入端也不能越过 TypeScript 中的顶层策略限制。
	await expect(Reflect.apply(runCli, undefined, [["agent", "--mode", "rpc"], wrong])).rejects.toThrow(
		"require Durable",
	);
	expect(await readdir(binding.directory)).toEqual([]);
});

it("受信顶层 agent 新建并跨 Print / RPC 重开，只恢复时不分配 ID，IM 只能进入原桥", async () => {
	const { baseUrl, received } = await loopback();
	const { binding, options } = await fixture(undefined, baseUrl);
	const entries = await compileTextEntries();
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const workspace = join(cwd, "tengen2");
	await mkdir(workspace);
	const source = (file: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../src", file)).href);
	async function invoke(args: string[], mode: "create" | "resume" | "im", command?: string) {
		const directory = mode === "im" ? join(cwd, "im") : binding.directory;
		const child = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				`
			import { rejects } from "node:assert/strict";
			import {runCli, startCliTextRuntime} from ${source("index.ts")};
			const params = JSON.parse(process.argv[1]);
			const runtime = await startCliTextRuntime({...params, executionMode:"sandbox",
				leases:new Map([["family",new AbortController().signal]]),resolveCredential:async()=>"local-model-credential"});
			const log = console.log;
			try {
				const options = {durable: {runtime,
					createSessionId() {if (params.resumeOnly) throw new Error("Unexpected allocation"); return "family";}}};
				const args = ["agent","--session-dir",params.directory,...process.argv.slice(2)];
				if (args.includes("--mode=json")) {
					// 同一嵌入进程先读到空 stdin，重试时不能无限等待第二次 EOF。
					await rejects(runCli(["agent", "--session-dir", params.directory, "--print"], options), /requires a prompt/);
				}
				if (params.resumeOnly && args.includes("--mode=rpc")) {
					await rejects(runCli([...args,"@blocked.txt"], options), /only through RPC/);
				}
				await runCli(args, options);
			} finally {
				await runtime.close();
				if (log !== console.log) throw new Error("RPC stdout guard leaked");
				process.stderr.write("owner-closed\\n");
			}
		`,
				JSON.stringify({
					entries,
					model,
					directory,
					scope: { ...binding.scope, cwd: workspace },
					...(mode === "resume" && { resumeOnly: true }),
					...(mode === "im" && { imText: true }),
				}),
				...args,
			],
			{
				cwd: workspace,
				env: { ...process.env, TENGEN_CODING_AGENT_DIR: join(cwd, "agent") },
				stdio: "pipe",
				timeout: 20000,
			},
		);
		let stdout = "",
			stderr = "";
		child.stdout.on("data", (data) => {
			stdout += data;
		});
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		const exited = once(child, "close");
		child.stdin.end(command ? `${JSON.stringify({ type: command, id: "inspect" })}\n` : "");
		const [code] = await exited;
		expect(stderr, stderr).toContain("owner-closed");
		expect(stdout).not.toContain("local-model-credential");
		if (code !== 0) throw new Error(stderr);
		return stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	}
	await expect(invoke(["--print"], "create")).rejects.toThrow("Managed print requires a prompt");
	expect(await listDurableSessions(binding.directory)).toEqual([]);
	expect(received).toHaveLength(0);
	const first = await invoke(["--mode=json", "top-level"], "create");
	expect(first[0]).toMatchObject({ type: "session", id: "family" });
	const [row] = await listDurableSessions(binding.directory);
	expect(row.id).toBe("family");
	const rpc = await invoke(["--mode=rpc", "--session", row.path], "resume", "get_messages");
	expect(rpc).toMatchObject([{ success: true, data: { messages: [{ role: "user" }, { role: "assistant" }] } }]);
	expect(JSON.stringify(rpc)).toContain("reply-1");
	await expect(invoke(["--mode", "rpc"], "resume")).rejects.toThrow("CLI session creation paused");
	const old = await writeLegacyExecutionSessionFixture({ conversationDir: binding.directory, root: cwd, workspace });
	const before = await readdir(binding.directory);
	await expect(invoke(["--mode", "rpc", "--session", old.sourcePath], "resume")).rejects.toThrow("bound Worker");
	expect(await readdir(binding.directory)).toEqual(before);
	const im = await invoke(["--mode", "rpc", "--enable-host-bridge", "--scenario", "im-claw"], "im", "get_state");
	expect(im).toMatchObject([{ success: true, data: { sessionId: "family", messageCount: 0 } }]);
	expect((await listDurableSessions(join(cwd, "im")))[0].id).toBe("family");
	expect(received).toHaveLength(1);
}, 60000);

it("受管文本 RPC 保留多轮上下文，撤销静默请求不影响同组另一族，释放后按原路径续问", async () => {
	const { baseUrl, received, waiting, disconnected, count } = await loopback();
	const { binding, open, options } = await fixture(undefined, baseUrl);
	const entries = await compileTextEntries();
	const first = new AbortController(),
		second = new AbortController();
	const leases = new Map([
		["family", first.signal],
		["shared-1", second.signal],
	]);
	const model = (await options()).bootstrap.modelRegistry
		.getAll()
		.find((item) => item.provider === "offline" && item.id === "fixed");
	if (!model || model.baseUrl !== baseUrl) throw new Error("Expected local-only RPC model");
	let grants = 0;
	const trusted = {
		executionMode: "sandbox" as const,
		entries,
		scope: binding.scope,
		workerCount: 2,
		directory: binding.directory,
		model,
		leases,
		resolveCredential: async () => {
			grants++;
			return "local-model-credential";
		},
	};
	await expect(
		startCliTextRuntime({ ...trusted, model: { ...model, baseUrl: "http://example.invalid" } }),
	).rejects.toThrow("Invalid text session binding");
	expect(grants).toBe(0);
	runtime = await startCliTextRuntime(trusted);
	await expect(
		prepareRpcRuntimeHost({
			...(await options()),
			createSessionId: undefined,
			durable: { runtime, newSessions: "durable" },
		}),
	).rejects.toThrow("session ID");
	leases.set("untrusted", new AbortController().signal);
	await expect(open([], "untrusted")).rejects.toThrow();
	expect(await readdir(binding.directory)).toEqual([]);
	const a = await open([], "family");
	const revokedPath = a.session.sessionPath!;
	await a.capabilities.session!.setName("alpha-only-title");
	await a.capabilities.turn!.prompt("alpha", { source: "rpc" });
	expect(a.capabilities.session!.readLastAssistantText()).toBe("reply-1");
	const b = await open([], "shared-1");
	const path = b.session.sessionPath!;
	await b.capabilities.turn!.prompt("beta", { source: "rpc" });
	expect(received[1]).not.toContain("alpha");
	const pending = a.capabilities.turn!.prompt("wait-until-revoked", { source: "rpc" });
	await Promise.race([
		waiting,
		pending.then(() => {
			throw new Error("Expected a pending stream");
		}),
	]);
	first.abort();
	await Promise.all([expect(pending).rejects.toThrow(), disconnected]);
	await expect(a.capabilities.turn!.prompt("retired", { source: "rpc" })).rejects.toThrow();
	await b.capabilities.turn!.prompt("follow-up", { source: "rpc" });
	expect(received[3]).toContain("reply-2");
	expect(received[3]).toContain("beta");
	expect(received[3]).not.toContain("alpha");
	expect(b.capabilities.session!.readLastAssistantText()).toBe("reply-4");
	await a.capabilities.dispose();
	await b.capabilities.dispose();
	const directory = runtime.openDirectory(cwd, binding.directory, "kernel");
	const hidden = (await directory.catalog.listSessions(cwd, binding.directory)).find(
		(row) => row.path === revokedPath,
	);
	expect(hidden).toMatchObject({ id: "family", firstMessage: "" });
	expect(hidden?.name).toBeUndefined();
	await expect(directory.resolveDurable(revokedPath)).rejects.toThrow();
	await expect(open(["--session", revokedPath], "unused", "kernel")).rejects.toThrow();
	expect(grants).toBe(1);
	await runtime.close();
	runtime = await startCliTextRuntime(trusted);
	const restored = await open(["--session", path], "unused", "kernel");
	expect(restored.capabilities.state!.readMessages()).toHaveLength(4);
	const input = { messageId: "resume-id", text: "after-restart" };
	const receipt = await restored.session.prompt(input);
	expect(receipt.turnId).toBeTruthy();
	expect(await restored.session.prompt(input)).toMatchObject({ status: "completed", turnId: receipt.turnId });
	expect(received).toHaveLength(5);
	expect(received[4]).toContain("reply-4");
	expect(received[4]).toContain("after-restart");
	expect(restored.capabilities.state!.readMessages()).toHaveLength(6);
	const answer = restored.session.readMessages().at(-1);
	if (answer?.role !== "assistant") throw new Error("Expected assistant reply");
	expect(answer.usage).toMatchObject({ input: 6, output: 4 });
	expect(answer.usage.cost.total).toBeCloseTo(14 / 1_000_000, 9);
	expect(JSON.stringify(restored.capabilities.state!.readMessages())).not.toMatch(
		/alpha|local-model-credential|127\.0\.0\.1/,
	);
	expect(grants).toBe(2);
	await restored.capabilities.dispose();
	await runtime.close();
	const otherBase = `${model.baseUrl}/other`;
	runtime = await startCliTextRuntime({ ...trusted, model: { ...model, baseUrl: otherBase } });
	await expect(open([], "shared-1")).rejects.toThrow("bound text model");
	await expect(open(["--session", path], "unused", "kernel")).rejects.toThrow("Worker binding unavailable");
	// 控制、Host 同步切换端点后仍应由存储检查拒绝旧历史，不能只测两者不一致。
	const configFile = join(cwd, "agent", "models.json");
	const original = await readFile(configFile, "utf8");
	await writeFile(configFile, original.replace(model.baseUrl, otherBase));
	const changed = await options();
	expect(changed.bootstrap.modelRegistry.getAll().find((item) => item.provider === "offline")?.baseUrl).toBe(
		otherBase,
	);
	await expect(open(["--session", path], "unused", "kernel")).rejects.toThrow(/Worker|failed/i);
	await runtime.close();
	await writeFile(configFile, original);
	runtime = await startCliTextRuntime({ ...trusted, scope: { ...trusted.scope, subject: "another-subject" } });
	const other = runtime.openDirectory(cwd, binding.directory, "durable");
	const rows = await other.catalog.listSessions(cwd, binding.directory);
	expect(rows.find((row) => row.path === path)?.firstMessage).toBe("");
	// 异主体不仅不能由 Worker 打开，离线选路自身也必须拒绝恢复。
	await expect(other.resolveDurable(path)).rejects.toThrow("Worker binding unavailable");
	await expect(open(["--session", path], "unused", "kernel")).rejects.toThrow(/Worker|failed/i);
	expect(count()).toBe(5);
	await runtime.close();
	await expect(other.resolveDurable(path)).rejects.toThrow();
}, 60000);

it.each(["sent", "denied", "cancel", "lost"] as const)(
	"受管 IM 附件 %s：按原桥审批和交付，重开绝不补发",
	async (mode) => {
		const { baseUrl, received } = await loopback("attachment");
		const { binding, options } = await fixture(undefined, baseUrl);
		const entries = await compileTextEntries();
		const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
		const bytes = Buffer.from("isolated payload");
		const approvals: string[] = [];
		let decide!: (allowed: boolean) => void;
		const approved = new Promise<boolean>((resolve) => {
			decide = resolve;
		});
		const decisions: DurableApproval[] = [];
		const sent: string[] = [];
		const trusted = {
			executionMode: "sandbox" as const,
			scope: binding.scope,
			directory: binding.directory,
			entries,
			model,
			leases: new Map([["family", new AbortController().signal]]),
			resolveCredential: async () => "local-model-credential",
			useProxy: false,
			imText: true as const,
			approve: async (item: DurableApproval, family: string) => {
				approvals.push(`${family}:${item.operationId}`);
				decisions.push(item);
				return mode === "cancel" ? approved : mode !== "denied";
			},
		};
		const attachment = { name: "report.txt", recipient: "mock:chat", bytes: Buffer.from(bytes), provision: true };
		if (mode === "sent") {
			await expect(startCliTextRuntime({ ...trusted, imText: undefined, imAttachment: attachment })).rejects.toThrow(
				/approval/,
			);
			await expect(
				startCliTextRuntime({ ...trusted, approve: undefined, imAttachment: attachment }),
			).rejects.toThrow(/approval/);
			await expect(
				startCliTextRuntime({ ...trusted, imAttachment: { ...attachment, name: "../report.txt" } }),
			).rejects.toThrow();
		}
		async function open(path?: string) {
			const source = Buffer.from(bytes);
			runtime = await startCliTextRuntime({
				...trusted,
				...(path && { resumeOnly: true as const }),
				imAttachment: { ...attachment, bytes: source, provision: !path },
			});
			source.fill(0);
			const ready = await prepareImRuntimeHost({
				...(await options(["--enable-host-bridge", "--scenario", "im-claw", ...(path ? ["--session", path] : [])])),
				durable: { runtime, newSessions: "durable" },
			});
			if (ready.kind !== "rpc") throw new Error("Expected IM RPC");
			hosts.add(ready);
			return ready;
		}
		const first = await open();
		const path = first.session.sessionPath!;
		const input = new PassThrough(),
			output = new PassThrough();
		const lines = createInterface({ input: output });
		const frames: Record<string, unknown>[] = [];
		lines.on("line", (line) => frames.push(JSON.parse(line)));
		const send = (data: object) => input.write(`${JSON.stringify(data)}\n`);
		const exited = new Promise<number>((exit, reject) => {
			void runRpcModeWithCapabilities(first.capabilities, {
				transport: new NodeRpcJsonlTransport(input, output),
				exit,
				enableHostBridge: true,
				createRequestId: () => "request-1",
			}).catch(reject);
		});
		try {
			send({ type: "prompt", id: "prompt", message: "deliver" });
			await expect.poll(() => received.length > 0).toBe(true);
			expect(JSON.parse(received[0]).tools.map((t: { name: string }) => t.name)).toEqual(["im_send_attachment"]);
			expect(received[0]).not.toMatch(/report\.txt|mock:chat|isolated payload/);
			await expect.poll(() => approvals.length).toBe(1);
			expect(JSON.parse(decisions[0].preview!)).toMatchObject({
				recipient: "mock:chat",
				name: "report.txt",
				size: bytes.length,
			});
			if (mode === "cancel") {
				send({ type: "abort", id: "cancel" });
				await expect.poll(() => frames.some((f) => f.id === "cancel" && f.success === true)).toBe(true);
				decide(true);
			}
			if (mode === "sent" || mode === "lost") {
				await expect.poll(() => frames.filter((f) => f.type === "host_request")).toHaveLength(1);
				const request = frames.find((f) => f.type === "host_request")!;
				expect(request).toMatchObject({ id: "request-1", method: "send_attachment", params: { kind: "file" } });
				const file = (request.params as { path: string }).path;
				expect(await readFile(file)).toEqual(bytes);
				sent.push(file);
				if (mode === "sent")
					send({ type: "host_response", id: request.id, success: true, data: { messageId: "sent-123" } });
			}
			if (mode !== "lost") await expect.poll(() => frames.some((f) => f.type === "agent_end")).toBe(true);
			if (mode === "sent") expect(received[1]).toContain("sent-123");
			expect(frames.filter((f) => f.type === "host_request")).toHaveLength(sent.length);
		} finally {
			decide(false);
			input.end();
			lines.close();
			await exited;
		}
		await runtime!.close();
		expect((await readdir(binding.directory)).filter((name) => name.startsWith(".im-out-"))).toEqual([]);
		const key = decisions[0];
		const store = createOperationHost({
			...textBinding(trusted).scope,
			directory: binding.directory,
			epoch: 2,
			currentEpoch: () => 2,
			authorize: (item) => item.operationId === key.operationId,
			async execute() {
				sent.push("unexpected replay");
				return "unexpected";
			},
		});
		try {
			const expected = {
				operationId: key.operationId,
				...(mode === "sent"
					? { status: "succeeded", output: "sent-123" }
					: { status: mode === "lost" ? "unknown" : mode === "cancel" ? "cancelled" : "failed" }),
			};
			expect(await store.get(key)).toEqual(expected);
			expect(await store.start(key, {})).toEqual(expected);
		} finally {
			store.close();
		}
		if (mode === "lost") await expect(open(path)).rejects.toThrow();
		else if (mode !== "cancel") {
			const cold = await open(path);
			await cold.capabilities.initialize({
				uiContext: {} as RpcSessionInitialization["uiContext"],
				onShutdownRequested: vi.fn(),
				onExtensionError: vi.fn(),
				hostBridge: {
					async sendAttachment({ path }) {
						sent.push(path);
						return { messageId: "unexpected" };
					},
				},
			});
			await cold.capabilities.turn!.prompt("follow-up", { source: "rpc" });
			if (mode === "sent") expect(received.at(-1)).toContain("sent-123");
		}
		expect(approvals).toHaveLength(1);
		expect(sent).toHaveLength(mode === "denied" || mode === "cancel" ? 0 : 1);
	},
	60000,
);

it("受信 IM 文本通过真实状态握手、断开后恢复，不开放附件执行或降级", async () => {
	const { baseUrl, received, waiting, disconnected } = await loopback();
	const { binding, options } = await fixture(undefined, baseUrl);
	const entries = await compileTextEntries();
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed");
	if (!model || model.baseUrl !== baseUrl) throw new Error("Expected local model");
	const grant = new AbortController();
	const trusted = {
		executionMode: "sandbox" as const,
		scope: binding.scope,
		directory: binding.directory,
		model,
		entries,
		leases: new Map([["family", grant.signal]]),
		resolveCredential: async () => "local-model-credential",
		useProxy: false,
		imText: true as const,
	};
	const init = {
		uiContext: {} as RpcSessionInitialization["uiContext"],
		onShutdownRequested: vi.fn(),
		onExtensionError: vi.fn(),
	};
	const open = async (path?: string, initialize = true) => {
		const prepared = await prepareImRuntimeHost({
			...(await options(["--enable-host-bridge", "--scenario", "im-claw", ...(path ? ["--session", path] : [])])),
			durable: { runtime: runtime!, newSessions: "durable" },
		});
		if (prepared.kind !== "rpc") throw new Error("Expected IM RPC");
		hosts.add(prepared);
		if (!initialize) return prepared;
		await expect(prepared.capabilities.initialize(init)).rejects.toThrow(/bridge/i);
		await prepared.capabilities.initialize({
			...init,
			hostBridge: {
				sendAttachment: async () => {
					throw new Error("Unbound attachment");
				},
			},
		});
		return prepared;
	};
	runtime = await startCliTextRuntime(trusted);
	const first = await open();
	expect(first.capabilities.profile).toMatchObject({
		id: "greenfield-im",
		hostBridge: "required",
		commands: ["prompt", "abort", "get_state"],
	});
	const state = await first.capabilities.state!.readState();
	expect(state).toMatchObject({
		sessionId: "family",
		messageCount: 0,
		isCompacting: false,
		autoCompactionEnabled: false,
	});
	expect(state.sessionFile).toBeTruthy();
	await first.capabilities.turn!.prompt("im-first", { source: "rpc" });
	await first.capabilities.dispose();
	await runtime.close();
	runtime = await startCliTextRuntime({ ...trusted, resumeOnly: true });
	await expect(open()).rejects.toThrow("CLI session creation paused");
	const restored = await open(state.sessionFile, false);
	const input = new PassThrough(),
		output = new PassThrough();
	const lines = createInterface({ input: output });
	const frames: Record<string, unknown>[] = [];
	lines.on("line", (line) => frames.push(JSON.parse(line)));
	const send = (type: string, id: string, fields: Record<string, unknown> = {}) =>
		input.write(`${JSON.stringify({ type, id, ...fields })}\n`);
	const exited = new Promise<number>((exit, reject) => {
		void runRpcModeWithCapabilities(restored.capabilities, {
			transport: new NodeRpcJsonlTransport(input, output),
			exit,
			enableHostBridge: true,
			createRequestId: () => "synthetic",
		}).catch(reject);
	});
	try {
		send("get_state", "state");
		await expect
			.poll(() => frames.find((f) => f.id === "state"))
			.toMatchObject({
				success: true,
				data: { sessionId: "family", messageCount: 2, sessionFile: state.sessionFile },
			});
		send("get_messages", "unsupported");
		await expect.poll(() => frames.find((f) => f.id === "unsupported")).toMatchObject({ success: false });
		send("prompt", "held", { message: "wait-until-revoked" });
		await waiting;
		send("prompt", "image", {
			message: "blocked-image",
			images: [{ type: "image", mimeType: "image/png", data: "AA==" }],
			streamingBehavior: "followUp",
		});
		await expect.poll(() => frames.some((f) => f.id === "image" && f.success === false)).toBe(true);
		send("abort", "stop");
		await disconnected;
		await expect.poll(() => frames.find((f) => f.id === "stop")).toMatchObject({ success: true });
		await expect.poll(() => frames.filter((f) => f.type === "agent_end")).toHaveLength(1);
		send("prompt", "resume", { message: "after-im-abort" });
		await expect.poll(() => frames.filter((f) => f.type === "agent_end")).toHaveLength(2);
		expect(received).toHaveLength(3);
		expect(received[2]).toContain("im-first");
		expect(received[2]).not.toMatch(/blocked-image|send_attachment/);
		grant.abort();
		await expect(restored.capabilities.state!.readState()).rejects.toThrow();
	} finally {
		input.end();
		lines.close();
		expect(await exited).toBe(0);
	}
}, 60000);

function pausedQueue(): SessionInputQueueSnapshot {
	const payload = { text: "unsent-only", attachments: [{ kind: "file", path: "legacy-only.txt" }] };
	return {
		paused: true,
		entries: [
			{ id: "legacy-pending", behavior: "followUp", input: { request: { displayText: payload.text, payload } } },
			{ id: "compact", behavior: "followUp", input: { operation: { type: "context.compact" } } },
		],
	};
}

it("混合 RPC 在旧记录导入前排除已占用的 Durable 身份，切换新建策略不串历史和队列", async () => {
	const { baseUrl, received } = await loopback();
	const { binding, open, options, conversationDir } = await fixture(undefined, baseUrl);
	await mkdir(conversationDir, { recursive: true });
	const legacy = await writeLegacyExecutionSessionFixture({ conversationDir, root: cwd, workspace: cwd });
	const host = createNodeLegacySessionHost({ defaultCwd: cwd, sessionsDirectory: conversationDir });
	const target = `legacy-import-${host.digest([await host.canonicalize(legacy.sourcePath), await host.readBytes(legacy.sourcePath)])}`;
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	const signal = new AbortController().signal;
	runtime = await startCliTextRuntime({
		executionMode: "sandbox",
		directory: conversationDir,
		scope: { ...binding.scope, family: target },
		entries: await compileTextEntries(),
		model,
		leases: new Map([[target, signal]]),
		resolveCredential: async () => "local-model-credential",
	});
	const first = await open([], target);
	const path = first.session.sessionPath!;
	await first.capabilities.turn!.prompt("new-only", { source: "rpc" });
	await first.capabilities.dispose();
	const queue = pausedQueue();
	await nodeRuntimeQueueSidecarStore.write(legacy.sourcePath, queue);
	await expect(open(["--session", legacy.sourcePath], "unused", "kernel")).rejects.toThrow("identity unavailable");
	expect((await readdir(conversationDir)).filter((name) => name.endsWith(".conversation.jsonl"))).toEqual([]);
	expect(await readFile(legacy.sourcePath, "utf8")).toBe(legacy.content);
	expect(await nodeRuntimeQueueSidecarStore.read(legacy.sourcePath)).toEqual(queue);
	const reopened = await open(["--session", path], "unused", "kernel");
	expect(reopened.worker).toBe(true);
	expect(reopened.session.readQueuedMessages()).toEqual({ steering: [], followUp: [] });
	await reopened.capabilities.turn!.prompt("second-only", { source: "rpc" });
	expect(received).toHaveLength(2);
	expect(received[1]).toContain("new-only");
	for (const marker of [...Object.values(LEGACY_EXECUTION_MARKERS), "legacy-pending", "legacy-only.txt"])
		expect(received.join("")).not.toContain(marker);
}, 60000);

it("混合 RPC 按原格式续问时只使用活动上下文，未完成记录、队列和插件私有数据不进入新族", async () => {
	const { baseUrl, received } = await loopback();
	const { binding, open, options, conversationDir } = await fixture(undefined, baseUrl);
	const repo = new FileConversationRepository({ rootDir: conversationDir });
	const sessionId = "interrupted";
	const turnId = "unfinished";
	await repo.create({ sessionId, cwd, createdAt: 1 });
	await repo.append(sessionId, 0, [
		{ type: "turn.started", sessionId, turnId, snapshotId: "previous", timestamp: 2 },
		{
			type: "message.appended",
			sessionId,
			turnId,
			timestamp: 3,
			message: { role: "user", content: "unsettled-input", timestamp: 3 },
		},
	]);
	await repo.close();
	const interrupted = resolveConversationFilePath(conversationDir, sessionId);
	const before = await readFile(interrupted, "utf8");
	const queue = pausedQueue();
	await nodeRuntimeQueueSidecarStore.write(interrupted, queue);
	const { sourcePath, content } = await writeLegacyExecutionSessionFixture({
		conversationDir,
		root: cwd,
		workspace: cwd,
	});
	const attachments = [{ kind: "file", path: "prior-attachment.txt" }];
	const timestamp = "2026-01-01T00:00:10.000Z";
	const source =
		content +
		[
			{
				type: "custom_message",
				id: "ref",
				parentId: "legacy-tail",
				timestamp,
				customType: "prompt_attachment_reference",
				display: false,
				modelVisible: false,
				content: "hidden-attachment",
				details: { attachments },
			},
			{
				type: "custom",
				id: "private",
				parentId: "ref",
				timestamp,
				customType: "plugin.private",
				data: { payload: "plugin-private-only" },
			},
		]
			.map((row) => `${JSON.stringify(row)}\n`)
			.join("");
	await writeFile(sourcePath, source);
	const model = (await options()).bootstrap.modelRegistry.find("offline", "fixed")!;
	runtime = await startCliTextRuntime({
		executionMode: "sandbox",
		directory: conversationDir,
		scope: binding.scope,
		entries: await compileTextEntries(),
		model,
		leases: new Map([["family", new AbortController().signal]]),
		resolveCredential: async () => "local-model-credential",
	});
	const audit = channel("tengen.runtime-node.durable");
	const usage: unknown[] = [];
	const listen = (record: unknown) => {
		if (
			record &&
			typeof record === "object" &&
			"event" in record &&
			(record.event === "kernel_assembled" || record.event === "legacy_import")
		)
			usage.push(record);
	};
	audit.subscribe(listen);
	onTestFinished(() => {
		audit.unsubscribe(listen);
	});
	const args = ["--session", sourcePath];
	const setup = await options(args);
	setup.bootstrap.authStorage.setRuntimeApiKey(model.provider, "local-model-credential");
	const old = await open(args, "unused", "durable", Promise.resolve(setup));
	expect(old.worker).toBe(false);
	const imported = old.session.sessionPath;
	expect(imported).toMatch(/\.conversation\.jsonl$/);
	expect(old.session.readHistory()).toContainEqual(
		expect.objectContaining({ type: "prompt_attachments_marker", attachments }),
	);
	expect(JSON.stringify(old.session.readHistory())).not.toContain("plugin-private-only");
	expect(JSON.stringify(old.session.readDocument())).toContain("plugin-private-only");
	await old.capabilities.turn!.prompt("legacy-follow-up", { source: "rpc" });
	await old.capabilities.dispose();
	const markers = LEGACY_EXECUTION_MARKERS;
	for (const value of [
		markers.tail,
		markers.compactionSummary,
		markers.branchSummary,
		markers.visibleCustom,
		markers.visibleBash,
	])
		expect(received[0]).toContain(value);
	for (const value of [markers.pruned, markers.abandonedBranch, markers.hiddenBash, markers.hiddenCustom])
		expect(received[0]).not.toContain(value);
	const fresh = await open([], "family");
	expect(fresh.worker).toBe(true);
	expect(fresh.session.readHistory()).toEqual([]);
	await fresh.capabilities.turn!.prompt("clean-session", { source: "rpc" });
	expect(received).toHaveLength(2);
	expect(received[1]).toContain("clean-session");
	for (const value of [...Object.values(markers), "legacy-follow-up", "reply-1"])
		expect(received[1]).not.toContain(value);
	expect(received.join("")).not.toMatch(
		/plugin-private-only|hidden-attachment|prior-attachment\.txt|unsettled-input|legacy-pending|legacy-only\.txt|unsent-only/,
	);
	const reopened = await open(args, "unused", "kernel");
	expect(reopened.session.sessionPath).toBe(imported);
	expect(reopened.capabilities.session!.readLastAssistantText()).toBe("reply-1");
	expect(usage).toEqual([
		{ version: 1, event: "legacy_import", result: "created" },
		{ version: 1, event: "kernel_assembled", mode: "resume" },
		{ version: 1, event: "legacy_import", result: "reused" },
		{ version: 1, event: "kernel_assembled", mode: "resume" },
	]);
	expect(await readFile(sourcePath, "utf8")).toBe(source);
	expect(await readFile(interrupted, "utf8")).toBe(before);
	expect(await nodeRuntimeQueueSidecarStore.read(interrupted)).toEqual(queue);
}, 60000);

it("混合 RPC 的扩展命令不能替换已有会话或分配另一格式的身份", async () => {
	const { binding, open, conversationDir } = await fixture();
	runtime = await startCliDurableRuntime(binding);
	const legacy = await writeLegacyExecutionSessionFixture({ conversationDir, root: cwd, workspace: cwd });
	const extension = join(cwd, "replace.ts");
	const audit = join(cwd, "actions.json");
	await writeFile(
		extension,
		`import { writeFileSync } from "node:fs";
	export default function(extension) {
		extension.registerCommand("replace-session", { handler: async (_, ctx) => {
			const results = [];
			for (const action of [() => ctx.switchSession(${JSON.stringify(legacy.sourcePath)}), () => ctx.fork("legacy-tail"), () => ctx.newSession()]) {
				try { await action(); results.push("accepted"); } catch (error) { results.push(error.message); }
			}
			writeFileSync(${JSON.stringify(audit)}, JSON.stringify(results));
		}});
	}`,
	);
	const opened = await open(["--session", legacy.sourcePath, "--extension", extension], "family");
	const original = opened.session.sessionPath;
	const files = await readdir(conversationDir);
	await opened.capabilities.turn!.prompt("/replace-session", { source: "rpc" });
	expect(JSON.parse(await readFile(audit, "utf8"))).toEqual(Array(3).fill("Unsupported controlled CLI command"));
	expect(opened.session.sessionPath).toBe(original);
	expect(await readdir(conversationDir)).toEqual(files);
}, 30000);

it("正常 RPC 默认仍是 Kernel，受信混合目录复用原 JSONL 和锁；不接受降权或工具覆盖", async () => {
	const { binding, open, options, conversationDir } = await fixture();
	await expect(startCliDurableRuntime({ ...binding, executionMode: "full-access" })).rejects.toThrow("sandbox");
	const fresh = await open([], "native");
	expect(fresh.worker).toBe(false);
	const path = fresh.session.sessionPath!;
	expect(path).toMatch(/\.conversation\.jsonl$/);
	await fresh.capabilities.dispose();
	runtime = await startCliDurableRuntime(binding);
	await expect(
		prepareRpcRuntimeHost({ ...(await options()), conversationDir: cwd, durable: { runtime } }),
	).rejects.toThrow("root mismatch");
	const restored = await open(["--session", path], "unused");
	expect(restored.session.sessionId).toBe("native");
	expect(restored.capabilities.bash).toBeUndefined();
	await expect(open(["--session", path], "unused")).rejects.toMatchObject({ code: "SESSION_LOCKED" });
	await restored.capabilities.dispose();
	const legacy = join(conversationDir, "legacy.jsonl");
	const source = `${JSON.stringify({ type: "session", version: 3, id: "old", timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`;
	await writeFile(legacy, source);
	const imported = await open(["--session", legacy], "unused");
	expect(imported.session.sessionId).toMatch(/^legacy-import-/);
	expect(await readFile(legacy, "utf8")).toBe(source);
	await expect(open(["--no-tools"], "family")).rejects.toThrow("Unsupported CLI override");
	await expect(open(["--enable-host-bridge"], "family")).rejects.toThrow("plain RPC");
	await expect(
		preparePrintRuntimeHost({ ...(await options(["--mode", "text"])), durable: { runtime } }),
	).rejects.toThrow("plain RPC");
}, 30000);

it("受信普通 RPC 复用进程，裁决绑定原族，拒绝无效果，批准仅写一次；按原路径和 continue 重开", async () => {
	const approvals: string[] = [];
	const { binding, open, options } = await fixture(async (item, family) => {
		approvals.push(`${family}:${item.target}`);
		return family === "shared-1" && item.target === "file:fixed:v1";
	});
	runtime = await startCliDurableRuntime(binding);
	const setup = options([], "family");
	vi.spyOn((await setup).bootstrap.settingsManager, "getMcpDebug").mockImplementation(() => {
		throw new Error("Unexpected Kernel MCP initialization");
	});
	const first = await open([], "family", "durable", setup);
	expect(first.worker).toBe(true);
	expect(first).not.toHaveProperty("runtime");
	expect(first.observations.snapshot().closed).toBe(false);
	const path = first.session.sessionPath!;
	expect(first.capabilities.profile.commands).not.toContain("bash");
	expect(first.capabilities.model).toBeUndefined();
	await expect(first.capabilities.session!.newSession()).rejects.toThrow("Unsupported controlled CLI");
	await expect(first.capabilities.session!.exportHtml(join(cwd, "export.html"))).rejects.toThrow(
		"Unsupported controlled CLI",
	);
	await expect(first.capabilities.state!.readState()).rejects.toThrow("Unsupported controlled CLI");
	const events: unknown[] = [];
	const unsubscribe = first.capabilities.subscribe((event) => events.push(event));
	await first.capabilities.turn!.prompt("inspect", { source: "rpc" });
	unsubscribe();
	expect(events).toContainEqual({ type: "agent_end" });
	expect(first.capabilities.state!.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", isError: true }),
	);
	await expect(readFile(join(cwd, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
	await first.capabilities.dispose();
	expect(first.observations.snapshot().closed).toBe(true);
	const second = await open([], "shared-1");
	runtime.pauseCreation();
	await expect(open([], "unallocated", "kernel")).rejects.toThrow("CLI session creation paused");
	await second.capabilities.turn!.prompt("publish_sample", { source: "rpc" });
	expect(await readFile(join(cwd, "published"), "utf8")).toBe("committed");
	expect(approvals).toEqual(["family:sample:v1", "shared-1:file:fixed:v1"]);
	await second.capabilities.session!.setName("verified");
	expect(second.capabilities.session!.readStats()).toMatchObject({ sessionId: "shared-1", totalMessages: 4 });
	expect(second.capabilities.session!.readLastAssistantText()).toContain("published");
	const messages = second.capabilities.state!.readMessages();
	expect(JSON.stringify(messages)).toContain("published");
	expect(JSON.stringify(messages)).not.toMatch(/control-only-placeholder|host-only-value/);
	await second.capabilities.dispose();
	const latest = await open(["--continue"], "unused", "kernel");
	expect(latest.session.sessionId).toBe("shared-1");
	expect(latest.session.readName()).toBe("verified");
	expect(latest.capabilities.state!.readMessages()).toEqual(messages);
	await latest.capabilities.dispose();
	const original = await open(["--session", path], "unused", "kernel");
	expect(original.session.sessionId).toBe("family");
	expect(JSON.stringify(original.capabilities.state!.readMessages())).not.toContain("publish_sample");
	expect((await readFile(join(cwd, "effects"), "utf8")).trim().split("\n")).toHaveLength(1);
}, 30000);

it("持锁会话由进程组提供目录，同一组可同时打开两个不同族", async () => {
	const { binding, open } = await fixture();
	runtime = await startCliDurableRuntime(binding);
	const first = await open([], "family");
	await first.capabilities.turn!.prompt("first-only inspect", { source: "rpc" });
	expect(first.capabilities.state!.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", isError: true }),
	);
	await expect(readFile(join(cwd, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
	const second = await open([], "shared-1");
	await second.capabilities.turn!.prompt("second-only", { source: "rpc" });
	expect(JSON.stringify(first.capabilities.state!.readMessages())).not.toContain("second-only");
	expect(JSON.stringify(second.capabilities.state!.readMessages())).not.toContain("first-only");
}, 30000);
