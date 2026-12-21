import { join } from "node:path";
import { Type } from "@tengen/ai";
import { RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy } from "@tengen/runtime-core/kernel";
import { serveDurableWorker, workerModelStream } from "@tengen/runtime-node/durable";
import { createDurableSessionBackend, type DurableProductLease } from "@tengen/runtime-pi-durable";
import { managedScope } from "./managed-scope.js";

export function run() {
	const { scope, model } = managedScope("worker");
	const transport = workerModelStream();
	const runtime = new RuntimeModel({
		initialModel: model,
		initialThinkingLevel: "off",
		// 仅满足 Backend 的不透明绑定合同，Host 按原租约独立检查授权并解析密钥。
		credentials: { resolve: async () => scope.subject, refreshAuth: async () => undefined },
		catalog: {
			refresh() {},
			listAvailable: () => [model],
			find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
		},
	});
	async function lease(): Promise<DurableProductLease> {
		return {
			modelBinding: await runtime.bind(),
			snapshot: {
				id: scope.revision,
				instructions: [],
				contextProviders: [],
				observers: [],
				contextStrategy: new PassthroughContextStrategy(),
				tools: new Map(),
				toolPolicy: { authorize: async () => false },
				tokenBudget: model.contextWindow,
				reservedOutputTokens: model.maxTokens,
			},
			async release() {},
		};
	}
	serveDurableWorker(scope, {
		handlers: transport.handlers,
		createBackend(host) {
			const stream = transport.bind(host);
			return createDurableSessionBackend({
				directory: join(scope.cwd, "sessions"),
				bind: async () => ({
					sessionId: scope.family,
					agentId: scope.agentId,
					cwd: scope.cwd,
					revision: scope.revision,
					model: runtime,
					product: {
						async acquire({ request, reason }) {
							const input = request?.payload;
							if (
								reason !== "turn" ||
								!input ||
								typeof input !== "object" ||
								Object.keys(input).some((key) => key !== "text" && key !== "messageId")
							)
								throw new Error("Expected a plain text prompt");
							return lease();
						},
						async restore(reference) {
							if (reference.snapshot !== scope.revision || reference.model !== `${model.provider}/${model.id}`)
								throw new Error("Unknown managed binding");
							return lease();
						},
					},
					stream(_model, context, options) {
						// 排队或重开后的最终模型帧也只允许单条文本，不能携带历史工具结果或附加上下文。
						const [message] = context.messages;
						if (
							context.tools?.length ||
							context.systemPrompt ||
							context.messages.length !== 1 ||
							message.role !== "user" ||
							(typeof message.content !== "string" &&
								(message.content.length !== 1 || message.content[0].type !== "text"))
						)
							throw new Error("Unexpected managed context");
						return stream(model, context, {
							signal: options?.signal,
							maxTokens: model.maxTokens,
							cacheRetention: "none",
						});
					},
					// Backend 合同要求 read 端口，但本产品不披露工具，也不提供直连执行者。
					read: {
						name: "read",
						label: "Read",
						description: "Unavailable in managed text sessions",
						inputSchema: Type.Object({}),
						async execute() {
							throw new Error("File access unavailable");
						},
					},
					async dispose() {},
				}),
			});
		},
	});
}
