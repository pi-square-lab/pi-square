import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream, Type } from "@tengen/ai";
import { RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy } from "@tengen/runtime-core/kernel";
import { createNodeFileReadSession, createReadTool } from "@tengen/runtime-node/coding";
import {
	createMixedSessionDirectory,
	createOperationHost,
	hostModelHandlers,
	serveDurableHost,
	serveDurableWorker,
	workerModelStream,
} from "@tengen/runtime-node/durable";
import {
	createDurableSessionBackend,
	type DurableProductLease,
	isDurableFamilyReserved,
	listDurableSessions,
	readDurableHistory,
} from "@tengen/runtime-pi-durable";

export const processEntry = join(import.meta.dirname, "process-entry.ts");
export function scopeFor(cwd: string) {
	return { family: "family", subject: "sandbox", revision: "v1", agentId: "agent", cwd };
}
const cwd = process.argv[2];
const role = process.env.TENGEN_DURABLE_ROLE;
if (role && (!process.send || !cwd.startsWith(join(import.meta.dirname, ".process-"))))
	throw new Error("Expected isolated IPC");
const scope = scopeFor(cwd);
const model = {
	id: "fixed",
	provider: "recorded",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	name: "Offline",
	input: ["text" as const],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};
const target = "sample:v1";
if (role === "reserving-control") {
	const directory = join(cwd, "sessions");
	const mixed = createMixedSessionDirectory({
		directory,
		cwd,
		newSessions: "durable",
		listDurable: listDurableSessions,
		isDurableFamilyReserved,
		readDurable: (row) => readDurableHistory(directory, row.id, row.path),
		kernel: {
			async createAssembly() {
				throw new Error("Unexpected Kernel");
			},
		},
		durable: {
			async createAssembly() {
				// 模拟 RPC 到达而 Worker 尚未建立实际库目录，此时强退持有预留的控制进程。
				process.on("message", () => process.exit(2));
				process.send!("dispatched");
				return new Promise<never>(() => {});
			},
		},
	});
	await mixed.backend.createAssembly({
		cwd,
		sessionId: scope.family,
		executionMode: "sandbox",
		getSessionId: () => scope.family,
	});
} else if (role === "host") {
	let issued: { id: string; output: string } | undefined;
	const files = createNodeFileReadSession({ cwd, sessionId: scope.family });
	const reader = createReadTool(cwd, files.sandbox);
	let current = 0;
	const decisions = new Map<string, (allowed: boolean) => void>();
	serveDurableHost(scope, {
		validateApproval: (item) => item.revision === scope.revision && decisions.has(item.approvalId),
		interactions: {
			"approval.resolve"(item) {
				const resolve = decisions.get(item.approvalId);
				resolve?.(item.allowed);
				return { accepted: !!resolve };
			},
		},
		attach(epoch, control, worker) {
			current = epoch;
			const operations = createOperationHost({
				...scope,
				epoch,
				currentEpoch: () => current,
				directory: join(cwd, "receipts"),
				provision: epoch === 1 && process.env.TENGEN_DURABLE_EPOCH === "1",
				authorize: (key) => key.target === target,
				async approve(key, _input, signal) {
					const approvalId = crypto.randomUUID();
					const decision = new Promise<boolean>((resolve) => {
						decisions.set(approvalId, resolve);
						signal.addEventListener("abort", () => resolve(false), { once: true });
					});
					try {
						const item = { ...key, approvalId, deadline: Date.now() + 10000, revision: scope.revision };
						if (!(await control.request("approval.request", item)).accepted) return false;
						await control.request("interaction", { interactionId: approvalId, question: "ready" });
						return await decision;
					} finally {
						decisions.delete(approvalId);
					}
				},
				async execute(key, _input, signal) {
					appendFileSync(join(cwd, "effects"), `${key.operationId}\n`);
					const path = "sample";
					const permit = await files.prepareRead(path, cwd, scope.family, signal);
					const reply = await permit.run(
						() =>
							reader.execute({
								sessionId: scope.family,
								turnId: key.taskId,
								toolCallId: key.callId,
								input: { path },
								signal,
							}),
						() => current === epoch,
					);
					if (reply.isError || reply.content[0]?.type !== "text") throw new Error("Managed sample read failed");
					issued = { id: key.operationId, output: reply.content[0].text };
					return { status: "running" };
				},
				async lookup(key) {
					// 模拟外部服务稍后恢复原操作的可核验终态，只有原键可认领。
					if (issued?.id === key.operationId)
						return epoch === 1 ? { status: "running" } : { status: "succeeded", output: issued.output };
					if (readFileSync(join(cwd, "external-receipt"), "utf8") !== key.operationId)
						return { status: "unknown" };
					return { status: "succeeded", output: "verified sample" };
				},
			});
			return {
				close: operations.close,
				handlers: {
					...hostModelHandlers(worker, {
						model,
						authorized: () => current === epoch,
						resolveCredential: async () => "host-only-value",
						stream(_model, ctx, options) {
							if (options?.apiKey !== "host-only-value" || options.maxRetries !== 0)
								throw new Error("Incorrect provider binding");
							const stream = createAssistantMessageEventStream();
							const message = createAssistantMessage({
								api: model.api,
								provider: model.provider,
								model: model.id,
							});
							const last = ctx.messages.at(-1);
							appendFileSync(join(cwd, "calls"), `${last?.role}\n`);
							if (last?.role === "user" && JSON.stringify(last.content).includes("sample-turn")) {
								const flood = JSON.stringify(last.content).includes("flood");
								const text = "A".repeat(flood ? 128 : 1024);
								message.content.push({ type: "text", text });
								message.stopReason = "stop";
								stream.push({ type: "start", partial: { ...message, content: [] } });
								if (flood) {
									for (let i = 1; i <= text.length; i++)
										stream.push({
											type: "text_delta",
											partial: { ...message, content: [{ type: "text", text: text.slice(0, i) }] },
											contentIndex: 0,
											delta: "A",
										});
								} else stream.push({ type: "text_delta", partial: message, contentIndex: 0, delta: text });
								if (!JSON.stringify(last.content).includes("cancel"))
									stream.push({ type: "done", reason: "stop", message });
							} else if (last?.role === "user" && JSON.stringify(last.content).includes("inspect")) {
								message.content.push({ type: "toolCall", name: "inspect", id: "original", arguments: {} });
								message.stopReason = "toolUse";
								stream.push({ type: "done", reason: "toolUse", message });
							} else {
								message.content.push({
									type: "text",
									text: last?.role === "toolResult" ? JSON.stringify(last.content) : "ok",
								});
								message.stopReason = "stop";
								stream.push({ type: "done", reason: "stop", message });
							}
							return stream;
						},
					}),
					"operation.start": ({ input, ...key }) => operations.start(key, input),
					"operation.get": async (key, ctx) => {
						if (ctx.executionId === "parked")
							await control.request("interaction", { interactionId: key.operationId, question: "parked" });
						return operations.get(key, ctx.signal);
					},
					"operation.cancel": (key, ctx) => operations.cancel(key, ctx.signal),
				},
			};
		},
		async dispose() {
			current = 0;
			files.dispose();
		},
	});
} else if (role === "worker") {
	const provider = workerModelStream();
	const runtime = new RuntimeModel({
		initialModel: model,
		initialThinkingLevel: "off",
		catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
		credentials: { resolve: async () => "remote", refreshAuth: async () => undefined },
	});
	async function product(): Promise<DurableProductLease> {
		return {
			modelBinding: await runtime.bind(),
			authorizeOperation: async (tool, _input, _signal, resource) => tool.name === "inspect" && resource === target,
			snapshot: {
				id: "test-policy-v1",
				instructions: [],
				contextProviders: [],
				contextStrategy: new PassthroughContextStrategy(),
				tokenBudget: 30000,
				reservedOutputTokens: 1000,
				observers: [],
				toolPolicy: { authorize: async ({ toolName }) => toolName === "inspect" },
				inputRequestPreparer: {
					async prepare(request) {
						return {
							action: "continue",
							input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
						};
					},
				},
				tools: new Map([
					[
						"inspect",
						{
							name: "inspect",
							label: "Inspect",
							description: "Inspect sample",
							inputSchema: Type.Object({}),
							async execute() {
								throw new Error("Direct execution prohibited");
							},
						},
					],
				]),
			},
			async release() {},
		};
	}
	serveDurableWorker(scope, {
		handlers: provider.handlers,
		createBackend(host, attachControl) {
			return createDurableSessionBackend({
				directory: join(cwd, "sessions"),
				bind: async () => ({
					attachControl,
					...scope,
					sessionId: scope.family,
					model: runtime,
					product: { acquire: product, restore: product },
					stream: provider.bind(host),
					read: {
						name: "read",
						label: "Read",
						description: "Read",
						inputSchema: Type.Object({}),
						async execute() {
							throw new Error("Worker cannot read");
						},
					},
					operations: {
						subject: scope.subject,
						tools: [{ name: "inspect", target, description: "Inspect sample", parameters: Type.Object({}) }],
						start: (key, input) => host.request("operation.start", { ...key, input }),
						get: (key) => host.request("operation.get", key),
						cancel: (key) => host.request("operation.cancel", key),
						async wait(key, signal) {
							await host.request("operation.get", key, { executionId: "parked" });
							await new Promise<void>((resolve) => {
								if (signal.aborted) resolve();
								else signal.addEventListener("abort", () => resolve(), { once: true });
							});
						},
					},
					async dispose() {},
				}),
			});
		},
	});
}
