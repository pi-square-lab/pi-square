import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../src/models.js";
import { stream } from "../src/stream.js";
import { createProviderTestTransport, errorResponse } from "../src/testing/provider-test-transport.js";
import type { CacheRetention, Context } from "../src/types.js";

const context: Context = {
	systemPrompt: "You are a helpful assistant.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
};

// 只测请求合同：真实适配器与 SDK 序列化，在传输边界终止，不读取宿主凭据。
async function payload(provider: "anthropic" | "openai", cacheRetention?: CacheRetention, proxy = false) {
	const model =
		provider === "anthropic" ? getModel("anthropic", "claude-3-5-haiku-20241022") : getModel("openai", "gpt-4o-mini");
	const transport = createProviderTestTransport([errorResponse(400, { error: { message: "fixture" } })]);
	const result = await stream(proxy ? { ...model, baseUrl: "https://proxy.invalid/v1" } : model, context, {
		apiKey: "synthetic",
		fetch: transport.fetch,
		cacheRetention,
		sessionId: "session-1",
		transport: "sse",
	}).result();
	expect(result.stopReason).toBe("error");
	expect(transport.requests).toHaveLength(1);
	const body: unknown = JSON.parse(transport.requests[0].body!);
	return body;
}

describe("Cache Retention (PI_CACHE_RETENTION)", () => {
	beforeEach(() => {
		vi.stubEnv("PI_CACHE_RETENTION", undefined);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([
		[undefined, undefined, false, undefined],
		["long", undefined, false, "1h"],
		["long", undefined, true, undefined],
		[undefined, "long", false, "1h"],
	] as const)("Anthropic 环境 %s，显式 %s，代理 %s", async (env, option, proxy, ttl) => {
		vi.stubEnv("PI_CACHE_RETENTION", env);
		const body = await payload("anthropic", option, proxy);
		expect(body).toHaveProperty("system.0.cache_control", ttl ? { type: "ephemeral", ttl } : { type: "ephemeral" });
	});

	it("Anthropic 禁用缓存时省略标记", async () => {
		const body = await payload("anthropic", "none");
		expect(body).toHaveProperty("system.0.text", context.systemPrompt);
		expect(body).not.toHaveProperty("system.0.cache_control");
	});
	it("Anthropic 字符串消息转换为带缓存标记的文本块", async () => {
		expect(await payload("anthropic")).toHaveProperty("messages.0.content.0", {
			type: "text",
			text: "Hello",
			cache_control: { type: "ephemeral" },
		});
	});

	it.each([
		[undefined, undefined, false, undefined],
		["long", undefined, false, "24h"],
		["long", undefined, true, undefined],
		[undefined, "none", false, undefined],
		[undefined, "long", false, "24h"],
	] as const)("Responses 环境 %s，显式 %s，代理 %s", async (env, option, proxy, ttl) => {
		vi.stubEnv("PI_CACHE_RETENTION", env);
		const body = await payload("openai", option, proxy);
		if (option === "none") expect(body).not.toHaveProperty("prompt_cache_key");
		else expect(body).toHaveProperty("prompt_cache_key", "session-1");
		if (ttl) expect(body).toHaveProperty("prompt_cache_retention", ttl);
		else expect(body).not.toHaveProperty("prompt_cache_retention");
	});
});
