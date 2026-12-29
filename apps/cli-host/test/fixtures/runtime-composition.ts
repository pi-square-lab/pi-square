import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@pi-square/coding-agent/config";
import { detectWorkspaceFacts, probeWorkspaceSignals } from "@pi-square/coding-agent/model-context";
import { SettingsRuntime } from "@pi-square/coding-agent/settings";
import { nodeWorkspaceFactsFileSource } from "@pi-square/runtime-node/coding";
import { beforeEach, onTestFinished, vi } from "vitest";
import { createCodingAgentRuntimeComposition as createRuntimeComposition } from "#test/durable-composition";
import { createCliCodingAgentToolEnvironmentFactory } from "../../src/rpc/runtime-host/cli-tool-environment.js";
import { useCliHome } from "../support/cli-home.js";

// 不在模块加载时解析用户路径：组合合同可从根或包内入口单独运行。
beforeEach(async () => {
	const root = await mkdtemp(join(tmpdir(), "cli-composition-"));
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});
	useCliHome(root);
});

export type { TestCodingAgentRuntimeComposition } from "#test/durable-composition";
export function createCodingAgentRuntimeComposition(options: Parameters<typeof createRuntimeComposition>[0]) {
	const agentDir = getAgentDir();
	return createRuntimeComposition({
		agentDir,
		...options,
		workspaceFacts:
			options.workspaceFacts ??
			detectWorkspaceFacts(options.cwd ?? process.cwd(), (cwd) =>
				probeWorkspaceSignals(cwd, nodeWorkspaceFactsFileSource),
			),
		resolveSystemPromptOptions:
			options.resolveSystemPromptOptions ??
			(options.createPromptRuntimeSources || options.promptResourceSource
				? undefined
				: () => ({ customPrompt: "Test system prompt", scenario: "cli" })),
		createToolEnvironment:
			options.createToolEnvironment ??
			createCliCodingAgentToolEnvironmentFactory({ agentDir, settings: SettingsRuntime.inMemory() }),
	});
}
