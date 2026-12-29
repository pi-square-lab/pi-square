import { join } from "node:path";
import { Type } from "@pi-square/ai";
import { RuntimeModel } from "@pi-square/runtime-core";
import { PassthroughContextStrategy } from "@pi-square/runtime-core/kernel";
import { operationDigest, serveDurableWorker, workerModelStream } from "@pi-square/runtime-node/durable";
import { createDurableSessionBackend } from "@pi-square/runtime-pi-durable";
import { childScope, model, target } from "./scope.js";

export function run() {
	const scope = childScope("worker");
	const transport = workerModelStream();
	const runtime = new RuntimeModel({
		initialModel: model,
		initialThinkingLevel: "off",
		credentials: { resolve: async () => scope.subject, refreshAuth: async () => undefined },
		catalog: {
			refresh() {},
			listAvailable: () => [model],
			find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
		},
	});
	const tool = {
		name: "probe",
		label: "Probe",
		description: "Offline receipt",
		inputSchema: Type.Object({}, { additionalProperties: false }),
		async execute(): Promise<never> {
			throw new Error("Direct execution unavailable");
		},
	};
	serveDurableWorker(scope, {
		handlers: transport.handlers,
		createBackend(host) {
			return createDurableSessionBackend({
				directory: join(scope.cwd, "sessions"),
				bind: async () => ({
					sessionId: scope.family,
					agentId: scope.agentId,
					cwd: scope.cwd,
					revision: scope.revision,
					model: runtime,
					stream: transport.bind(host),
					// 仅自检固定声明可通过产品门；不加载用户配置或提供同名直连执行者。
					product: {
						acquire: async () => ({
							modelBinding: await runtime.bind(),
							authorizeOperation: async (candidate, args, signal, resource) =>
								!signal.aborted &&
								candidate.name === tool.name &&
								resource === target &&
								operationDigest(args) === operationDigest({}),
							snapshot: {
								id: scope.revision,
								instructions: [],
								contextProviders: [],
								observers: [],
								contextStrategy: new PassthroughContextStrategy(),
								toolPolicy: {
									authorize: async (call) => call.sessionId === scope.family && call.toolName === tool.name,
								},
								tokenBudget: 30000,
								reservedOutputTokens: 1024,
								tools: new Map([[tool.name, tool]]),
							},
							async release() {},
						}),
					},
					read: {
						name: "read",
						label: "Read",
						description: "Unavailable in the offline probe",
						inputSchema: Type.Object({}),
						async execute() {
							throw new Error("File access unavailable");
						},
					},
					operations: {
						subject: scope.subject,
						tools: [{ name: tool.name, description: tool.description, parameters: tool.inputSchema, target }],
						start: (key, input) => host.request("operation.start", { ...key, input }),
						get: (key) => host.request("operation.get", key),
						cancel: (key) => host.request("operation.cancel", key),
					},
					async dispose() {},
				}),
			});
		},
	});
}
