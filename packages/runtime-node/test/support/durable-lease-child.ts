import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeHostSessionAssembly, SessionEvent } from "@tengen/runtime-core";

export const leaseEntry = new URL(import.meta.url);
export const scopeFor = (cwd: string, family: string) => ({
	cwd,
	family,
	agentId: "agent",
	subject: "test",
	revision: "r",
});

function unavailable(): never {
	throw new Error("Unexpected fixture command");
}

if (import.meta.main) {
	const { register } = await import("tsx/esm/api");
	const unregister = register();
	const { serveDurableHost, serveDurableWorker, hostModelHandlers, workerModelStream } = await import(
		"../../src/durable-session/index.js"
	);
	const { createAssistantMessage, createAssistantMessageEventStream } = await import("@tengen/ai");
	const { createEmptyConversationDocument } = await import("@tengen/runtime-core");
	await unregister();
	const cwd = process.argv[2];
	if (!cwd || dirname(cwd) !== dirname(import.meta.dirname) || !/^\.lease-[\w-]{6}$/.test(basename(cwd)))
		throw new Error("Expected isolated lease fixture");
	const root = scopeFor(cwd, "first");
	const holdLock = process.argv[3] === "hold-lock";
	const pool = process.argv[3] === "pool" || holdLock;
	const resolveScope = (family: string) =>
		["first", "second"].includes(family) || (pool && /^(family|branch|shared-\d{1,2})$/.test(family))
			? scopeFor(cwd, family)
			: undefined;
	const marker = (family: string, action: string) => writeFileSync(join(cwd, `${family}-${action}`), "1");
	const model = {
		id: "one",
		provider: "local",
		api: "openai-responses",
		name: "one",
		baseUrl: "",
		reasoning: false,
		input: ["text" as const],
		contextWindow: 2048,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	if (process.env.TENGEN_DURABLE_ROLE === "host") {
		let failRelease = process.argv[3] === "host-retry";
		serveDurableHost(root, {
			resolveScope,
			attach(_epoch, control, worker, { family }) {
				marker(family, "attach");
				if (pool) writeFileSync(join(cwd, `${family}-host`), String(process.pid));
				return {
					close() {
						if (failRelease) {
							failRelease = false;
							throw new Error("Simulated host release failure");
						}
						marker(family, "host-closed");
					},
					handlers: hostModelHandlers(worker, {
						model,
						authorized: () => !control.signal.aborted,
						revoked: control.signal,
						resolveCredential: async () => "synthetic",
						stream(_model, context, options) {
							const stream = createAssistantMessageEventStream();
							const message = createAssistantMessage({
								api: model.api,
								provider: model.provider,
								model: model.id,
							});
							if (context.messages[0]?.content === "hold") {
								options!.signal!.addEventListener("abort", () => marker(family, "cancelled"), { once: true });
								stream.push({ type: "start", partial: message });
							} else stream.push({ type: "done", reason: "stop", message });
							return stream;
						},
					}),
				};
			},
			async dispose() {},
		});
	} else {
		const transport = workerModelStream();
		serveDurableWorker(root, {
			resolveScope,
			handlers: transport.handlers,
			createBackend(host, _attach, { family, agentId }) {
				const rootId = pool && family === "branch" ? "family" : family;
				const familyPath = join(cwd, rootId, "session.sqlite");
				const path = rootId === family ? familyPath : join(cwd, "branch");
				let db: DatabaseSync | undefined;
				const stream = transport.bind(host);
				const document = createEmptyConversationDocument({ sessionId: family, createdAt: 1 });
				const entries =
					process.argv[3] === "large-view"
						? Array.from({ length: 72 }, (_, index) => ({
								type: "message" as const,
								id: `message-${index}`,
								parentId: index ? `message-${index - 1}` : null,
								timestamp: new Date(index).toISOString(),
								message: { role: "user", timestamp: index, content: `${index}:${"长🌊".repeat(87500)}` },
							}))
						: document.entries;
				const history = { ...document, entries, activeLeafId: entries.at(-1)?.id ?? document.activeLeafId };
				let emit: ((event: SessionEvent) => void) | undefined;
				const assembly = {
					lifecycle: {
						sessionId: family,
						agentId,
						sessionPath: path,
						async dispose() {
							if (holdLock && family === "family" && !process.connected) {
								marker(family, "disconnect");
								await new Promise<never>(() => undefined);
							}
							db?.close();
							marker(family, "worker-closed");
						},
					},
					workspaceView: { readWorkingDirectory: () => cwd },
					configurationController: { setSteeringMode: unavailable, setFollowUpMode: unavailable },
					executionController: { isBusy: () => false, reconfigure: unavailable },
					historyController: {
						navigateForEdit: unavailable,
						switchBranch: unavailable,
						appendBranchSummary: unavailable,
						deleteMessage: unavailable,
						replaceLastUserMessage: unavailable,
						forkSession: unavailable,
						setName: unavailable,
					},
					historyReader: { readHistory: () => [] },
					modelController: { selectModel: unavailable, setThinkingLevel: unavailable, refreshAuth: unavailable },
					modelView: {
						readCurrentModel: () => model,
						refreshAvailableModels: unavailable,
						readAvailableModels: () => [model],
						resolveApiKey: unavailable,
					},
					conversationView: {
						readDocument: () => history,
					},
					familyRows: () => [
						{
							id: rootId,
							familyId: rootId,
							path: familyPath,
							familyPath,
							cwd,
							firstMessage: "preview",
							modifiedAt: 1,
						},
						...(family === rootId
							? []
							: [
									{
										id: family,
										familyId: rootId,
										path,
										familyPath,
										cwd,
										firstMessage: "branch",
										modifiedAt: 2,
									},
								]),
					],
					queueController: {
						queuePersistence: "backend",
						readSteeringMode: unavailable,
						readFollowUpMode: unavailable,
						readSteeringMessages: unavailable,
						readFollowUpMessages: unavailable,
						clear: unavailable,
						readQueueState: () => ({ entries: [], paused: false }),
						readQueueSnapshot: unavailable,
						restoreQueue: unavailable,
						removeQueued: unavailable,
						reorderQueuedFollowUps: unavailable,
						enqueueContextCompaction: unavailable,
						sendQueuedNow: unavailable,
						resumeQueue: unavailable,
						readPendingMessageCount: () => 0,
						commands: {
							removeQueued: unavailable,
							recallQueued: unavailable,
							reorderQueuedFollowUps: unavailable,
							enqueueContextCompaction: unavailable,
							clear: unavailable,
						},
					},
					corePorts: {
						stateReader: {
							readMessages: () => [],
							readState: () => ({
								messageCount: entries.length,
								thinkingLevel: "off",
								isStreaming: false,
								contextPercent: null,
								contextWindow: 2048,
								activeToolNames: [],
							}),
						},
						eventStream: {
							subscribe(handler) {
								emit = handler;
								return () => {
									emit = undefined;
								};
							},
						},
						turnControl: {
							async prompt({ text }) {
								const response = stream(model, { messages: [{ role: "user", content: text, timestamp: 1 }] });
								for await (const event of response) {
									if (event.type === "start")
										emit?.({
											type: "session.lifecycle",
											phase: "agent_start",
											timestamp: 1,
											sessionId: family,
											eventId: "start",
											schemaVersion: 1,
											source: "runtime-core",
											turnId: "turn",
										});
									if (event.type === "done") return { status: "completed", turnId: family };
								}
								throw new Error("Missing response");
							},
							promptWhenAvailable: unavailable,
							continue: unavailable,
							retry: unavailable,
							abort: unavailable,
						},
					},
				} satisfies RuntimeHostSessionAssembly & { familyRows(): unknown };
				return {
					async createAssembly() {
						if (pool) {
							writeFileSync(join(cwd, `${family}-worker`), String(process.pid));
							if (rootId === "family") {
								mkdirSync(dirname(familyPath), { recursive: true });
								db = new DatabaseSync(familyPath);
								db.exec(
									"CREATE TABLE IF NOT EXISTS opens (id INTEGER PRIMARY KEY); INSERT INTO opens DEFAULT VALUES; BEGIN IMMEDIATE",
								);
							}
						}
						return assembly;
					},
				};
			},
		});
	}
}
