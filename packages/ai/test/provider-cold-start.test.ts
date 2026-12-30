import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ loaded: [] as string[] }));
vi.mock("@google/genai", async (original) => {
	state.loaded.push("google");
	return original();
});
vi.mock("@aws-sdk/client-bedrock-runtime", async (original) => {
	state.loaded.push("bedrock");
	return original();
});
vi.mock("openai", async (original) => {
	state.loaded.push("openai");
	return original();
});
vi.mock("@anthropic-ai/sdk", async (original) => {
	state.loaded.push("anthropic");
	return original();
});

import { getApiProvider, getModel, stream, streamSimple } from "../src/index.js";
import { createProviderTestTransport, errorResponse } from "../src/testing/provider-test-transport.js";

it("列举内置适配器不加载客户端，首次加载期间撤销不派发请求", async () => {
	for (const api of [
		"openai-completions",
		"openai-responses",
		"azure-openai-responses",
		"anthropic-messages",
		"google-generative-ai",
		"google-vertex",
		"bedrock-converse-stream",
	]) {
		expect(getApiProvider(api)?.api).toBe(api);
	}
	expect(state.loaded).toEqual([]);
	const abort = new AbortController();
	const dispatched: unknown[] = [];
	const fetch = async (request: unknown): Promise<Response> => {
		dispatched.push(request);
		throw new Error("Unexpected network request");
	};
	const stream = streamSimple(
		getModel("openai", "gpt-4o"),
		{ messages: [] },
		{
			apiKey: "synthetic",
			signal: abort.signal,
			fetch,
		},
	);
	abort.abort();
	expect((await stream.result()).stopReason).toBe("aborted");
	expect(dispatched).toEqual([]);
	expect(state.loaded).not.toContain("anthropic");
	const controller = new AbortController();
	const gemini = streamSimple(
		{ ...getModel("openai", "gpt-4o"), api: "google-generative-ai", baseUrl: "https://fixture.invalid" },
		{ messages: [{ role: "user", content: "cancel", timestamp: 1 }] },
		{ signal: controller.signal, apiKey: "synthetic", fetch },
	);
	controller.abort();
	expect((await gemini.result()).stopReason).toBe("aborted");
	expect(dispatched).toEqual([]);
	expect(state.loaded).toContain("google");
});

it.each([
	"openai-responses",
	"openai-completions",
	"azure-openai-responses",
	"anthropic-messages",
	"google-generative-ai",
] as const)("%s 在加载前固定端点、请求头、输入和传输", async (api) => {
	const model = { ...getModel("openai", "gpt-4o"), api, baseUrl: "https://initial.invalid/api.openai.com/v1" };
	const transport = createProviderTestTransport([errorResponse(400, { error: { message: "fixture" } })]);
	const later = createProviderTestTransport([]);
	const message = { role: "user" as const, content: "first question", timestamp: 1 };
	const options = {
		apiKey: "synthetic",
		headers: { "x-sample": "initial" },
		fetch: transport.fetch,
		transport: "sse" as const,
	};
	vi.stubEnv("OPENAI_ORG_ID", "fixture-org");
	vi.stubEnv("OPENAI_PROJECT_ID", "fixture-project");
	const pending = stream(model, { messages: [message] }, options);
	model.baseUrl = "https://later.invalid/v1";
	options.headers["x-sample"] = "later";
	options.fetch = later.fetch;
	message.content = "later question";
	try {
		expect((await pending.result()).stopReason).toBe("error");
	} finally {
		vi.unstubAllEnvs();
	}
	expect(later.requests).toEqual([]);
	expect(transport.requests).toHaveLength(1);
	const [request] = transport.requests;
	expect(new URL(request.url).hostname).toBe("initial.invalid");
	expect(request.headers.get("x-sample")).toBe("initial");
	expect(request.headers.get("openai-organization")).toBeNull();
	expect(request.headers.get("openai-project")).toBeNull();
	expect(request.body).toContain("first question");
	expect(request.body).not.toContain("later question");
});
