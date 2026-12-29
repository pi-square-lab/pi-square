import { appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import {
	createDurableApprovalGate,
	createDurablePageOperationHost,
	hostModelHandlers,
	operationDigest,
	readDurableWorkerInput,
	serveDurableHost,
	serveDurableWorker,
	waitForDurablePageOperation,
	workerModelStream,
} from "@pi-square/runtime-node/durable";
import { createDurableSessionBackend } from "@pi-square/runtime-pi-durable";
import { register } from "tsx/esm/api";
import type { AgentPluginToolContribution } from "../../src/model-context/index.js";

const [cwd, revision] = process.argv.slice(2);
if (
	!process.send ||
	!cwd ||
	dirname(cwd) !== import.meta.dirname ||
	!/^\.page-[\w-]{6}$/.test(basename(cwd)) ||
	!/^[a-f0-9]{64}$/.test(revision)
)
	throw new Error("Expected isolated page process");
const scope = { family: "operation-family", agentId: "product", subject: "sandbox-agent", cwd, revision };
const target = `page:${revision}`;
const input = { compositionId: "Intro" };
const digest = operationDigest(input);
const model = {
	id: "offline",
	provider: "fake",
	api: "openai-responses",
	name: "Fake",
	input: ["text" as const],
	reasoning: false,
	baseUrl: "https://model.invalid",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};
const name = "render_remotion_video";
if (process.env.PI_SQUARE_DURABLE_ROLE === "host") {
	const authorized = (key: { target: string; digest: string; callId: string }) =>
		key.target === target && key.digest === digest && key.callId === "render-call";
	const approvals = createDurableApprovalGate((owner, item) => owner.revision === revision && authorized(item));
	let provision = process.env.PI_SQUARE_DURABLE_EPOCH === "1";
	serveDurableHost(scope, {
		...approvals,
		attach(epoch, control, worker) {
			const ops = createDurablePageOperationHost(control, {
				...scope,
				epoch,
				directory: join(cwd, "receipts"),
				provision,
				currentEpoch: () => (control.signal.aborted ? 0 : epoch),
				authorize: authorized,
				approve: (key, _input, signal) => approvals.request(control, scope, key, signal),
			});
			provision = false;
			return {
				close: () => ops.close(),
				handlers: {
					...hostModelHandlers(worker, {
						model,
						revoked: control.signal,
						authorized: () => !control.signal.aborted,
						resolveCredential: async () => "offline",
						stream(_model, context) {
							const last = context.messages.at(-1);
							const stream = createAssistantMessageEventStream();
							const message = createAssistantMessage({
								api: model.api,
								provider: model.provider,
								model: model.id,
							});
							const tools = context.tools?.map((t) => t.name) ?? [];
							appendFileSync(join(cwd, "requests"), `${last?.role}\n`, { flush: true });
							if (last?.role === "user") {
								if (
									!JSON.stringify(last.content).includes("[sample]") ||
									!tools.includes("tool_search") ||
									tools.includes(name)
								)
									throw new Error("Missing attachment or invalid initial catalog");
								message.content.push({
									type: "toolCall",
									id: "activate",
									name: "tool_search",
									arguments: { query: `select:${name}` },
								});
								message.stopReason = "toolUse";
							} else if (
								last?.role === "toolResult" &&
								last.toolName === "tool_search" &&
								!last.isError &&
								tools.includes(name)
							) {
								message.content.push({ type: "toolCall", id: "render-call", name, arguments: input });
								message.stopReason = "toolUse";
							} else if (
								last?.role === "toolResult" &&
								last.toolName === name &&
								last.toolCallId === "render-call"
							) {
								if (!last.isError && !JSON.stringify(last.content).includes("Rendered Remotion composition"))
									throw new Error("Unverified result");
								message.content.push({ type: "text", text: last.isError ? "Not rendered" : "Final answer" });
								message.stopReason = "stop";
							} else throw new Error("Unexpected frame");
							stream.push({ type: "done", reason: message.stopReason, message });
							return stream;
						},
					}),
					"operation.start": ({ input, ...key }) => ops.start(key, input),
					"operation.get": async (key, ctx) => {
						const result = await ops.get(key, ctx.signal);
						if (ctx.executionId === "parked" || result.status === "succeeded")
							await control.request("interaction", {
								interactionId: key.operationId,
								question: ctx.executionId === "parked" ? "parked" : "recorded",
							});
						return result;
					},
					"operation.cancel": (key, ctx) => ops.cancel(key, ctx.signal),
				},
			};
		},
		async dispose() {},
	});
} else if (process.env.PI_SQUARE_DURABLE_ROLE === "worker") {
	// 测试进程不继承父 execArgv；只加载固定的产品夹具，声明从 Worker 专用管道读取。
	register();
	const { operationProduct } = await import("./operation-product.js");
	const bytes = await readDurableWorkerInput();
	const installed: AgentPluginToolContribution = JSON.parse(new TextDecoder().decode(bytes));
	bytes.fill(0);
	if (
		!installed ||
		operationDigest(installed) !== revision ||
		!installed.handlerId ||
		!installed.id ||
		!installed.parameters
	)
		throw new Error("Invalid contribution");
	const provider = workerModelStream();
	serveDurableWorker(scope, {
		handlers: provider.handlers,
		createBackend(host, attachControl) {
			const { runtime, product, plugin, parameters } = operationProduct(cwd, scope.family, "parked", installed);
			return createDurableSessionBackend({
				directory: join(cwd, "sessions"),
				bind: async () => ({
					...scope,
					sessionId: scope.family,
					attachControl,
					model: runtime,
					product: { acquire: product, restore: product },
					stream: provider.bind(host),
					read: {
						name: "read",
						label: "Read",
						description: "Read",
						inputSchema: Type.Object({}),
						async execute() {
							throw new Error("Direct read unavailable");
						},
					},
					operations: {
						subject: scope.subject,
						tools: [{ name, description: "Managed render", parameters, target, plugin }],
						start: (key, input) =>
							host.request("operation.start", { ...key, input }, { deadline: Date.now() + 180000 }),
						get: (key) => host.request("operation.get", key),
						cancel: (key) => host.request("operation.cancel", key),
						async wait(key, signal) {
							await host.request("operation.get", key, { executionId: "parked" });
							await waitForDurablePageOperation(host, key, signal);
						},
					},
					async dispose() {},
				}),
			});
		},
	});
} else throw new Error("Invalid page process role");
