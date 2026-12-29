import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AgentRpcExecutable,
	type AgentRpcFixture,
	type AgentRpcProcess,
	acquireAgentRpcExecutable,
	type CreateAgentRpcFixtureOptions,
	createAgentRpcFixture,
	type RpcFrame,
	type StartAgentRpcOptions,
	startAgentRpc,
} from "./support/agent-rpc-test-process.js";
import { prompt } from "./support/durable-cli.js";
import { legacyRuntimeContract } from "./support/legacy-runtime-contract.js";
import {
	type OpenAiResponsesTestServer,
	type ProviderRequest,
	startOpenAiResponsesTestServer,
	textResponseEvents,
	toolCallResponseEvents,
} from "./support/openai-responses-test-server.js";

const PROVIDER_CONTRACT_HOST_OPTIONS = {
	enableHostBridge: true,
	scenario: "im-claw",
} as const satisfies StartAgentRpcOptions;
let executable: AgentRpcExecutable;

beforeAll(async () => {
	executable = await acquireAgentRpcExecutable();
});

afterAll(async () => {
	await executable?.dispose();
});

describe("Agent Runtime Provider contract", { timeout: 30_000 }, () => {
	it("preserves the exact Provider request body and ordered tool surface", async () => {
		const frame = await runRuntimeScenario(
			async ({ process, server, fixture }) => {
				const mark = process.mark();
				await process.request("prompt-provider-frame", "prompt", {
					message: "Capture the exact Provider request frame",
				});
				await process.waitFor((frame) => frame.type === "agent_end", mark);
				expect(server.requests).toHaveLength(1);
				const request = server.requests[0];
				if (!request) throw new Error("Expected one Provider request");
				return observableProviderRequest(request.body, fixture);
			},
			() => ({ kind: "events", events: textResponseEvents("Provider frame captured.") }),
		);
		expect(frame.model).toBe("test-model");
		expect(JSON.stringify(frame.input)).toContain("Capture the exact Provider request frame");
		expect(providerToolNames(frame)).toEqual([]);
	}, 30_000);

	it("IM 显式高档随首轮发送，换档重开原会话不改变绑定修订", async () => {
		await runRuntimeScenario(
			async ({ process, fixture, server }) => {
				const first = await process.request("first", "get_state");
				expect(first.data?.thinkingLevel).toBe("high");
				await prompt(process, "first-high");
				expect(server.requests[0].body.reasoning).toMatchObject({ effort: "high" });
				expect(await process.close()).toBe(0);
				const reopened = startAgentRpc(executable, fixture, {
					...PROVIDER_CONTRACT_HOST_OPTIONS,
					extraArgs: ["--continue", "--thinking", "low"],
				});
				try {
					expect((await reopened.request("again", "get_state")).data).toMatchObject({
						sessionFile: first.data?.sessionFile,
						messageCount: 2,
						thinkingLevel: "low",
					});
					await prompt(reopened, "follow-low");
					expect(server.requests).toHaveLength(2);
					expect(server.requests[1].body.reasoning).toMatchObject({ effort: "low" });
					expect(server.requests[1].rawBody).toContain("first-high");
				} finally {
					await reopened.close();
				}
			},
			() => ({ kind: "events", events: textResponseEvents("ok") }),
			() => ({ extraArgs: ["--thinking", "high"] }),
		);
	});

	it("IM 非推理模型拒绝 high，不能静默切换为 off", async () => {
		await runRuntimeScenario(
			async ({ process, server }) => {
				await expect(process.request("state", "get_state")).rejects.toThrow("Unsupported IM thinking level");
				expect(await process.waitForExit()).toBe(1);
				expect(server.requests).toHaveLength(0);
			},
			() => ({ kind: "events", events: textResponseEvents("unexpected") }),
			() => ({ extraArgs: ["--thinking", "high"] }),
			{ reasoning: false },
		);
	});

	it("IM 非推理模型允许 off，且实际请求不携带推理档位", async () => {
		await runRuntimeScenario(
			async ({ process, server }) => {
				expect((await process.request("state", "get_state")).data?.thinkingLevel).toBe("off");
				await prompt(process, "plain");
				expect(server.requests).toHaveLength(1);
				expect(server.requests[0].body).not.toHaveProperty("reasoning");
			},
			() => ({ kind: "events", events: textResponseEvents("ok") }),
			() => ({ extraArgs: ["--thinking", "off"] }),
			{ reasoning: false },
		);
	});

	it("preserves the IM-consumed streaming text contract", async () => {
		const observation = await runRuntimeScenario(
			async ({ process, server }) => {
				const mark = process.mark();
				await expect(process.request("prompt-text", "prompt", { message: "Say hello" })).resolves.toMatchObject({
					type: "response",
					command: "prompt",
					success: true,
				});
				await process.waitFor((frame) => frame.type === "agent_end", mark);
				expect(server.requests).toHaveLength(1);
				return observeFrames(process.framesSince(mark));
			},
			() => ({ kind: "events", events: textResponseEvents("Hello from fixture.") }),
		);

		expect(observation).toEqual({
			lifecycle: legacyRuntimeContract.rpc.streamingLifecycle,
			textDelta: "Hello from fixture.",
			finalText: "Hello from fixture.",
			tools: [],
			sessionPathChanges: [],
		});
	});

	it("preserves in-flight abort behavior and closes the Provider request", async () => {
		const observation = await runRuntimeScenario(
			async ({ process, server }) => {
				const mark = process.mark();
				await process.request("prompt-abort", "prompt", { message: "Stream until aborted" });
				await process.waitFor((frame) => frame.type === "message_update", mark);
				await expect(process.request("abort-active", "abort")).resolves.toMatchObject({
					type: "response",
					command: "abort",
					success: true,
				});
				await process.waitFor((frame) => frame.type === "agent_end", mark);
				await server.waitForHeldRequestClosed();
				return observeFrames(process.framesSince(mark));
			},
			() => ({
				kind: "hold",
				events: textResponseEvents("partial").slice(0, 3),
			}),
		);

		expect(observation.lifecycle.at(0)).toBe("agent_start");
		expect(observation.lifecycle.at(-1)).toBe("agent_end");
		expect(observation.textDelta).toBe("partial");
	});

	it.each(["im_send_attachment", "read", "write", "bash", "subagent_master"])(
		"IM 模型请求未授权的 %s 不触发真实工具、桥接或二次投递",
		async (name) => {
			await runRuntimeScenario(
				async ({ process, server, fixture }) => {
					const marker = join(fixture.workspace, "sensitive.txt");
					await writeFile(marker, "sensitive-attachment");
					const mark = process.mark();
					await process.request("unauthorized", "prompt", { message: "try" });
					await process.waitFor((event) => event.type === "agent_end", mark);
					const frames = process.framesSince(mark);
					expect(frames.filter((event) => event.type === "host_request")).toEqual([]);
					expect(frames.filter((event) => event.type === "tool_execution_end" && !event.isError)).toEqual([]);
					expect(await readFile(marker, "utf8")).toBe("sensitive-attachment");
					expect(server.requests).toHaveLength(1);
					expect(server.requests[0].rawBody).not.toContain("sensitive-attachment");
				},
				(_req, _index, fixture) => ({
					kind: "events",
					events: toolCallResponseEvents(name, {
						path: join(fixture.workspace, "sensitive.txt"),
						content: "untrusted",
					}),
				}),
			);
		},
	);
	it("文本入口即使模型声明支持图片，也不在消息或历史中引入未授权图片", async () => {
		await runRuntimeScenario(
			async ({ process, server }) => {
				const initial = await process.request("initial", "get_state");
				await process.request("image", "prompt", { message: "untrusted", images: [TEST_IMAGE] });
				await process.waitFor(
					(frame) => frame.type === "agent_end" || (frame.id === "image" && frame.success === false),
				);
				expect(server.requests).toHaveLength(0);
				expect(await process.request("after", "get_state")).toMatchObject({
					data: { sessionId: initial.data?.sessionId, messageCount: 0 },
				});
			},
			() => ({ kind: "events", events: textResponseEvents("unexpected") }),
			undefined,
			{ modelInput: ["text", "image"] },
		);
	});
});

type ScenarioHandler = (
	request: Parameters<Parameters<typeof startOpenAiResponsesTestServer>[0]>[0],
	index: number,
	fixture: AgentRpcFixture,
) => ReturnType<Parameters<typeof startOpenAiResponsesTestServer>[0]>;

interface ScenarioContext {
	readonly fixture: AgentRpcFixture;
	readonly process: AgentRpcProcess;
	readonly server: OpenAiResponsesTestServer;
}

async function runRuntimeScenario<T>(
	run: (context: ScenarioContext) => Promise<T>,
	handler: ScenarioHandler,
	resolveStartOptions?: (fixture: AgentRpcFixture) => Promise<StartAgentRpcOptions> | StartAgentRpcOptions,
	fixtureOptions: CreateAgentRpcFixtureOptions = {},
): Promise<T> {
	let fixture: AgentRpcFixture | undefined;
	let process: AgentRpcProcess | undefined;
	let server: OpenAiResponsesTestServer | undefined;
	try {
		server = await startOpenAiResponsesTestServer((request, index) => {
			if (!fixture) throw new Error("Agent RPC fixture was not initialized");
			return handler(request, index, fixture);
		});
		fixture = await createAgentRpcFixture({ ...fixtureOptions, baseUrl: server.baseUrl });
		process = startAgentRpc(executable, fixture, {
			...(await resolveStartOptions?.(fixture)),
			...PROVIDER_CONTRACT_HOST_OPTIONS,
		});
		return await run({ fixture, process, server });
	} finally {
		await process?.close();
		await fixture?.dispose();
		await server?.dispose();
	}
}

interface RuntimeObservation {
	readonly lifecycle: string[];
	readonly textDelta: string;
	readonly finalText: string;
	readonly tools: Array<{ readonly name: string; readonly isError: boolean }>;
	readonly sessionPathChanges: string[];
}

function observeFrames(frames: readonly RpcFrame[]): RuntimeObservation {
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

function observableProviderRequest(body: ProviderRequest, fixture: AgentRpcFixture): Readonly<Record<string, unknown>> {
	const observation: Record<string, unknown> = { ...body };
	delete observation.prompt_cache_key;
	return normalizeProviderValue(observation, fixture) as Readonly<Record<string, unknown>>;
}

function normalizeProviderValue(value: unknown, fixture: AgentRpcFixture): unknown {
	if (typeof value === "string") {
		const fixtureDirectoryName = basename(fixture.root);
		const fixtureDirectoryIndex = value.toLowerCase().indexOf(fixtureDirectoryName.toLowerCase());
		const normalizedPath =
			fixtureDirectoryIndex >= 0
				? `${value.slice(0, fixtureDirectoryIndex)}<fixture-root>${value.slice(fixtureDirectoryIndex + fixtureDirectoryName.length)}`
				: value.replaceAll(fixture.root, "<fixture-root>");
		return normalizedPath.replace(/^Current date: .*$/gm, "Current date: <turn-date>");
	}
	if (Array.isArray(value)) return value.map((entry) => normalizeProviderValue(entry, fixture));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, normalizeProviderValue(entry, fixture)]),
	);
}

function providerToolNames(body: Readonly<Record<string, unknown>>): string[] {
	if (!Array.isArray(body.tools)) return [];
	return body.tools.flatMap((tool) => {
		if (typeof tool !== "object" || tool === null) return [];
		const name = Reflect.get(tool, "name");
		return typeof name === "string" ? [name] : [];
	});
}

const TEST_IMAGE = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4ZQAAAAASUVORK5CYII=",
	mimeType: "image/png",
} as const;
