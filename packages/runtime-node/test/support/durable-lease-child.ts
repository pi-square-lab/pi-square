import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ConversationDocument, RuntimeHostSessionAssembly, SessionEvent } from "@pi-square/runtime-core";
import { createRuntimeSessionExtensionHost, mapRuntimeSessionObservationEvent } from "@pi-square/runtime-core";
import type { ConversationDocumentCommand } from "@pi-square/runtime-core/conversation";
import {
	defineSessionExtensionEndpoint,
	defineSessionExtensionObservation,
	SessionExtensionComposition,
	sessionExtensionObservation,
} from "@pi-square/runtime-core/session-extensions";
import type { DurableSessionExtensions } from "../../src/durable.js";

export const read = defineSessionExtensionEndpoint<void, string | null>("sample", "read");
export const set = defineSessionExtensionEndpoint<string, string>("sample", "set");
export const hidden = defineSessionExtensionEndpoint<void, number>("sample", "hidden");
export const changed = defineSessionExtensionObservation<string | null>("sample", "changed");
const snapshot = (value: unknown) => typeof value === "string" || value === null;
export const registration: DurableSessionExtensions = {
	version: "sample-v1",
	endpoints: [
		{ token: read, input: (value) => value === undefined, output: snapshot },
		{
			token: set,
			input: (value) => typeof value === "string" && value.length > 0,
			output: (value) => typeof value === "string",
		},
	],
	observations: [{ token: changed, payload: snapshot, emptyPayload: null }],
	startInternalInput: true,
};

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
	const { createAssistantMessage, createAssistantMessageEventStream } = await import("@pi-square/ai");
	const {
		applyConversationDocumentCommand,
		conversationDocumentEntry,
		createEmptyConversationDocument,
		extractConversationEntryText,
	} = await import("@pi-square/runtime-core/conversation");
	await unregister();
	const cwd = process.argv[2];
	const tree = process.argv[3] === "history";
	const extensions = process.argv[3] === "extensions";
	const scratch = extensions
		? join(import.meta.dirname, "../../../../.tmp/pi-square/extensions")
		: tree
			? join(import.meta.dirname, "../../../../.tmp/pi-square/history-proxy")
			: dirname(import.meta.dirname);
	if (!cwd || dirname(cwd) !== scratch || !/^\.lease-[\w-]{6}$/.test(basename(cwd)))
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
	if (process.env.PI_SQUARE_DURABLE_ROLE === "host") {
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
			sessionExtensions: ({ family }) => (extensions && family === "first" ? registration : undefined),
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
				let history: ConversationDocument = {
					...document,
					entries,
					activeLeafId: entries.at(-1)?.id ?? document.activeLeafId,
				};
				if (tree) {
					// 先跨段，再分叉；活动叶不是数组末项。
					history = {
						...document,
						activeLeafId: "original",
						entries: ["root", "original", "other"].map((id, index) => ({
							type: "message",
							id,
							parentId: index ? "root" : null,
							timestamp: new Date(index).toISOString(),
							message: {
								role: "user",
								timestamp: index,
								content: ["a".repeat(524288), "长".repeat(50000), "other"][index],
							},
						})),
					};
				}
				function commit(cmd: ConversationDocumentCommand) {
					if (!tree) return unavailable();
					history = applyConversationDocumentCommand(history, cmd).document;
					return { leafId: history.activeLeafId };
				}
				let emit: ((event: SessionEvent) => void) | undefined;
				let state = "initial";
				const update = (value: string) => {
					state = value;
					emit?.(
						mapRuntimeSessionObservationEvent(family, {
							...sessionExtensionObservation(changed, state),
							source: "extension",
						}),
					);
					return value;
				};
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
						async navigateForEdit(entryId) {
							const entry = conversationDocumentEntry(history, entryId);
							commit({ type: "active_leaf.set", entryId: entry.parentId });
							return { text: extractConversationEntryText(entry), cancelled: false };
						},
						async switchBranch(entryId) {
							const { leafId } = commit({ type: "branch.select", entryId });
							if (!leafId) return unavailable();
							return { leafId };
						},
						async appendBranchSummary(parentId, summary, details, fromHook) {
							const entryId = `summary-${history.revision}`;
							commit({
								type: "branch_summary.append",
								entryId,
								parentId,
								summary,
								details,
								fromHook,
								timestamp: new Date(3).toISOString(),
							});
							return { entryId };
						},
						deleteMessage: async (entryId) => commit({ type: "message.delete", entryId }),
						replaceLastUserMessage: async (entryId) => commit({ type: "user_turn.replace", entryId }),
						forkSession: unavailable,
						setName: unavailable,
					},
					...(tree && family === "first" && { historyTree: true as const }),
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
								messageCount: history.entries.length,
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
						if (!extensions) return assembly;
						const endpoints = await SessionExtensionComposition.create({
							definitions: [
								{
									id: "sample",
									create: () => ({
										dispose() {
											emit = undefined;
										},
										contributions: [
											{ kind: "endpoint", token: read, handle: () => state },
											{ kind: "endpoint", token: set, handle: (value) => update(String(value)) },
											{ kind: "endpoint", token: hidden, handle: () => 1 },
										],
									}),
								},
							],
						});
						return {
							...assembly,
							extensionHost: createRuntimeSessionExtensionHost({
								endpoints,
								readInitialObservations: () => [sessionExtensionObservation(changed, state)],
							}),
							async startInternalInput() {
								update(`started:${state}`);
							},
							lifecycle: {
								...assembly.lifecycle,
								async dispose() {
									await endpoints.dispose();
									await assembly.lifecycle.dispose();
								},
							},
						};
					},
				};
			},
		});
	}
}
