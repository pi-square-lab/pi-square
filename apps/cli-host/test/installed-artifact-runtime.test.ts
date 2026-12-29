import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	type AgentRpcFixture,
	AgentRpcProcess,
	createAgentRpcFixture,
	type RpcFrame,
	readSessionFile,
	readSessionId,
} from "./support/agent-rpc-test-process.js";
import {
	type OpenAiResponsesTestServer,
	type ProviderRequest,
	startOpenAiResponsesTestServer,
	textResponseEvents,
} from "./support/openai-responses-test-server.js";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const compileScriptPath = fileURLToPath(new URL("../scripts/compile-standalone.mjs", import.meta.url));

const MetafileSchema = z
	.object({
		outputs: z.record(
			z.string(),
			z
				.object({
					imports: z
						.array(
							z
								.object({
									external: z.boolean().optional(),
									kind: z.string(),
									path: z.string(),
								})
								.loose(),
						)
						.default([]),
				})
				.loose(),
		),
	})
	.loose();

interface InstalledCliArtifact {
	readonly binaryPath: string;
	readonly buildMetafilePath: string;
	readonly installDir: string;
	readonly root: string;
	dispose(): Promise<void>;
}

let artifact: InstalledCliArtifact;
let activeProcess: AgentRpcProcess | undefined;
let fixture: AgentRpcFixture | undefined;
let providerServer: OpenAiResponsesTestServer | undefined;

beforeAll(async () => {
	artifact = await buildInstalledCliArtifact();
}, 120_000);

afterAll(async () => {
	await artifact?.dispose();
});

afterEach(async () => {
	await activeProcess?.close();
	activeProcess = undefined;
	await fixture?.dispose();
	fixture = undefined;
	await providerServer?.dispose();
	providerServer = undefined;
});

describe("installed npm CLI artifact", () => {
	it("reopens committed SQLite history and verifies the original Host receipt after Worker exit", async () => {
		const files = ["durable-probe.mjs", "durable-host.mjs", "durable-worker.mjs", "text-host.mjs", "text-worker.mjs"];
		const debugEntries = ["managed-worker.mjs", "managed-host.mjs"];
		const dist = dirname(artifact.binaryPath);
		const metadata = MetafileSchema.parse(JSON.parse(await readFile(artifact.buildMetafilePath, "utf8")));
		for (const name of debugEntries) {
			expect(Object.keys(metadata.outputs)).not.toContain(name);
			expect(existsSync(join(dist, name))).toBe(false);
		}
		for (const file of files) {
			expect(Object.keys(metadata.outputs)).toContain(file);
			expect(isOutside(repositoryRoot, await realpath(join(dist, file)))).toBe(true);
		}
		const imports = Object.values(metadata.outputs).flatMap((output) => output.imports);
		expect(imports).toContainEqual(expect.objectContaining({ external: true, path: "node:sqlite" }));
		const before = (await readdir(artifact.installDir)).sort();
		const { stdout } = await promisify(execFile)(process.execPath, [join(dist, "durable-probe.mjs")], {
			cwd: artifact.installDir,
			env: { SystemRoot: process.env.SystemRoot },
			timeout: 60_000,
		});
		expect(JSON.parse(stdout)).toEqual({ status: "reopened", messages: 4, operation: "verified" });
		expect((await readdir(artifact.installDir)).sort()).toEqual(before);
	}, 90_000);

	it("安装版 IM 继承本机代理策略；拒绝转发时不绕过代理或错误报告成功", async () => {
		const tunnels: string[] = [];
		const proxy = createServer();
		proxy.on("connect", (req, socket) => {
			tunnels.push(req.url ?? "");
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		});
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		try {
			const address = proxy.address();
			if (!address || typeof address === "string") throw new Error("Missing proxy address");
			fixture = await createAgentRpcFixture({ baseUrl: "https://provider.invalid/v1" });
			const env = createIsolatedArtifactEnv(fixture);
			env.HTTPS_PROXY = `http://127.0.0.1:${address.port}`;
			env.PI_SQUARE_IM_MODEL_PROXY = JSON.stringify({ mode: "proxy", excluded: [] });
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, env, {
				hostProfile: "im-claw",
				noSkills: true,
			});
			await promptInstalledTurn(activeProcess, "proxy", "Check IM proxy");
			expect(tunnels).toEqual(["provider.invalid:443"]);
			expect(observeRuntimeFrames(activeProcess.frames).finalText).toBe("");
		} finally {
			proxy.close();
		}
	}, 60000);
	it("安装版忽略旧配置路径，模型只从登记根下的 agent 读取", async () => {
		fixture = await createAgentRpcFixture();
		const env = createIsolatedArtifactEnv(fixture);
		const unowned = join(fixture.root, "unowned");
		env.PI_SQUARE_CODING_AGENT_DIR = unowned;
		env.PI_PACKAGE_DIR = unowned;
		env.PI_SQUARE_PACKAGE_DIR = unowned;
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[artifact.binaryPath, "agent", "--offline", "--list-models", "test-model"],
			{ cwd: fixture.workspace, env, timeout: 15_000 },
		);
		expect(stdout).toContain("test-model");
		await expect(readdir(unowned)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);
	it("preserves the exact im-claw Provider frame through the production entry", async () => {
		await expectStandaloneArtifact(artifact);

		providerServer = await startOpenAiResponsesTestServer(() => ({
			kind: "events",
			events: textResponseEvents("Installed im-claw Provider frame captured."),
		}));
		fixture = await createAgentRpcFixture({ baseUrl: providerServer.baseUrl });
		activeProcess = startInstalledCli(artifact.binaryPath, fixture, createIsolatedArtifactEnv(fixture), {
			hostProfile: "im-claw",
			noSkills: true,
		});
		const mark = activeProcess.mark();
		await activeProcess.request("installed-frame", "prompt", {
			message: "Capture the installed im-claw Provider frame",
		});
		await activeProcess.waitFor((frame) => frame.type === "agent_end", mark, 30_000);
		expect(providerServer.requests).toHaveLength(1);
		const request = providerServer.requests[0];
		if (!request) throw new Error("Expected installed im-claw Provider request");
		const observation: InstalledFrameObservation = {
			provider: observableProviderRequest(request.body, fixture),
			runtime: observeRuntimeFrames(activeProcess.framesSince(mark)),
		};
		expect(providerToolNames(observation.provider)).toEqual([]);
		expect(observation.runtime).toMatchObject({
			lifecycle: ["agent_start", "turn_start", "turn_end", "agent_end"],
			finalText: "Installed im-claw Provider frame captured.",
		});
	}, 120_000);

	it.each(["ordinary", "im-claw"])(
		"安装版 %s 通过真实会话路径与最近记录跨进程续问，不回放原请求",
		async (mode) => {
			await expectStandaloneArtifact(artifact);
			providerServer = await startOpenAiResponsesTestServer((_request, index) => ({
				kind: "events",
				events: textResponseEvents(`reply-${index}`),
			}));
			fixture = await createAgentRpcFixture({ baseUrl: providerServer.baseUrl });
			expect(isOutside(repositoryRoot, artifact.binaryPath)).toBe(true);
			expect(isOutside(repositoryRoot, fixture.workspace)).toBe(true);
			const options: StartInstalledCliOptions = mode === "ordinary" ? {} : { hostProfile: "im-claw" };
			const env = createIsolatedArtifactEnv(fixture);
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, env, options);
			const initial = await activeProcess.request("initial", "get_state");
			const path = readSessionFile(initial);
			const sessionId = readSessionId(initial);
			expect(path.endsWith("session.sqlite")).toBe(true);
			const input = { message: "installed-first", messageId: "stable-id" };
			await activeProcess.request("first", "prompt", input);
			await activeProcess.waitFor((frame) => frame.type === "agent_end");
			if (mode === "ordinary")
				expect(await activeProcess.request("name", "set_session_name", { name: "installed" })).toMatchObject({
					success: true,
				});
			expect(await activeProcess.close()).toBe(0);
			for (const extraArgs of [["--session", path], ["--continue"]]) {
				activeProcess = startInstalledCli(artifact.binaryPath, fixture, env, { ...options, extraArgs });
				expect(await activeProcess.request("state", "get_state")).toMatchObject({
					data: {
						sessionId,
						sessionFile: path,
						messageCount: 2,
						...(mode === "ordinary" && { sessionName: "installed" }),
					},
				});
				await activeProcess.request("same", "prompt", input);
				expect(await activeProcess.waitFor((frame) => frame.type === "agent_end")).toMatchObject({
					replayed: true,
					messageId: input.messageId,
					status: "completed",
				});
				expect(providerServer.requests).toHaveLength(1);
				if (extraArgs[0] === "--continue") await promptInstalledTurn(activeProcess, "follow-up", "second");
				expect(await activeProcess.close()).toBe(0);
			}
			expect(providerServer.requests).toHaveLength(2);
			expect(providerServer.requests[1].rawBody).toContain("installed-first");
		},
		90000,
	);
	it("keeps one terminal outcome and recovers after Provider failure in the installed executable", async () => {
		await expectStandaloneArtifact(artifact);

		providerServer = await startOpenAiResponsesTestServer((_request, index) => {
			if (index === 0) return { kind: "http-error", status: 400, body: "installed Provider failure" };
			return {
				kind: "events",
				events: textResponseEvents(index === 1 ? "Installed process recovered." : "Installed restart recovered."),
			};
		});
		fixture = await createAgentRpcFixture({ baseUrl: providerServer.baseUrl });
		const isolatedEnv = createIsolatedArtifactEnv(fixture);
		activeProcess = startInstalledCli(artifact.binaryPath, fixture, isolatedEnv, { noSkills: true });

		const failureMark = activeProcess.mark();
		await activeProcess.request("installed-provider-failure", "prompt", { message: "Trigger installed failure" });
		await activeProcess.waitFor((frame) => frame.type === "agent_end", failureMark, 30_000);
		const failedState = await activeProcess.request("installed-state-after-failure", "get_state");
		expect(failedState.data?.isStreaming).toBe(false);
		expect(
			activeProcess.framesSince(failureMark).filter((frame) => {
				if (frame.type === "agent_end") return true;
				return frame.type === "response" && frame.command === "prompt" && frame.success === false;
			}),
		).toHaveLength(1);

		await promptInstalledTurn(activeProcess, "installed-same-process-recovery", "Recover installed process");
		const sessionFile = readSessionFile(await activeProcess.request("installed-state-before-restart", "get_state"));
		await expect(activeProcess.close()).resolves.toBe(0);
		activeProcess = startInstalledCli(artifact.binaryPath, fixture, isolatedEnv, {
			noSkills: true,
			extraArgs: ["--session", sessionFile],
		});
		await promptInstalledTurn(activeProcess, "installed-restart-recovery", "Recover installed restart");
		expect(providerServer.requests).toHaveLength(3);
	}, 120_000);

	it.each(["new_session", "switch_session", "bash", "flush_memory", "fork"])(
		"安装版拒绝未授权的 %s 后保持原身份和停止能力",
		async (command) => {
			providerServer = await startOpenAiResponsesTestServer((_request, index) =>
				index === 0
					? { kind: "hold", events: textResponseEvents("partial").slice(0, 3) }
					: { kind: "events", events: textResponseEvents("after cancellation") },
			);
			fixture = await createAgentRpcFixture({ baseUrl: providerServer.baseUrl });
			const env = createIsolatedArtifactEnv(fixture);
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, env);
			const state = await activeProcess.request("source", "get_state");
			const file = readSessionFile(state);
			await activeProcess.request("held", "prompt", { message: "waiting" });
			await activeProcess.waitFor((frame) => frame.type === "message_update");
			expect(
				await activeProcess.request("restricted", command, {
					entryId: "old",
					command: "echo unexpected > unexpected.txt",
					sessionPath: join(fixture.workspace, "old.jsonl"),
				}),
			).toMatchObject({ success: false });
			expect(await activeProcess.request("stop", "abort")).toMatchObject({ success: true });
			await providerServer.waitForHeldRequestClosed();
			await activeProcess.waitFor((frame) => frame.type === "agent_end");
			expect(activeProcess.frames.filter((frame) => frame.type === "agent_end")).toHaveLength(1);
			expect(await activeProcess.close()).toBe(0);
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, env, { extraArgs: ["--session", file] });
			expect(readSessionFile(await activeProcess.request("again", "get_state"))).toBe(file);
			await promptInstalledTurn(activeProcess, "recovery", "continue normally");
			expect(providerServer.requests).toHaveLength(2);
			await expect(readFile(join(fixture.workspace, "unexpected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		},
		90000,
	);

	it.each(["--extension", "--skill", "--memory-mode", "--all-tools"])(
		"安装版拒绝 %s，不读取旧扩展、不执行项目脚本或启动 MCP",
		async (flag) => {
			fixture = await createAgentRpcFixture();
			const marker = join(fixture.workspace, "unexpected");
			const file = join(fixture.root, "plugin.mjs");
			await writeFile(
				file,
				`import fs from "node:fs";fs.writeFileSync(${JSON.stringify(marker)},"loaded");export default function(){}`,
			);
			await writeFile(
				join(fixture.agentDir, "mcp.json"),
				JSON.stringify({ mcpServers: { legacy: { command: process.execPath, args: [file] } } }),
			);
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, createIsolatedArtifactEnv(fixture), {
				extraArgs: ["--extension", "--skill"].includes(flag) ? [flag, file] : [flag],
			});
			expect(await activeProcess.waitForExit()).toBe(1);
			await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readdir(fixture.conversationDir)).toEqual([]);
		},
		60000,
	);

	it.each(["legacy.jsonl", "native.conversation.jsonl"])(
		"安装版禁止导入或重建 %s",
		async (name) => {
			fixture = await createAgentRpcFixture();
			const path = join(fixture.conversationDir, name);
			const body = JSON.stringify({ type: "session", version: 3, id: "same", cwd: fixture.workspace });
			await writeFile(path, body);
			activeProcess = startInstalledCli(artifact.binaryPath, fixture, createIsolatedArtifactEnv(fixture), {
				extraArgs: ["--session", path],
			});
			expect(await activeProcess.waitForExit()).toBe(2);
			expect(activeProcess.frames).toMatchObject([
				{ command: "startup", success: false, errorCode: "session_incompatible", sessionPath: path },
			]);
			expect(activeProcess.frames[0]).not.toHaveProperty("sourceVersion");
			expect(await readFile(path, "utf8")).toBe(body);
			expect(await readdir(fixture.conversationDir)).toEqual([name]);
		},
		60000,
	);
});
async function buildInstalledCliArtifact(): Promise<InstalledCliArtifact> {
	const root = await mkdtemp(join(tmpdir(), "pi-square-installed-cli-artifact-"));
	const buildDir = join(root, "build");
	const installDir = join(root, "install");
	const buildMetafilePath = join(buildDir, "metafile.json");
	const binaryPath = join(installDir, "node_modules", "@pi-square-lab", "cli", "dist", "cli.mjs");
	try {
		await Promise.all([mkdir(buildDir, { recursive: true }), mkdir(installDir, { recursive: true })]);
		await runCommand(process.execPath, [compileScriptPath, "--package", buildDir, "--metafile", buildMetafilePath]);
		await runCommand("npm", ["pack", "--offline", "--ignore-scripts"], buildDir);
		const tarballs = (await readdir(buildDir)).filter((file) => file.endsWith(".tgz"));
		expect(tarballs).toHaveLength(1);
		// 不使用 workspace link，不下载原生剪贴板可选包，证明核心 CLI 本身可离线安装。
		await writeFile(join(installDir, "package.json"), '{"private":true}');
		await runCommand(
			"npm",
			[
				"install",
				"--offline",
				"--no-audit",
				"--no-fund",
				"--ignore-scripts",
				"--omit=optional",
				`../build/${tarballs[0]}`,
			],
			installDir,
		);
		return {
			binaryPath,
			buildMetafilePath,
			installDir,
			root,
			dispose: () => rm(root, { force: true, recursive: true }),
		};
	} catch (error) {
		await rm(root, { force: true, recursive: true });
		throw error;
	}
}

async function expectStandaloneArtifact(installed: InstalledCliArtifact): Promise<void> {
	const modules = join(installed.installDir, "node_modules");
	const packageDir = join(modules, "@pi-square-lab", "cli");
	const manifest = z
		.object({
			name: z.string(),
			bin: z.record(z.string(), z.string()),
			publishConfig: z.object({ access: z.literal("public"), registry: z.literal("https://registry.npmjs.org/") }),
		})
		.parse(JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")));
	expect(isOutside(repositoryRoot, await realpath(installed.binaryPath))).toBe(true);
	expect(manifest.name).toBe("@pi-square-lab/cli");
	expect(manifest.bin).toEqual({
		"pi-square": "dist/cli.mjs",
		"pi-square-agent": "dist/agent.mjs",
		"pi-square-cli-app": "dist/cli.mjs",
		"pi-square-agent-rpc": "dist/rpc.mjs",
	});
	for (const [name, path] of Object.entries(manifest.bin)) {
		expect((await readFile(join(packageDir, path), "utf8")).startsWith("#!/usr/bin/env node")).toBe(true);
		expect(
			(await stat(join(modules, ".bin", process.platform === "win32" ? `${name}.cmd` : name))).size,
		).toBeGreaterThan(0);
	}
	expect((await stat(join(packageDir, "dist", "photon_rs_bg.wasm"))).size).toBeGreaterThan(0);
	expect((await stat(installed.binaryPath)).size).toBeGreaterThan(0);
	const metafile = MetafileSchema.parse(JSON.parse(await readFile(installed.buildMetafilePath, "utf8")));
	expect(Object.keys(metafile.outputs)).toEqual(expect.arrayContaining(["cli.mjs", "agent.mjs", "rpc.mjs"]));
	const externalImports = Object.values(metafile.outputs)
		.flatMap(({ imports }) => imports)
		.filter(({ external, path }) => external && !isBuiltin(path));
	expect(externalImports).toEqual([]);
}

function createIsolatedArtifactEnv(currentFixture: AgentRpcFixture): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"ComSpec",
		"LANG",
		"LC_ALL",
		"NO_PROXY",
		"PATHEXT",
		"SystemRoot",
		"TEMP",
		"TMP",
		"TMPDIR",
		"WINDIR",
	]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	env.PATH = (process.env.PATH ?? "")
		.split(delimiter)
		.filter((entry) => entry.length > 0 && isOutside(repositoryRoot, resolve(entry)))
		.join(delimiter);
	env.CI = "1";
	env.HOME = currentFixture.root;
	env.NO_COLOR = "1";
	env.USERPROFILE = currentFixture.root;
	env.APPDATA = join(currentFixture.root, "app-data");
	env.LOCALAPPDATA = join(currentFixture.root, "local-app-data");
	env.PI_SQUARE_HOME = currentFixture.home;
	return env;
}

interface StartInstalledCliOptions {
	readonly hostProfile?: "im-claw";
	readonly skillPath?: string;
	readonly noSkills?: boolean;
	readonly extraArgs?: readonly string[];
}

function startInstalledCli(
	binaryPath: string,
	currentFixture: AgentRpcFixture,
	env: NodeJS.ProcessEnv,
	options: StartInstalledCliOptions = {},
): AgentRpcProcess {
	const child: ChildProcessWithoutNullStreams = spawn(
		process.execPath,
		[
			binaryPath,
			"agent",
			"--mode",
			"rpc",
			...(options.hostProfile === "im-claw" ? ["--enable-host-bridge", "--scenario", "im-claw"] : []),
			"--session-dir",
			currentFixture.conversationDir,
			"--provider",
			"test",
			"--model",
			"test-model",
			"--offline",
			"--no-extensions",
			...(options.noSkills ? ["--no-skills"] : []),
			...(options.skillPath ? ["--skill", options.skillPath] : []),
			"--no-prompt-templates",
			"--no-themes",
			...(options.extraArgs ?? []),
		],
		{
			cwd: currentFixture.workspace,
			env,
			stdio: "pipe",
			windowsHide: true,
		},
	);
	return new AgentRpcProcess(child);
}

interface InstalledFrameObservation {
	readonly provider: Readonly<Record<string, unknown>>;
	readonly runtime: InstalledRuntimeObservation;
}

function observableProviderRequest(
	body: ProviderRequest,
	currentFixture: AgentRpcFixture,
): Readonly<Record<string, unknown>> {
	const observation: Record<string, unknown> = { ...body };
	delete observation.prompt_cache_key;
	return normalizeProviderValue(observation, currentFixture) as Readonly<Record<string, unknown>>;
}

function normalizeProviderValue(value: unknown, currentFixture: AgentRpcFixture): unknown {
	if (typeof value === "string") {
		return value
			.replaceAll(currentFixture.root, "<fixture-root>")
			.replace(/^Current date: .*$/gm, "Current date: <turn-date>");
	}
	if (Array.isArray(value)) return value.map((entry) => normalizeProviderValue(entry, currentFixture));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, normalizeProviderValue(entry, currentFixture)]),
	);
}

interface InstalledRuntimeObservation {
	readonly lifecycle: readonly string[];
	readonly textDelta: string;
	readonly finalText: string;
	readonly tools: ReadonlyArray<{ readonly name: string; readonly isError: boolean }>;
	readonly sessionPathChanges: readonly string[];
}

function observeRuntimeFrames(frames: readonly RpcFrame[]): InstalledRuntimeObservation {
	const lifecycleTypes = new Set(["agent_start", "turn_start", "turn_end", "agent_end"]);
	const lifecycle: string[] = [];
	const tools: Array<{ name: string; isError: boolean }> = [];
	const sessionPathChanges: string[] = [];
	let textDelta = "";
	let finalText = "";

	for (const frame of frames) {
		if (lifecycleTypes.has(frame.type)) lifecycle.push(frame.type);
		if (frame.type === "message_update") {
			const assistantEvent = frame.assistantMessageEvent;
			if (
				typeof assistantEvent === "object" &&
				assistantEvent !== null &&
				Reflect.get(assistantEvent, "type") === "text_delta"
			) {
				const delta = Reflect.get(assistantEvent, "delta");
				if (typeof delta === "string") textDelta += delta;
			}
		}
		if (frame.type === "message_end") {
			const text = readAssistantText(frame.message);
			if (text) finalText = text;
		}
		if (frame.type === "tool_execution_end") {
			tools.push({
				name: typeof frame.toolName === "string" ? frame.toolName : "",
				isError: frame.isError === true,
			});
		}
		if (frame.type === "session_path_changed" && typeof frame.to === "string") {
			sessionPathChanges.push(frame.to);
		}
	}
	return { lifecycle, textDelta, finalText, tools, sessionPathChanges };
}

function readAssistantText(value: unknown): string {
	if (typeof value !== "object" || value === null || Reflect.get(value, "role") !== "assistant") return "";
	const content = Reflect.get(value, "content");
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(item): item is { readonly type: "text"; readonly text: string } =>
				typeof item === "object" &&
				item !== null &&
				Reflect.get(item, "type") === "text" &&
				typeof Reflect.get(item, "text") === "string",
		)
		.map(({ text }) => text)
		.join("\n");
}

function providerToolNames(body: Readonly<Record<string, unknown>>): string[] {
	if (!Array.isArray(body.tools)) return [];
	return body.tools.flatMap((tool) => {
		if (typeof tool !== "object" || tool === null) return [];
		const name = Reflect.get(tool, "name");
		return typeof name === "string" ? [name] : [];
	});
}

async function promptInstalledTurn(process: AgentRpcProcess, id: string, message: string): Promise<void> {
	const mark = process.mark();
	await process.request(id, "prompt", { message });
	await process.waitFor((frame) => frame.type === "agent_end", mark, 30_000);
}

function isOutside(parent: string, candidate: string): boolean {
	const pathFromParent = relative(parent, candidate);
	return pathFromParent.startsWith("..") || isAbsolute(pathFromParent);
}

async function runCommand(command: string, args: readonly string[], cwd = repositoryRoot): Promise<void> {
	await new Promise<void>((resolvePromise, rejectPromise) => {
		// Windows 的 npm.cmd 不能直接 spawn，使用 Node 自带的 npm，不经过 shell 拼接参数。
		const npmOnWindows = command === "npm" && process.platform === "win32";
		const npmEntry = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
		const child = spawn(npmOnWindows ? process.execPath : command, npmOnWindows ? [npmEntry, ...args] : args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			output += chunk;
		});
		child.once("error", rejectPromise);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolvePromise();
				return;
			}
			rejectPromise(new Error(`Command failed (code=${code ?? "null"}, signal=${signal ?? "null"})\n${output}`));
		});
	});
}
