import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@pi-square/ai";
import type { CodingAgentRuntimeModelSource } from "@pi-square/coding-agent/host-services";
import { expect, it } from "vitest";
import { createCodingAgentRuntimeComposition } from "./fixtures/runtime-composition.js";

it("独占 Pi 族，竞争失败不能破坏原写者，交锁后才能恢复", async () => {
	const conversationDir = await mkdtemp(join(tmpdir(), "pi-square-owner-"));
	const options = {
		conversationDir,
		modelRegistry: modelRegistry(),
		initialModel: MODEL,
		initialThinkingLevel: "off" as const,
	};
	const first = await createCodingAgentRuntimeComposition(options);
	const second = await createCodingAgentRuntimeComposition(options);
	try {
		const key = { sessionId: "session-1" };
		const session = await first.createSession(key);
		await expect(second.resumeSession(key)).rejects.toThrow();
		expect(session.readState().isStreaming).toBe(false);
		const path = session.sessionPath;
		await session.dispose();
		const restored = await second.resumeSession(key);
		expect(restored.sessionPath).toBe(path);
		expect(restored.readState().isStreaming).toBe(false);
	} finally {
		await Promise.all([first.dispose(), second.dispose()]);
		await rm(conversationDir, { force: true, recursive: true });
	}
});
function modelRegistry(): CodingAgentRuntimeModelSource {
	return {
		refresh() {},
		getAvailable: () => [MODEL],
		find: (provider, modelId) => (provider === MODEL.provider && modelId === MODEL.id ? MODEL : undefined),
		getApiKey: async () => "test-key",
		setServerToken() {},
		loadRemoteModels: async () => undefined,
	};
}

const MODEL: Model<Api> = {
	id: "recorded-model",
	name: "Recorded Model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_000,
	maxTokens: 1_000,
};
