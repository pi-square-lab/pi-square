import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import { loadSkillsFromDir } from "@pi-square/coding-agent/resources";
import { createNodeResourceAccess } from "@pi-square/runtime-node/host";
import type { BrowserWindow } from "electron";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { chooseCoexistMcp, verifyCoexistMcp } from "../../agent-runtime/coexist-mcp.js";
import { DesktopRuntimeHost } from "../../agent-runtime/desktop-runtime-host.js";
import { entries } from "../../agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../../agent-runtime/managed-project.js";
import { DesktopConversationService } from "../../conversations/desktop-conversation-service.js";
import { parsePromptRequest } from "../../conversations/prompt-request-schema.js";
import { getDesktopSandboxAuthorizationBroker } from "../../conversations/sandbox-authorization-broker.js";
import { getDesktopUserQuestionBroker } from "../../conversations/user-question-broker.js";
import { createConversationDebugDefinitions } from "../conversation/definitions.js";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_MCP_RESULT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_QUESTION,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SKILL_MARKER,
} from "./contracts.js";
import { canaryEvidence } from "./evidence.js";
import { startRuntimeCanaryProvider } from "./provider.js";
import {
	runRuntimeCanaryConversation,
	runRuntimeCanaryProject,
	runRuntimeCanaryRestartedConversation,
} from "./runner.js";
import { verifyCanarySkillTurn } from "./skill-turn.js";

const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "canary-mcp-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", path.join(home, "agent"));
	return {
		home,
		endpoint: "",
		config: {
			projects: [] as { path: string }[],
			archivedProjects: [],
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			experimental: { agentSkills: false },
		},
	};
});

vi.mock("electron", () => ({
	app: { getPath: () => state.home, getAppPath: () => state.home, getVersion: () => "1.0.0" },
	BrowserWindow: { getAllWindows: () => [] },
	dialog: {
		showMessageBox: async (
			_window: BrowserWindow,
			{ message, buttons, checkboxLabel }: { message: string; buttons: string[]; checkboxLabel?: string },
		) => {
			const selected = message === "runtime.mcpServer" ? `runtime · ${state.endpoint}` : "canary_echo";
			expect(buttons).toEqual([selected, "runtime.cancelManagedProject"]);
			return { response: 0, checkboxChecked: checkboxLabel === "runtime.mcpProvision" };
		},
	},
}));
vi.mock("../../ipc/fs.js", () => ({
	allowProjectRoot: (path: string) => expect(path).toBe(state.config.projects[0].path),
	readDesktopConfig: async () => state.config,
}));
vi.mock("../../config/desktop-config-store.js", async (load) => ({
	...(await load<object>()),
	readConfigSync: () => state.config,
	readDesktopConfig: async () => state.config,
}));
vi.mock("../../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../i18n/index.js", () => ({
	mainT: (key: string, fields?: object) => (fields ? `${key} ${JSON.stringify(fields)}` : key),
	getAppLanguage: () => "en",
}));
vi.mock("../../app-monitor/app-monitor-service.js", () => ({
	monitorRuntimeSession: vi.fn(),
	stopMonitoringRuntimeSession: vi.fn(),
}));
vi.mock("../../sandbox/capability.js", () => ({
	assertSandboxAvailableForMode: async (mode: string) => {
		expect(mode).toBe("sandbox");
	},
}));
vi.mock("../../notifications/index.js", () => ({ recordSessionAttention: vi.fn() }));
vi.mock("@pi-square/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));

afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(state.home, { recursive: true, force: true, maxRetries: 3 });
});

it("rejects forwarded credentials, browser origins and invalid MCP calls before execution", async () => {
	const provider = await startRuntimeCanaryProvider(await mkdtemp(join(entries, "canary-mcp-")));
	onTestFinished(() => provider.close());
	const url = `${provider.fixture.providerBaseUrl}/mcp`;
	const params = { name: "canary_echo", arguments: { value: "restart" } };
	const call = (input: unknown, headers?: HeadersInit) =>
		fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: input }),
		});
	expect((await call(params, { authorization: "synthetic" })).status).toBe(403);
	expect((await call(params, { origin: provider.fixture.providerBaseUrl })).status).toBe(403);
	expect((await call({ ...params, name: "other" })).status).toBe(400);
	expect((await call({ ...params, arguments: { value: 1 } })).status).toBe(400);
	expect(provider.mcpCalls).toBe(0);
	await expect(readFile(provider.fixture.requestLogPath)).rejects.toMatchObject({ code: "ENOENT" });
});

async function projectFixture() {
	const provider = await startRuntimeCanaryProvider(await mkdtemp(join(entries, "canary-mcp-")));
	onTestFinished(() => provider.close());
	const { workspace: cwd, providerBaseUrl, requestLogPath, modelKey } = provider.fixture;
	state.endpoint = `${providerBaseUrl}/mcp`;
	state.config.projects = [{ path: cwd }];
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	return { provider, cwd, providerBaseUrl, requestLogPath, modelKey, directory };
}

async function openProject(
	fixture: Awaited<ReturnType<typeof projectFixture>>,
	kind: "mcp" | "context",
	sessionPath?: string,
) {
	const { cwd, providerBaseUrl, modelKey, directory } = fixture;
	const window = { isDestroyed: () => false } as BrowserWindow;
	const mcp = kind === "mcp" ? await chooseCoexistMcp(window, cwd, !!sessionPath) : undefined;
	if (kind === "mcp") expect(mcp?.provision).toBe(!sessionPath);
	const lease = new AbortController();
	const durable = createManagedDesktopProject({
		entries,
		directory,
		model: {
			provider: RUNTIME_CANARY_MODEL_PROVIDER,
			id: RUNTIME_CANARY_MODEL_ID,
			api: "openai-responses",
			baseUrl: providerBaseUrl,
			name: "Desktop Process Canary Model",
			input: ["text"],
			reasoning: false,
			contextWindow: 8000,
			maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		scope: { family: "canary", subject: "isolated", revision: "v1", cwd, agentId: "coding-agent" },
		leases: new Map([["canary", lease.signal]]),
		interactiveTextFamilies: new Set(["canary"]),
		interactiveSkills:
			kind === "context"
				? async (_, name, signal) => {
						if (name !== "runtime-canary") return [];
						const result = await loadSkillsFromDir({
							resourceAccess: createNodeResourceAccess(),
							dir: join(cwd, CONFIG_DIR_NAME, "skills"),
							source: "project",
							signal,
						});
						return result.skills;
					}
				: undefined,
		desktopText: {
			verify() {
				lease.signal.throwIfAborted();
				if (mcp) verifyCoexistMcp(cwd, mcp);
			},
			...(kind === "context" ? { projectFamilies: true as const, productContext: {} } : { mcp }),
			confirmCancellation: async () => false,
		},
		executionMode: "sandbox",
		useProxy: false,
		resolveCredential: async () => "runtime-canary-key",
	});
	const runtime = new DesktopRuntimeHost({
		durable,
		decoratePromptRequest: async (_, input) => input,
		sessionBackend: {
			async createAssembly() {
				throw new Error("Unexpected execution fallback");
			},
		},
	});
	onTestFinished(() => runtime.close());
	const service = new DesktopConversationService(runtime);
	const session = await service.createSession(
		{ cwd, scenario: "project", executionMode: "sandbox", sessionPath },
		"conversation",
		"interactive",
	);
	return {
		...session,
		runtime,
		service,
		send: (messageId: string, text = RUNTIME_CANARY_MCP_PROMPT, skills?: string[]) =>
			service.promptInteractiveSession(
				session.sessionId,
				parsePromptRequest({
					messageId,
					text,
					modelKey,
					streamingBehavior: "followUp",
				}),
				cwd,
				skills,
			),
	};
}

function debug(home: string, project: Awaited<ReturnType<typeof openProject>>, scope: string) {
	const definitions = [
		...createConversationDebugDefinitions(project.service),
		canaryEvidence(home, project.service, project.runtime, [`--pi-square-managed-${scope}`]),
	];
	return async (name: string, input: unknown) => {
		const definition = definitions.find((item) => item.id === name)!;
		return definition.run(definition.validateInput(input), { source: "local-server" });
	};
}

it("联合验收等待窗口签发首轮，在独立项目代核验 Skill 和提问中止，再恢复原 MCP 会话", async () => {
	const fixture = await projectFixture();
	const { cwd, modelKey, requestLogPath, provider } = fixture;
	const { piSquareHome } = provider.fixture;
	const first = await openProject(fixture, "mcp");
	const invoke = debug(piSquareHome, first, "knowledge");
	await expect(
		invoke("conversation.create", { cwd, prompt: RUNTIME_CANARY_FIRST_PROMPT, modelKey }),
	).rejects.toThrow();
	await first.send("first", RUNTIME_CANARY_FIRST_PROMPT);
	const conversation = await runRuntimeCanaryConversation(invoke, { cwd, modelKey });
	expect(conversation.sessionId).toBe(first.sessionId);
	await first.runtime.close();
	const project = await openProject(fixture, "context");
	const projectDebug = debug(piSquareHome, project, "project");
	const name = "runtime-canary";
	await project.send("skill", `${RUNTIME_CANARY_FIRST_PROMPT} @skill:${name}`, [name]);
	const log = await readFile(requestLogPath, "utf8");
	await expect(
		debug(piSquareHome, project, "knowledge")("runtime-canary.evidence", { kind: "skill" }),
	).rejects.toThrow();
	await expect(runRuntimeCanaryProject(projectDebug, { cwd, modelKey }, log.split("\n")[0])).rejects.toThrow();
	const interactive = await runRuntimeCanaryProject(projectDebug, { cwd, modelKey }, log);
	expect(interactive.sessionId).toBe(project.sessionId);
	expect(interactive.sessionId).not.toBe(first.sessionId);
	expect(interactive.questionOperationId).not.toBe(interactive.pendingQuestionOperationId);
	const broker = getDesktopUserQuestionBroker();
	const pending = broker.listPendingQuestions();
	expect(pending).toMatchObject([
		{ sessionId: project.sessionId, questions: [{ question: RUNTIME_CANARY_QUESTION }] },
	]);
	const operation = { operationId: interactive.pendingQuestionOperationId };
	await expect(projectDebug("conversation.wait", operation)).resolves.toMatchObject({
		...operation,
		status: "input_required",
		sessionId: project.sessionId,
		interaction: { id: pending[0].requestId },
	});
	await project.runtime.close();
	expect(broker.listPendingQuestions()).toEqual([]);
	expect(broker.answer(pending[0].requestId, { cancelled: true, answers: [] })).toBe(false);
	onTestFinished(getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "allow_once"));
	const next = await openProject(fixture, "mcp", first.sessionPath);
	await next.runtime.disposeSession(next.sessionId);
	const nextDebug = debug(piSquareHome, next, "knowledge");
	await expect(nextDebug("conversation.wait", operation)).rejects.toMatchObject({ code: "DEBUG_OPERATION_NOT_FOUND" });
	const resumed = await runRuntimeCanaryRestartedConversation(nextDebug, {
		cwd,
		modelKey,
		...conversation,
	});
	expect(resumed.sessionPath).toBe(first.sessionPath);
	expect(provider.mcpCalls).toBe(1);
	verifyCanarySkillTurn(cwd, await readFile(requestLogPath, "utf8"));
}, 45000);

it("only the selected project Skill reaches its turn; a real pending question can be aborted and reopened", async () => {
	const fixture = await projectFixture();
	const first = await openProject(fixture, "context");
	const name = "runtime-canary";
	const prompt = `${RUNTIME_CANARY_FIRST_PROMPT} @skill:${name}`;
	await expect(
		first.service.promptInteractiveSession(
			first.sessionId,
			{
				messageId: "external",
				text: prompt,
				promptRef: { kind: "skill", name },
			},
			fixture.cwd,
		),
	).rejects.toThrow("managedSkillRejected");
	await expect(readFile(fixture.requestLogPath)).rejects.toMatchObject({ code: "ENOENT" });
	expect((await first.send("skill", prompt, [name])).status).toBe("completed");
	const requests = async () => (await readFile(fixture.requestLogPath, "utf8")).trim().split("\n");
	const [initial] = await requests();
	expect(initial).toContain(RUNTIME_CANARY_SKILL_MARKER);
	const wire = z.object({ input: z.array(z.unknown()) }).parse(JSON.parse(initial));
	const verify = (log: string) => verifyCanarySkillTurn(fixture.cwd, log);
	verify(initial);
	const [system, material, user] = wire.input;
	for (const input of [
		[system, user],
		[system, user, material],
		[system, material, material],
		[system, material, { role: "user", content: [{ type: "input_text", text: RUNTIME_CANARY_SKILL_MARKER }] }],
	]) {
		expect(() => verify(JSON.stringify({ model: RUNTIME_CANARY_MODEL_ID, input }))).toThrow();
	}
	expect(() => verify([initial, initial].join("\n"))).toThrow();
	expect(() => verifyCanarySkillTurn(join(fixture.cwd, "another"), initial)).toThrow();
	expect(JSON.stringify(first.runtime.getMessages(first.sessionId))).not.toContain(RUNTIME_CANARY_SKILL_MARKER);
	const broker = getDesktopUserQuestionBroker();
	onTestFinished(
		broker.setInteractiveHandler(
			(_, signal) =>
				new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true });
				}),
		),
	);
	const pending = first.send("question", RUNTIME_CANARY_QUESTION_PROMPT);
	await expect
		.poll(() => broker.listPendingQuestions(), { timeout: 5000 })
		.toMatchObject([{ sessionId: first.sessionId, questions: [{ question: RUNTIME_CANARY_QUESTION }] }]);
	const id = broker.listPendingQuestions()[0].requestId;
	await first.runtime.abort(first.sessionId);
	await expect(pending).resolves.toMatchObject({ status: "cancelled" });
	await expect.poll(() => broker.listPendingQuestions()).toEqual([]);
	expect(broker.answer(id, { cancelled: true, answers: [] })).toBe(false);
	await first.runtime.close();
	const next = await openProject(fixture, "context", first.sessionPath);
	expect(next.sessionId).toBe(first.sessionId);
	expect((await next.send("restart", RUNTIME_CANARY_RESTART_PROMPT)).status).toBe("completed");
	expect(next.runtime.getMessages(next.sessionId).at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "DESKTOP_PROCESS_CANARY_RESTARTED" }],
	});
	const log = await requests();
	expect(log).toHaveLength(3);
	verify(log.join("\n"));
	expect(log.slice(1).join("\n")).not.toContain(RUNTIME_CANARY_SKILL_MARKER);
}, 30000);

it("discovers the Canary project MCP, authorizes one echo and reopens without repeating it", async () => {
	const fixture = await projectFixture();
	const { provider, requestLogPath } = fixture;
	const open = (sessionPath?: string) => openProject(fixture, "mcp", sessionPath);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			approvals.push(request.message);
			return approvals.length === 1 &&
				request.message.includes(state.endpoint) &&
				request.message.includes("restart") &&
				request.message.includes("mcp_runtime_canary_echo")
				? "allow_once"
				: "deny";
		}),
	);
	const initial = await open();
	expect((await initial.send("first", RUNTIME_CANARY_FIRST_PROMPT)).status).toBe("completed");
	await initial.runtime.close();
	const first = await open(initial.sessionPath);
	expect(first.sessionId).toBe(initial.sessionId);
	expect((await first.send("restart", RUNTIME_CANARY_RESTART_PROMPT)).status).toBe("completed");
	expect(first.runtime.getMessages(first.sessionId).at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "DESKTOP_PROCESS_CANARY_RESTARTED" }],
	});
	expect(approvals).toHaveLength(0);
	expect(provider.mcpCalls).toBe(0);
	const result = await first.send("echo-1");
	expect(result.status).toBe("completed");
	expect(approvals).toHaveLength(1);
	expect(provider.mcpCalls).toBe(1);
	const log = await readFile(requestLogPath, "utf8");
	const requests = log.trim().split("\n");
	expect(requests).toHaveLength(4);
	const final = z.object({ input: z.array(z.unknown()) }).parse(JSON.parse(requests[3]));
	const [call, receipt] = final.input.slice(-2);
	const { call_id } = z.object({ call_id: z.string().min(1) }).parse(call);
	expect(call).toMatchObject({
		type: "function_call",
		name: "mcp_runtime_canary_echo",
		arguments: '{"value":"restart"}',
	});
	expect(receipt).toMatchObject({
		type: "function_call_output",
		call_id,
		output: RUNTIME_CANARY_MCP_RESULT,
	});
	await first.runtime.close();
	const next = await open(first.sessionPath);
	expect(next.sessionId).toBe(first.sessionId);
	expect((await next.send("echo-1")).turnId).toBe(result.turnId);
	expect(next.runtime.getMessages(next.sessionId).at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "DESKTOP_PROCESS_CANARY_MCP" }],
	});
	expect(await readFile(requestLogPath, "utf8")).toBe(log);
	expect(approvals).toHaveLength(1);
	expect(provider.mcpCalls).toBe(1);
	await next.send("echo-2");
	expect(approvals).toHaveLength(2);
	expect(provider.mcpCalls).toBe(1);
	expect(next.runtime.getMessages(next.sessionId).at(-2)).toMatchObject({ role: "toolResult", isError: true });
	expect(next.runtime.getMessages(next.sessionId).at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "Desktop Process Canary" }],
	});
}, 30000);
