import { createHash } from "node:crypto";
import { join } from "node:path";
import { Type } from "@tengen/ai";
import { RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy } from "@tengen/runtime-core/kernel";
import { readDurableWorkerInput, serveDurableWorker, workerModelStream } from "@tengen/runtime-node/durable";
import { createDurableSessionBackend, type DurableProductLease } from "@tengen/runtime-pi-durable";
import { managedScope } from "./managed-scope.js";
import { assertTextContext, textScope } from "./text-binding.js";

export function run() {
	const binding = managedScope("worker");
	serve({ ...binding, directory: join(binding.scope.cwd, "sessions") });
}

export async function runText() {
	const binding = textScope("worker");
	if (!binding.instructionDigest) return serve(binding);
	const bytes = await readDurableWorkerInput();
	try {
		if (createHash("sha256").update(bytes).digest("hex") !== binding.instructionDigest)
			throw new Error("Batch instruction mismatch");
		serve(binding, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} finally {
		bytes.fill(0);
	}
}

function serve(
	binding: (ReturnType<typeof managedScope> & { directory: string }) | ReturnType<typeof textScope>,
	instructions?: string,
) {
	const { model, directory } = binding;
	const transport = workerModelStream();
	const target = "readTarget" in binding ? binding.readTarget : undefined;
	const tool = {
		name: "read_project_file",
		label: "Read project file",
		description: "Read the single text file selected by the project owner after approval.",
		inputSchema: Type.Object({}, { additionalProperties: false }),
		async execute(): Promise<never> {
			throw new Error("Direct file access unavailable");
		},
	};
	const resolveScope = "resolveScope" in binding ? binding.resolveScope : undefined;
	serveDurableWorker(binding.scope, {
		resolveScope,
		handlers: transport.handlers,
		createBackend(host, attachControl, scope) {
			const stream = transport.bind(host);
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
					authorizeOperation: async (selected, _input, _signal, resource) =>
						!!target && resource === target && selected.name === tool.name,
					snapshot: {
						id: scope.revision,
						instructions: instructions ? [{ id: "desktop.batch.work", priority: 0, content: instructions }] : [],
						contextProviders: [],
						observers: [],
						contextStrategy: new PassthroughContextStrategy(),
						tools: new Map(target ? [[tool.name, tool]] : []),
						toolPolicy: { authorize: async ({ toolName }) => !!target && toolName === tool.name },
						tokenBudget: model.contextWindow,
						reservedOutputTokens: model.maxTokens,
					},
					async release() {},
				};
			}
			return createDurableSessionBackend({
				directory,
				bind: async () => ({
					attachControl,
					operations: target
						? {
								subject: scope.subject,
								tools: [
									{ name: tool.name, target, description: tool.description, parameters: tool.inputSchema },
								],
								start: (key, input) =>
									host.request("operation.start", { ...key, input }, { deadline: Date.now() + 180000 }),
								get: (key) => host.request("operation.get", key),
								cancel: (key) => host.request("operation.cancel", key),
							}
						: undefined,
					sessionId: scope.family,
					agentId: scope.agentId,
					cwd: scope.cwd,
					revision: scope.revision,
					model: runtime,
					product: {
						acceptsPrompt(input) {
							return Object.keys(input).every(
								(key) =>
									key === "text" ||
									key === "messageId" ||
									(key === "modelKey" && !!instructions && input.modelKey === `${model.provider}/${model.id}`),
							);
						},
						async acquire({ request, reason }) {
							if (reason !== "turn" || !request) throw new Error("Expected a plain text prompt");
							return lease();
						},
						async restore(reference) {
							if (reference.snapshot !== scope.revision || reference.model !== `${model.provider}/${model.id}`)
								throw new Error("Unknown managed binding");
							return lease();
						},
					},
					stream(_model, context, options) {
						// 部分文本端点附带推理块。保留历史原件，但只将可见回答及已绑定工具帧送往下一轮。
						const frame = {
							...context,
							messages: context.messages.map((message) =>
								message.role === "assistant"
									? { ...message, content: message.content.filter((part) => part.type !== "thinking") }
									: message,
							),
						};
						assertTextContext(
							frame,
							target,
							"instructionDigest" in binding ? binding.instructionDigest : undefined,
						);
						if (!resolveScope && context.messages.length !== 1) throw new Error("Unexpected managed context");
						return stream(model, frame, {
							signal: options?.signal,
							maxTokens: model.maxTokens,
							cacheRetention: "none",
						});
					},
					// Backend 要求 read 端口；受管文件只能走持久化 Operation，不提供直连路径。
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
