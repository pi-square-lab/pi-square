import {
	type Api,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	Type,
} from "@pi-square/ai";
import { RuntimeHost, RuntimeModel } from "@pi-square/runtime-core";
import {
	PassthroughContextStrategy,
	type RuntimeSnapshot,
	type RuntimeToolDefinition,
} from "@pi-square/runtime-core/kernel";
import {
	createDurableSessionBackend,
	type DurableControl,
	type DurableForkDirectory,
	type DurableHostBinding,
	type DurableOperations,
	type DurableProduct,
} from "../src/index.js";

export const sessionId = "queue-recovery";
const model: Model<Api> = {
	id: "queue",
	name: "Offline",
	provider: "fixture",
	api: "openai-responses",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const read: RuntimeToolDefinition = {
	name: "read",
	label: "Read",
	description: "Read",
	inputSchema: Type.Object({}),
	async execute() {
		throw new Error("Unexpected direct execution");
	},
};

export function reply(tool = false, selected = model) {
	const output = createAssistantMessageEventStream();
	const message = createAssistantMessage({ api: selected.api, provider: selected.provider, model: selected.id });
	message.stopReason = tool ? "toolUse" : "stop";
	message.content.push(
		tool ? { type: "toolCall", name: "render", id: "call", arguments: {} } : { type: "text", text: "done" },
	);
	output.push({ type: "done", reason: message.stopReason, message });
	return output;
}

export interface Scenario {
	historyTree?: true;
	forks?: DurableForkDirectory;
	internalInput?: DurableHostBinding["internalInput"];
	contextDelivery?: DurableHostBinding["contextDelivery"];
	revision?: string;
	continuationPolicy?: RuntimeSnapshot["continuationPolicy"];
	revoked?: AbortSignal;
	frames?: string[];
	summaries?: string[];
	maxQueueBytes?: number;
	isolateInput?(text?: string): boolean;
	acceptsPrompt?: DurableProduct["acceptsPrompt"];
	queuedReasoning?: true;
	response?(index: number): ReturnType<typeof reply>;
	acquire?(text?: string): void;
	summarize?(): void;
	operations?: DurableOperations;
	inputRequestPreparer?: RuntimeSnapshot["inputRequestPreparer"];
}

export async function openQueue(directory: string, scenario: Scenario = {}, sessionPath?: string) {
	const calls: string[] = [];
	const bindings: string[] = [];
	const models: string[] = [];
	const reasoning: (string | undefined)[] = [];
	let control!: DurableControl;
	const config = {
		sessionBackend: createDurableSessionBackend({
			forks: scenario.forks,
			directory,
			async bind() {
				const runtime = new RuntimeModel({
					initialModel: model,
					initialThinkingLevel: "off",
					catalog: {
						refresh() {},
						listAvailable: () => [model, { ...model, id: "other", reasoning: true }],
						// 模拟目录错误地将未知键解析为默认模型，后端必须拒绝派发。
						find: () => model,
					},
					credentials: { resolve: async () => "offline", refreshAuth: async () => undefined },
				});
				return {
					sessionId,
					cwd: directory,
					agentId: "queue",
					revision: scenario.revision ?? "r1",
					contextDelivery: scenario.contextDelivery,
					historyTree: scenario.historyTree,
					internalInput: scenario.internalInput,
					model: runtime,
					read,
					maxQueueBytes: scenario.maxQueueBytes,
					operations: scenario.operations,
					attachControl(port) {
						control = port;
					},
					stream(selected, context, options: SimpleStreamOptions = {}) {
						reasoning.push(options.reasoning);
						scenario.frames?.push(JSON.stringify(context.messages));
						models.push(`${selected.provider}/${selected.id}`);
						calls.push(JSON.stringify(context.messages.at(-1)?.content));
						return scenario.response?.(calls.length) ?? reply(false, selected);
					},
					product: {
						acceptsPrompt: scenario.acceptsPrompt,
						queuedReasoning: scenario.queuedReasoning,
						async acquire(context) {
							const text = context.request?.displayText;
							if (text) bindings.push(text);
							scenario.acquire?.(text);
							return {
								revoked: scenario.revoked,
								isolateInput: scenario.isolateInput?.(text),
								modelBinding: await runtime.bind(
									context.request?.model?.key ? { ...context, reason: "preview" } : context,
								),
								compaction: { automatic: true, keepRecentTokens: 1 },
								authorizeOperation: async (tool) => tool.name === "render",
								snapshot: {
									id: context.operationId,
									continuationPolicy: scenario.continuationPolicy,
									inputRequestPreparer: scenario.inputRequestPreparer,
									instructions: [],
									tools: new Map([["render", { ...read, name: "render" }]]),
									toolPolicy: { authorize: async () => true },
									contextProviders: [],
									contextStrategy: new PassthroughContextStrategy(),
									contextSummaryStrategy: {
										async summarizeContext({ records }) {
											scenario.summaries?.push(JSON.stringify(records));
											scenario.summarize?.();
											return { summary: "summary", tokensBefore: 10 };
										},
									},
									tokenBudget: 30000,
									reservedOutputTokens: 1000,
									observers: [],
								},
								async release() {},
							};
						},
					},
					async dispose() {},
				};
			},
		}),
	};
	let assembly!: Awaited<ReturnType<typeof config.sessionBackend.createAssembly>>;
	const host = new RuntimeHost({
		sessionBackend: {
			async createAssembly(request) {
				assembly = await config.sessionBackend.createAssembly(request);
				return assembly;
			},
		},
	});
	try {
		const session = await host.createConversation({
			sessionId,
			sessionPath,
			cwd: directory,
			executionMode: "sandbox",
		});
		return { host, session, calls, bindings, control, models, reasoning, assembly };
	} catch (error) {
		await host.close();
		throw error;
	}
}
