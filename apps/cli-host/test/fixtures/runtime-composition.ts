import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CodingAgentRuntimeComposition,
	type CodingAgentRuntimeCompositionOptions,
	type CodingAgentRuntimeSessionOptions,
	type CodingAgentSessionExecutionEnvironmentFactory,
	createIsolatedCodingAgentRuntimeHostSession,
} from "@pi-square/coding-agent/composition";
import { getAgentDir } from "@pi-square/coding-agent/config";
import { detectWorkspaceFacts, probeWorkspaceSignals } from "@pi-square/coding-agent/model-context";
import { SettingsRuntime } from "@pi-square/coding-agent/settings";
import type { RuntimeHostSession } from "@pi-square/runtime-core";
import { nodeWorkspaceFactsFileSource } from "@pi-square/runtime-node/coding";
import { createFileConversationPersistence } from "@pi-square/runtime-node/conversation";
import { beforeEach, onTestFinished, vi } from "vitest";
import { createComparisonComposition as createRuntimeComposition } from "#test/coding-agent-comparison";
import {
	createCliCodingAgentSessionExecutionEnvironmentFactory,
	createCliCodingAgentToolEnvironmentFactory,
} from "../../src/rpc/runtime-host/cli-tool-environment.js";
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

export const createUnsandboxedTestSessionExecutionEnvironment: CodingAgentSessionExecutionEnvironmentFactory = async (
	context,
) => {
	const environment = await createCliCodingAgentSessionExecutionEnvironmentFactory({
		agentDir: getAgentDir(),
		settings: SettingsRuntime.inMemory(),
	})(context);
	return {
		...environment,
		sandbox: { createToolSet: () => undefined },
	};
};

type TestCompositionOptions = Omit<
	CodingAgentRuntimeCompositionOptions,
	"createConversationPersistence" | "createSessionExecutionEnvironment" | "createToolEnvironment"
> &
	Partial<
		Pick<
			CodingAgentRuntimeCompositionOptions,
			"createConversationPersistence" | "createSessionExecutionEnvironment" | "createToolEnvironment"
		>
	>;

export type TestCodingAgentRuntimeComposition = CodingAgentRuntimeComposition & {
	createSession(options: CodingAgentRuntimeSessionOptions): Promise<RuntimeHostSession>;
	resumeSession(options: CodingAgentRuntimeSessionOptions): Promise<RuntimeHostSession>;
};

/** Tests choose the Node file adapter explicitly instead of relying on hidden host defaults. */
export function createCodingAgentRuntimeComposition(
	options: TestCompositionOptions,
): Promise<TestCodingAgentRuntimeComposition> {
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
		createConversationPersistence:
			options.createConversationPersistence ??
			(({ conversationDir }) => createFileConversationPersistence(conversationDir)),
		createToolEnvironment:
			options.createToolEnvironment ??
			createCliCodingAgentToolEnvironmentFactory({ agentDir, settings: SettingsRuntime.inMemory() }),
		createSessionExecutionEnvironment:
			options.createSessionExecutionEnvironment ??
			createCliCodingAgentSessionExecutionEnvironmentFactory({ agentDir, settings: SettingsRuntime.inMemory() }),
	}).then((composition) =>
		Object.assign(composition, {
			createSession: (sessionOptions: CodingAgentRuntimeSessionOptions) =>
				createIsolatedCodingAgentRuntimeHostSession(composition, sessionOptions, {
					scenario: composition.scenario,
				}),
			resumeSession: (sessionOptions: CodingAgentRuntimeSessionOptions) =>
				createIsolatedCodingAgentRuntimeHostSession(composition, sessionOptions, {
					resume: true,
					scenario: composition.scenario,
				}),
		}),
	) as Promise<TestCodingAgentRuntimeComposition>;
}
