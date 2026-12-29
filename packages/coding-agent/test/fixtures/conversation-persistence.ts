import { join } from "node:path";
import type { StreamFn } from "@pi-square/agent-core";
import { createAssistantMessage, createAssistantMessageEventStream, type StreamFunction } from "@pi-square/ai";
import type { RuntimeHostSession } from "@pi-square/runtime-core";
import { createNodeFileReadSession, createNodeSandboxCodingToolEnvironment } from "@pi-square/runtime-node/coding";
import { createDurableProductRuntime, durableFamilyPath } from "@pi-square/runtime-pi-durable";
import type {
	CodingAgentRuntimeComposition,
	CodingAgentRuntimeCompositionOptions,
	CodingAgentRuntimeSessionOptions,
} from "../../src/composition/contracts/index.js";
import { createCodingAgentRuntimeComposition as createRuntimeComposition } from "../../src/composition/runtime-composition.js";
import { createIsolatedCodingAgentRuntimeHostSession } from "../../src/composition/runtime-host-session-config.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";
import { createCodingAgentNodeToolEnvironment } from "../../src/host/tool-environment/node/node-tool-environment.js";
import { bindCodingAgentProjectControls } from "../../src/public-api/session-extensions.js";

type TestCompositionOptions = Omit<
	CodingAgentRuntimeCompositionOptions,
	"createConversationPersistence" | "createSessionExecutionEnvironment" | "createToolEnvironment"
> &
	Partial<
		Pick<CodingAgentRuntimeCompositionOptions, "createSessionExecutionEnvironment" | "createToolEnvironment">
	> & {
		readonly streamFn?: StreamFn;
		readonly goal?: boolean;
		readonly compaction?: { automatic: boolean; keepRecentTokens: number; reserveTokens: number };
		readonly manualChildren?: Parameters<typeof createDurableProductRuntime>[0]["manualChildren"];
	};

export type TestCodingAgentRuntimeComposition = CodingAgentRuntimeComposition & {
	createSession(options: CodingAgentRuntimeSessionOptions): Promise<RuntimeHostSession>;
	resumeSession(options: CodingAgentRuntimeSessionOptions): Promise<RuntimeHostSession>;
	startGoal(session: RuntimeHostSession): Promise<void>;
};

// 录制模型可异步等待测试屏障；Pi 接口则必须立即交回可消费的流。
export function recordedProvider(send?: StreamFn): StreamFunction {
	return (model, context, options) => {
		if (!send) throw new Error("Unexpected model request");
		const response = send(model, context, options);
		if (!(response instanceof Promise)) return response;
		const output = createAssistantMessageEventStream();
		void response
			.then(async (stream) => {
				for await (const event of stream) output.push(event);
			})
			.catch((error: unknown) => {
				const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				message.errorMessage = String(error);
				message.stopReason = "error";
				output.push({ type: "error", reason: "error", error: message });
			});
		return output;
	};
}

// 保留真实文件授权、读写与撤权，只替换操作系统命令这一外部边界。
export function fileEnvironment(
	context: Parameters<typeof createCodingAgentNodeSessionExecutionEnvironment>[0],
): ReturnType<typeof createCodingAgentNodeSessionExecutionEnvironment> {
	const base = createCodingAgentNodeSessionExecutionEnvironment(context);
	const readSession = createNodeFileReadSession(context);
	return {
		...base,
		sandbox: {
			createToolSet: (options) =>
				createNodeSandboxCodingToolEnvironment({
					...options,
					cwd: context.cwd,
					readSession,
					commandOperations: {
						exec: async () => {
							throw new Error("Unexpected OS command");
						},
					},
					editPathPolicy: { getRejectionReason: () => undefined },
					writePathPolicy: { getRejectionReason: () => undefined },
				}),
		},
		dispose() {
			readSession.dispose();
			return base.dispose();
		},
	};
}

export async function createCodingAgentRuntimeComposition({
	streamFn,
	goal,
	manualChildren,
	compaction,
	...options
}: TestCompositionOptions): Promise<TestCodingAgentRuntimeComposition> {
	const directory = join(options.conversationDir, "pi-sessions");
	let controls: ReturnType<typeof bindCodingAgentProjectControls> | undefined;
	let start: (() => Promise<void>) | undefined;
	const product = createDurableProductRuntime({
		manualChildren,
		internalInput: goal ? { resolve: async () => controls?.start() } : undefined,
		bindProduct: goal
			? ({ acquireTurn, extensionHost }) => {
					if (!extensionHost) throw new Error("Missing product controls");
					const current = bindCodingAgentProjectControls(extensionHost);
					controls = current;
					return {
						async acquire(context) {
							const lease = await acquireTurn(context);
							return { ...lease, snapshot: { ...lease.snapshot, ...current.bindTurn(lease.snapshot) } };
						},
					};
				}
			: compaction
				? ({ acquireTurn }) => ({
						async acquire(context) {
							return { ...(await acquireTurn(context)), compaction };
						},
					})
				: undefined,
		directory,
		revision: "test-product-v1",
		historyTree: true,
		stream: recordedProvider(streamFn),
	});
	const cwd = options.cwd ?? options.conversationDir;
	const composition = await createRuntimeComposition(
		{
			...options,
			cwd,
			agentDir: options.agentDir ?? cwd,
			conversationDir: directory,
			hookConfigLayers: options.hookConfigLayers ?? [],
			workspaceFacts: options.workspaceFacts ?? "Isolated product workspace",
			resolveSystemPromptOptions:
				options.resolveSystemPromptOptions ??
				(options.createPromptRuntimeSources || options.promptResourceSource
					? undefined
					: () => ({ customPrompt: "Test system prompt", scenario: "cli" })),
			createConversationPersistence: product.createConversationPersistence,
			createToolEnvironment: options.createToolEnvironment ?? createCodingAgentNodeToolEnvironment,
			createSessionExecutionEnvironment: options.createSessionExecutionEnvironment ?? fileEnvironment,
		},
		goal
			? (acquire) => {
					const backend = product.createBackend(acquire);
					return {
						async createAssembly(request) {
							const assembly = await backend.createAssembly(request);
							start = assembly.startInternalInput;
							return { ...assembly, extensionHost: controls?.endpoints };
						},
					};
				}
			: product.createBackend,
	);
	const sessions = new Set<RuntimeHostSession>();
	const dispose = composition.dispose.bind(composition);
	const open = async (session: CodingAgentRuntimeSessionOptions, resume: boolean) => {
		const view = await createIsolatedCodingAgentRuntimeHostSession(
			composition,
			{ cwd, ...session },
			{
				scenario: composition.scenario,
				sessionDir: directory,
				sessionPath: resume ? durableFamilyPath(directory, session.sessionId) : undefined,
			},
		);
		sessions.add(view);
		return view;
	};
	return Object.assign(composition, {
		async startGoal(session: RuntimeHostSession) {
			if (!start || !controls || !sessions.has(session)) throw new Error("Missing goal admission");
			let stop: (() => void) | undefined;
			const terminal = new Promise<void>((resolve, reject) => {
				stop = session.subscribe((event) => {
					if (event.type === "conversation.turn.completed") resolve();
					if (event.type === "conversation.turn.cancelled" || event.type === "conversation.turn.failed")
						reject(new Error(event.type));
				});
			});
			try {
				await start();
				await terminal;
			} finally {
				stop?.();
			}
		},
		async dispose() {
			for (const session of sessions) await session.dispose();
			sessions.clear();
			await dispose();
		},
		createSession: (session: CodingAgentRuntimeSessionOptions) => open(session, false),
		resumeSession: (session: CodingAgentRuntimeSessionOptions) => open(session, true),
	});
}
