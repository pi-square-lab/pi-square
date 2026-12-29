import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@pi-square/ai";
import type { CodingAgentRuntimeModelSource } from "@pi-square/coding-agent/host-services";
import { expect, it } from "vitest";
import { createCodingAgentRuntimeComposition } from "./fixtures/runtime-composition.js";

it("普通产品绑定没有子任务租约，不能派生本地执行器或从父目录恢复子会话", async () => {
	const conversationDir = await mkdtemp(join(tmpdir(), "pi-square-no-child-"));
	try {
		const options = {
			conversationDir,
			initialModel: MODEL,
			initialThinkingLevel: "off" as const,
			modelRegistry: modelRegistry(),
		};
		await expect(createCodingAgentRuntimeComposition({ ...options, enableSubagents: true })).rejects.toThrow(
			/child execution/,
		);
		expect(await readdir(conversationDir)).toEqual([]);
		const composition = await createCodingAgentRuntimeComposition(options);
		try {
			const session = await composition.createSession({ sessionId: "parent" });
			expect(session.readState().activeToolNames).not.toContain("spawn_agent");
			await session.dispose();
			const reopened = await composition.resumeSession({ sessionId: "parent" });
			expect(reopened.readState().activeToolNames).not.toContain("spawn_agent");
		} finally {
			await composition.dispose();
		}
	} finally {
		await rm(conversationDir, { recursive: true, force: true });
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
	id: "subagent-model",
	name: "Subagent Model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_000,
	maxTokens: 1_000,
};
