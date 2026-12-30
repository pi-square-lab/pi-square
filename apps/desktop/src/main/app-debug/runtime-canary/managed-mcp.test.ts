import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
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
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_MCP_RESULT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_RESTART_PROMPT,
} from "./contracts.js";
import { startRuntimeCanaryProvider } from "./provider.js";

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

it("discovers the Canary project MCP, authorizes one echo and reopens without repeating it", async () => {
	const provider = await startRuntimeCanaryProvider(await mkdtemp(join(entries, "canary-mcp-")));
	onTestFinished(() => provider.close());
	const { workspace: cwd, providerBaseUrl, requestLogPath, modelKey } = provider.fixture;
	state.endpoint = `${providerBaseUrl}/mcp`;
	state.config.projects.push({ path: cwd });
	const directory = codingAgentSessionShardPath(cwd);
	await mkdir(directory, { recursive: true });
	const window = { isDestroyed: () => false } as BrowserWindow;
	const open = async (sessionPath?: string) => {
		const mcp = await chooseCoexistMcp(window, cwd, !!sessionPath);
		if (!mcp) throw new Error("Missing project MCP grant");
		expect(mcp.provision).toBe(!sessionPath);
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
			desktopText: {
				verify() {
					lease.signal.throwIfAborted();
					verifyCoexistMcp(cwd, mcp);
				},
				mcp,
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
			send: (messageId: string, text = RUNTIME_CANARY_MCP_PROMPT) =>
				service.promptInteractiveSession(
					session.sessionId,
					parsePromptRequest({
						messageId,
						text,
						modelKey,
						streamingBehavior: "followUp",
					}),
				),
		};
	};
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
