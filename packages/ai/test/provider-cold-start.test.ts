import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ loaded: [] as string[] }));
vi.mock("openai", async (original) => {
	state.loaded.push("openai");
	return original();
});
vi.mock("@anthropic-ai/sdk", async (original) => {
	state.loaded.push("anthropic");
	return original();
});

import { getApiProvider, getModel, streamSimple } from "../src/index.js";

it("列举内置适配器不加载客户端，首次加载期间撤销不派发请求", async () => {
	for (const api of ["openai-completions", "openai-responses", "azure-openai-responses", "anthropic-messages"]) {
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
});
