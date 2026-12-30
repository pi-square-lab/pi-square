import { type Api, createAssistantMessage, createAssistantMessageEventStream, type Model } from "@pi-square/ai";
import { expect, it, onTestFinished } from "vitest";
import { createDurableLoopback, createDurablePeer, hostModelHandlers, workerModelStream } from "../src/durable.js";

const model: Model<Api> = {
	provider: "fixture",
	id: "one",
	name: "one",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it.each(["cancel", "missing-terminal"] as const)("首个增量后 %s，Host 和 Worker 保留不同终止原因", async (mode) => {
	const scope = { family: "family", subject: "fixture", epoch: 1 };
	const [a, b] = createDurableLoopback();
	const bridge = workerModelStream();
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "host",
		transport: a,
		handlers: bridge.handlers,
	});
	const source = createAssistantMessageEventStream();
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: hostModelHandlers(() => host, {
			model,
			authorized: () => true,
			resolveCredential: async () => "fixture",
			stream() {
				const partial = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				partial.content.push({ type: "text", text: "partial" });
				source.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial });
				return source;
			},
		}),
	});
	onTestFinished(() => {
		worker.close();
		host.close();
	});
	await worker.connect();
	const controller = new AbortController();
	const output = bridge.bind(worker)(model, { messages: [] }, { signal: controller.signal });
	const iterator = output[Symbol.asyncIterator]();
	expect((await iterator.next()).value).toMatchObject({ type: "text_delta", delta: "partial" });
	if (mode === "cancel") controller.abort();
	else source.end();
	const expected = { code: mode === "cancel" ? "AI_ABORTED" : "AI_STREAM_PROTOCOL_FAILED", retryable: false };
	await expect(output.result()).rejects.toMatchObject(expected);
	await expect(source.result()).rejects.toMatchObject(expected);
	await expect(iterator.next()).rejects.toMatchObject(expected);
});
