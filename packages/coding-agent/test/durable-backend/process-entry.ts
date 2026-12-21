import { appendFileSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	createAssistantMessage,
	createAssistantMessageEventStream,
	streamSimpleOpenAIResponses,
	Type,
} from "@tengen/ai";
import { RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy } from "@tengen/runtime-core/kernel";
import {
	createNodeFileReadSession,
	createNodeHostSessionCommandEnvironment,
	createReadTool,
	writeManagedLocalFile,
} from "@tengen/runtime-node/coding";
import {
	createDurableApprovalGate,
	createMixedSessionDirectory,
	createOperationHost,
	hostModelHandlers,
	operationDigest,
	serveDurableHost,
	serveDurableWorker,
	workerModelStream,
} from "@tengen/runtime-node/durable";
import { createModelNetwork } from "@tengen/runtime-node/host";
import { StdioMcpClient } from "@tengen/runtime-node/mcp";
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
const testRoots = [import.meta.dirname, resolve(import.meta.dirname, "../../../../apps/cli-host/test")];
const desktopRoot = resolve(import.meta.dirname, "../../../../apps/desktop/src/main/agent-runtime");
if (
	role &&
	(!process.send ||
		!cwd ||
		!(
			(testRoots.includes(dirname(cwd)) && /^\.process-[\w-]{6}$/.test(basename(cwd))) ||
			(dirname(cwd) === desktopRoot && /^\.desktop-durable-[\w-]{6}$/.test(basename(cwd)))
		))
)
	throw new Error("Expected isolated IPC");
const scope = scopeFor(cwd);
const resolveScope = (family: string) =>
	/^(family|close-failure|shared-[0-9]{1,2})$/.test(family) ? { ...scope, family } : undefined;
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
const capabilities = new Map([
	["inspect", "sample:v1"],
	["publish_sample", "file:fixed:v1"],
	["foreground_sample", "process:foreground:v1"],
	["background_sample", "process:background:v1"],
	["probe_mcp", "mcp:sample:v1"],
]);
// 一个受控的独立 stdio 服务。只接受固定方法，不执行工具参数中的代码。
const mcpServer = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params}=JSON.parse(line);
 if(id===undefined)return;
 if(method!=="initialize"&&(method!=="tools/call"||params.name!=="sample"))process.exit(2);
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,serverInfo:{name:"fixture",version:"1"},capabilities:{tools:{}}}:{content:[{type:"text",text:"verified-mcp"}]};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
});`;
const target = "sample:v1";
const allowedTargets = new Set(capabilities.values());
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
	const issued = new Map<string, string>();
	const port = Number(process.argv[3]);
	const network = Number.isInteger(port) && port > 0 && port <= 65535 ? createModelNetwork({ env: {} }) : undefined;
	// 首代 Host 在启动时一次性创建收据库；后续族使用原库内带族和主体的物理键。
	const receipts = join(cwd, "receipts");
	createOperationHost({
		...scope,
		directory: receipts,
		epoch: 1,
		currentEpoch: () => 1,
		provision: process.env.TENGEN_DURABLE_EPOCH === "1",
		authorize: () => false,
		async execute(): Promise<never> {
			throw new Error("No dispatch while provisioning");
		},
	}).close();
	const approvals = createDurableApprovalGate(
		(subject, item) =>
			item.revision === subject.revision && allowedTargets.has(item.target) && item.digest === operationDigest({}),
	);
	serveDurableHost(scope, {
		resolveScope,
		...approvals,
		attach(epoch, control, worker, scope) {
			const files = createNodeFileReadSession({ cwd, sessionId: scope.family });
			const reader = createReadTool(cwd, files.sandbox);
			let current = epoch;
			let commands: ReturnType<typeof createNodeHostSessionCommandEnvironment> | undefined;
			const operations = createOperationHost({
				...scope,
				epoch,
				currentEpoch: () => current,
				directory: receipts,
				authorize: (key) => allowedTargets.has(key.target) && key.digest === operationDigest({}),
				approve: (key, _input, signal) => approvals.request(control, scope, key, signal),
				async execute(key, _input, signal) {
					appendFileSync(join(cwd, "effects"), `${key.operationId}\n`);
					if (key.target === "file:fixed:v1") {
						const path = join(cwd, "published");
						await writeManagedLocalFile({
							path,
							content: "committed",
							signal,
							authorize: async (candidate) => {
								if (current !== epoch || candidate !== path) throw new Error("Wrong sample target");
							},
						});
						return "published";
					}
					if (key.target === "mcp:sample:v1") {
						const client = new StdioMcpClient({
							name: "fixture",
							config: { cwd, command: process.execPath, args: ["-e", mcpServer] },
							timeout: 5000,
						});
						try {
							await client.initialize({
								protocolVersion: "2025-11-25",
								clientInfo: { name: "tengen-test", version: "1" },
							});
							signal.throwIfAborted();
							if (current !== epoch) throw new Error("Retired MCP binding");
							const result = await client.callTool("sample", {}, { signal });
							if (
								result.isError ||
								result.content?.[0]?.type !== "text" ||
								result.content[0].text !== "verified-mcp"
							)
								throw new Error("Invalid MCP sample");
							return "mcp-completed";
						} finally {
							await client.close();
						}
					}
					if (key.target !== target) {
						// 固定受信程序，不把模型文本传给 Shell。
						const background = key.target === "process:background:v1";
						commands ??= createNodeHostSessionCommandEnvironment({
							cwd,
							sessionId: scope.family,
							resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
							environment: () => ({ SystemRoot: process.env.SystemRoot }),
						});
						const reply = await commands.registrations[0].tool.execute({
							sessionId: scope.family,
							turnId: key.taskId,
							toolCallId: key.callId,
							signal,
							input: {
								command: "process.stdout.write('verified-child')",
								run_in_background: background,
								timeout: 5,
							},
						});
						if (!background && reply.content[0]?.type === "text" && reply.content[0].text === "verified-child")
							return "foreground-completed";
						if (background) {
							const [job] = commands.backgroundService.list();
							const result = await commands.backgroundService.wait(job.id, { maxMs: 5000 });
							if (result.snapshot?.status === "completed") return "background-completed";
						}
						throw new Error("Missing process result");
					}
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
					issued.set(key.operationId, reply.content[0].text);
					return { status: "running" };
				},
				async lookup(key) {
					// 模拟外部服务稍后恢复原操作的可核验终态，只有原键可认领。
					const output = issued.get(key.operationId);
					if (output !== undefined) return epoch === 1 ? { status: "running" } : { status: "succeeded", output };
					if (readFileSync(join(cwd, "external-receipt"), "utf8") !== key.operationId)
						return { status: "unknown" };
					return { status: "succeeded", output: "verified sample" };
				},
			});
			return {
				async close() {
					current = 0;
					await commands?.backgroundService.shutdown();
					commands?.dispose();
					operations.close();
					files.dispose();
				},
				handlers: {
					...hostModelHandlers(worker, {
						model,
						authorized: () => current === epoch,
						resolveCredential: async () => "host-only-value",
						stream(_model, ctx, options) {
							if (options?.apiKey !== "host-only-value" || options.maxRetries !== 0)
								throw new Error("Incorrect provider binding");
							if (network)
								return streamSimpleOpenAIResponses(
									{ ...model, api: "openai-responses", baseUrl: `http://127.0.0.1:${port}/v1` },
									ctx,
									{ ...options, fetch: network.fetchFor(model.provider) },
								);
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
							} else if (
								last?.role === "user" &&
								[...capabilities.keys()].some((name) => JSON.stringify(last.content).includes(name))
							) {
								const name = [...capabilities.keys()].find((key) =>
									JSON.stringify(last.content).includes(key),
								)!;
								message.content.push({
									type: "toolCall",
									name,
									id: name === "inspect" ? "original" : name,
									arguments: {},
								});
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
			await network?.dispose();
			issued.clear();
		},
	});
} else if (role === "worker") {
	const provider = workerModelStream();
	serveDurableWorker(scope, {
		resolveScope,
		handlers: provider.handlers,
		createBackend(host, attachControl, scope) {
			const runtime = new RuntimeModel({
				initialModel: model,
				initialThinkingLevel: "off",
				catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
				credentials: { resolve: async () => "remote", refreshAuth: async () => undefined },
			});
			async function product(): Promise<DurableProductLease> {
				return {
					modelBinding: await runtime.bind(),
					authorizeOperation: async (tool, _input, _signal, resource) => capabilities.get(tool.name) === resource,
					snapshot: {
						id: "test-policy-v1",
						instructions: [],
						contextProviders: [],
						contextStrategy: new PassthroughContextStrategy(),
						tokenBudget: 30000,
						reservedOutputTokens: 1000,
						observers: [],
						toolPolicy: { authorize: async ({ toolName }) => capabilities.has(toolName) },
						inputRequestPreparer: {
							async prepare(request) {
								return {
									action: "continue",
									input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
								};
							},
						},
						tools: new Map(
							[...capabilities.keys()].map((name) => [
								name,
								{
									name,
									label: name,
									description: name,
									inputSchema: Type.Object({}),
									async execute(): Promise<never> {
										throw new Error("Direct execution prohibited");
									},
								},
							]),
						),
					},
					async release() {},
				};
			}
			const backend = createDurableSessionBackend({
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
						tools: [...capabilities].map(([name, target]) => ({
							name,
							target,
							description: name,
							parameters: Type.Object({}),
						})),
						start: (key, input) =>
							host.request("operation.start", { ...key, input }, { deadline: Date.now() + 180_000 }),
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
			if (scope.family !== "close-failure") return backend;
			return {
				async createAssembly(request) {
					const assembly = await backend.createAssembly(request);
					let failures = 2;
					return {
						...assembly,
						lifecycle: {
							...assembly.lifecycle,
							async dispose() {
								if (failures-- > 0) throw new Error("Unconfirmed close");
								await assembly.lifecycle.dispose();
							},
						},
					};
				},
			};
		},
	});
}
