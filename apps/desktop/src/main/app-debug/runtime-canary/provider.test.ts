import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPiSquareHomePath, readStorageHomeId } from "@pi-square/action-rpc";
import { completeSimple } from "@pi-square/ai";
import { AuthStorage, createCodingAgentModelRuntime } from "@pi-square/coding-agent/host-services";
import { nodeSyncTextFileSource } from "@pi-square/runtime-node/host";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_KNOWLEDGE_COMPLETE,
	RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_MCP_RESULT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
	RUNTIME_CANARY_SKILL_MARKER,
} from "./contracts.js";
import { type RuntimeCanaryProvider, startRuntimeCanaryProvider } from "./provider.js";

describe("Runtime Canary Provider", () => {
	let provider: RuntimeCanaryProvider | undefined;
	let rootDir: string | undefined;

	afterEach(async () => {
		await provider?.close();
		if (rootDir) await rm(rootDir, { recursive: true, force: true });
	});

	it("只允许全新夹具登记产品根，拒绝覆盖无主目录或另一轮夹具", async () => {
		rootDir = await mkdtemp(join(await realpath(tmpdir()), "pi-square-runtime-canary-provider-"));
		const home = join(rootDir, "home");
		await mkdir(home);
		const marker = join(home, "desktop-config.json");
		await writeFile(marker, "unchanged");
		const start = async () => {
			const current = await startRuntimeCanaryProvider(rootDir!);
			await current.close();
		};
		await expect(start()).rejects.toThrow();
		expect(await readFile(marker, "utf8")).toBe("unchanged");
		expect(existsSync(join(home, "agent"))).toBe(false);
		await rm(marker);
		provider = await startRuntimeCanaryProvider(rootDir);
		const id = readStorageHomeId(home);
		expect(getPiSquareHomePath({ env: { PI_SQUARE_HOME: home } })).toBe(provider.fixture.piSquareHome);
		const original = await readFile(marker, "utf8");
		await expect(start()).rejects.toThrow();
		expect(await readFile(marker, "utf8")).toBe(original);
		expect(readStorageHomeId(home)).toBe(id);
	});

	it("completes the first turn through the runtime-resolved local Responses endpoint", async () => {
		rootDir = await mkdtemp(join(await realpath(tmpdir()), "pi-square-runtime-canary-provider-"));
		provider = await startRuntimeCanaryProvider(rootDir);
		const models = createCodingAgentModelRuntime(AuthStorage.inMemory(), {
			builtInModels: [],
			modelsJsonPath: join(provider.fixture.agentDir, "models.json"),
			configFileSource: nodeSyncTextFileSource,
		});
		const model = models.find(RUNTIME_CANARY_MODEL_PROVIDER, RUNTIME_CANARY_MODEL_ID);
		if (!model) throw new Error("Missing Runtime Canary model");
		expect(new URL(model.baseUrl).origin).toBe(provider.fixture.providerBaseUrl);
		const reply = await completeSimple(
			model,
			{ messages: [{ role: "user", content: RUNTIME_CANARY_FIRST_PROMPT, timestamp: Date.now() }] },
			{ apiKey: "runtime-canary-key", maxRetries: 0 },
		);
		expect(reply.stopReason, reply.errorMessage).toBe("stop");
		expect(reply.content).toMatchObject([{ type: "text", text: "DESKTOP_PROCESS_CANARY_FIRST" }]);
	});

	it("loads a deferred MCP tool before calling it and only completes on the paired echo result", async () => {
		rootDir = await mkdtemp(join(await realpath(tmpdir()), "pi-square-runtime-canary-provider-"));
		provider = await startRuntimeCanaryProvider(rootDir);
		const url = provider.fixture.providerBaseUrl;
		const prompt = { role: "user", content: [{ type: "input_text", text: RUNTIME_CANARY_MCP_PROMPT }] };
		const echo = "mcp_runtime_canary_echo";
		const listed = ["tool_search", echo];
		const search = readCall(await requestProviderInput(url, [prompt], ["tool_search"]));
		expect(search.name).toBe("tool_search");
		expect(JSON.parse(search.arguments)).toEqual({ query: `select:${echo}` });
		const loaded = {
			type: "function_call_output",
			call_id: search.call_id,
			output: `Loaded 1 tool(s), callable from your next step:\n- ${echo}: Runtime Canary MCP echo tool`,
		};
		const history = [prompt, search, loaded];
		const call = readCall(await requestProviderInput(url, history, listed));
		expect(call.name).toBe(echo);
		expect(JSON.parse(call.arguments)).toEqual({ value: "restart" });
		expect(call.id).not.toBe(search.id);
		expect(call.call_id).not.toBe(search.call_id);
		const result = { type: "function_call_output", call_id: call.call_id, output: RUNTIME_CANARY_MCP_RESULT };
		expect(await requestProviderInput(url, [...history, call, result], listed)).toContain(
			"DESKTOP_PROCESS_CANARY_MCP",
		);
		expect(readCall(await requestProviderInput(url, [prompt], listed)).name).toBe(echo);
		expect(await requestProviderInput(url, [prompt], [])).not.toContain("function_call");
		expect(await requestProviderInput(url, history, ["tool_search"])).not.toContain("function_call");
		for (const input of [
			[prompt, search, { ...loaded, call_id: "other" }],
			[prompt, { ...search, arguments: '{"query":"select:other"}' }, loaded],
			[prompt, search, { ...loaded, output: `Not in the deferred list: ${echo}` }],
			[prompt, call, { ...result, output: `${echo} was not loaded, so this call did not run. It is loaded now:` }],
			[prompt, call, { ...result, call_id: "other" }],
			[{ ...prompt, role: "assistant" }, search, loaded],
			[{ ...prompt, content: [{ type: "input_text", text: RUNTIME_CANARY_MCP_RESULT }] }],
		]) {
			const reply = await requestProviderInput(url, input, listed);
			expect(reply).not.toContain("function_call");
			expect(reply).not.toContain("DESKTOP_PROCESS_CANARY_MCP");
		}
	});

	it("seeds isolated Desktop state and serves text and question responses", async () => {
		rootDir = await mkdtemp(join(await realpath(tmpdir()), "pi-square-runtime-canary-provider-"));
		provider = await startRuntimeCanaryProvider(rootDir);

		expect(readStorageHomeId(provider.fixture.piSquareHome)).toMatch(/^[a-f0-9-]{36}$/);
		expect(existsSync(join(provider.fixture.agentDir, "models.json"))).toBe(true);
		expect(existsSync(join(provider.fixture.agentDir, "auth.json"))).toBe(false);
		expect(existsSync(join(provider.fixture.agentDir, "mcp.json"))).toBe(false);
		expect(existsSync(join(rootDir, "runtime-canary-mcp.mjs"))).toBe(false);
		expect(JSON.parse(await readFile(join(provider.fixture.workspace, ".pi-square", "mcp.json"), "utf8"))).toEqual({
			mcpServers: { runtime: { type: "http", url: `${provider.fixture.providerBaseUrl}/mcp` } },
		});
		expect(existsSync(join(provider.fixture.agentDir, "skills", "runtime-canary"))).toBe(false);
		const skill = await readFile(
			join(provider.fixture.workspace, ".pi-square", "skills", "runtime-canary", "SKILL.md"),
			"utf8",
		);
		const [, header, body] = skill.split("---");
		expect(header).not.toContain(RUNTIME_CANARY_SKILL_MARKER);
		expect(body).toContain(RUNTIME_CANARY_SKILL_MARKER);
		expect(
			provider.fixture.batchSourceDirectories.every((directory) => existsSync(join(directory, "input.txt"))),
		).toBe(true);
		expect(
			await readFile(join(provider.fixture.knowledgeRoot, "raws", RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH), "utf8"),
		).toBe("Runtime Canary Knowledge Source");
		const desktopConfig = JSON.parse(
			await readFile(join(provider.fixture.piSquareHome, "desktop-config.json"), "utf8"),
		) as {
			projects: Array<{ path: string }>;
			knowledgeBase: { enabled: boolean; pollIntervalMinutes: number; processingModelKey: string };
		};
		expect(desktopConfig.projects).toEqual([{ path: provider.fixture.workspace, name: "Runtime Canary" }]);
		expect.soft(desktopConfig).toMatchObject({
			defaultExecutionMode: "sandbox",
			defaultAgentMode: "work",
			knowledgeBase: { processingModelReasoningLevel: "off" },
		});
		expect(desktopConfig.knowledgeBase).toMatchObject({
			enabled: true,
			pollIntervalMinutes: 0,
			processingModelKey: "runtime-canary/runtime-canary-model",
		});

		const textResponse = await requestProvider(provider.fixture.providerBaseUrl, "first turn");
		expect(textResponse).toContain("Desktop Process Canary");

		const questionResponse = await requestProvider(provider.fixture.providerBaseUrl, RUNTIME_CANARY_QUESTION_PROMPT);
		expect(questionResponse).toContain('"name":"ask_user_question"');
		expect(questionResponse).toContain("Should the Desktop process canary continue?");
		const questionAfterMcpResponse = await requestProvider(
			provider.fixture.providerBaseUrl,
			`${RUNTIME_CANARY_MCP_PROMPT}\n${RUNTIME_CANARY_QUESTION_PROMPT}`,
		);
		expect(questionAfterMcpResponse).toContain('"name":"ask_user_question"');
		const restartedAfterQuestionResponse = await requestProviderInput(provider.fixture.providerBaseUrl, [
			{ role: "user", content: [{ type: "input_text", text: RUNTIME_CANARY_QUESTION_PROMPT }] },
			{ role: "user", content: [{ type: "input_text", text: RUNTIME_CANARY_RESTART_PROMPT }] },
		]);
		expect(restartedAfterQuestionResponse).toContain("DESKTOP_PROCESS_CANARY_RESTARTED");
		expect(restartedAfterQuestionResponse).not.toContain('"name":"ask_user_question"');
		const sourcePrompt = {
			role: "user",
			content: [{ type: "input_text", text: `Process ${RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH}` }],
		};
		const read = readCall(await requestProviderInput(provider.fixture.providerBaseUrl, [sourcePrompt]));
		expect(read.name).toBe("kb_read_source");
		expect(JSON.parse(read.arguments).path).toBe(
			join(provider.fixture.knowledgeRoot, "raws", RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH),
		);
		const output = {
			type: "function_call_output",
			call_id: read.call_id,
			output: "1:Runtime Canary Knowledge Source",
		};
		for (const invalid of [
			{ ...output, call_id: "unrelated" },
			{ ...output, output: "failed" },
		]) {
			expect(
				await requestProviderInput(provider.fixture.providerBaseUrl, [sourcePrompt, read, invalid]),
			).not.toContain("function_call");
		}
		const knowledgeWriteResponse = await requestProviderInput(provider.fixture.providerBaseUrl, [
			sourcePrompt,
			read,
			output,
		]);
		expect(knowledgeWriteResponse).toContain('"name":"kb_write_page"');
		expect(knowledgeWriteResponse).toContain(provider.fixture.knowledgeSourceHash);
		const knowledgeTodoResponse = await requestProviderInput(provider.fixture.providerBaseUrl, [
			{
				role: "user",
				content: [{ type: "input_text", text: `Process ${RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH}` }],
			},
			{ type: "function_call_output", call_id: "write", output: "kb_write_page create ok" },
		]);
		expect(knowledgeTodoResponse).toContain('"name":"todo"');
		expect(readCall(knowledgeTodoResponse).id).not.toBe(readCall(knowledgeWriteResponse).id);
		expect(readCall(knowledgeTodoResponse).call_id).not.toBe(readCall(knowledgeWriteResponse).call_id);
		const knowledgeCompleteResponse = await requestProviderInput(provider.fixture.providerBaseUrl, [
			{
				role: "user",
				content: [{ type: "input_text", text: `Process ${RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH}` }],
			},
			{ type: "function_call_output", call_id: "todo", output: "Updated #1 → done" },
		]);
		expect(knowledgeCompleteResponse).toContain(RUNTIME_CANARY_KNOWLEDGE_COMPLETE);
		const knowledgeFailureResponse = await fetch(`${provider.fixture.providerBaseUrl}/responses`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "runtime-canary-model",
				input: [
					{
						role: "user",
						content: [{ type: "input_text", text: `Process ${RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH}` }],
					},
				],
				stream: true,
			}),
		});
		expect(knowledgeFailureResponse.status).toBe(500);
		expect(await knowledgeFailureResponse.text()).toBe("Runtime Canary Knowledge provider failure");
		const noPage = "Process runtime-canary/no-page.md";
		const noPageTodo = await requestProvider(provider.fixture.providerBaseUrl, noPage);
		expect(noPageTodo).toContain('"name":"todo"');
		expect(noPageTodo).not.toContain("kb_write_page");
		const noPageDone = await requestProviderInput(provider.fixture.providerBaseUrl, [
			{ role: "user", content: [{ type: "input_text", text: noPage }] },
			{ type: "function_call_output", call_id: readCall(noPageTodo).call_id, output: "Updated #1 → done" },
		]);
		expect(noPageDone).toContain("DESKTOP_PROCESS_CANARY_KNOWLEDGE_NO_PAGE");
		expect(noPageDone).not.toContain("kb_write_page");

		const controller = new AbortController();
		const pendingResponse = await fetch(`${provider.fixture.providerBaseUrl}/responses`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "runtime-canary-model",
				input: [{ role: "user", content: [{ type: "input_text", text: RUNTIME_CANARY_SCHEDULER_PROMPT }] }],
				stream: true,
			}),
			signal: controller.signal,
		});
		expect(pendingResponse.ok).toBe(true);
		controller.abort();
		await expect(pendingResponse.text()).rejects.toThrow();

		const requestLog = await readFile(provider.fixture.requestLogPath, "utf8");
		expect(requestLog).toContain(RUNTIME_CANARY_QUESTION_PROMPT);
	});
});

async function requestProvider(baseUrl: string, prompt: string): Promise<string> {
	return await requestProviderInput(baseUrl, [{ role: "user", content: [{ type: "input_text", text: prompt }] }]);
}

function readCall(response: string) {
	const event = response.split("\n").find((line) => line.startsWith('data: {"type":"response.output_item.done"'));
	if (!event) throw new Error("Missing completed response item");
	return z
		.object({
			type: z.literal("function_call"),
			id: z.string(),
			call_id: z.string(),
			name: z.string(),
			arguments: z.string(),
		})
		.parse(JSON.parse(event.slice(6)).item);
}

async function requestProviderInput(baseUrl: string, input: readonly unknown[], tools: string[] = []): Promise<string> {
	const response = await fetch(`${baseUrl}/responses`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "runtime-canary-model",
			input,
			tools: tools.map((name) => ({ type: "function", name })),
			stream: true,
		}),
	});
	expect(response.ok).toBe(true);
	return await response.text();
}
