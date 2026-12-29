import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CompactionEntry } from "@earendil-works/pi-durable";
import { type Context, Type } from "@pi-square/ai";
import { type RuntimeDocumentParticipantContext, RuntimeHost, RuntimeModel } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { createDurableSessionBackend, readDurableHistory, readDurableHistoryWindow } from "../src/index.js";
import { openQueue, reply, sessionId } from "./queue-fixture.js";

async function workspace() {
	const root = resolve(import.meta.dirname, "../../../.tmp/pi-square/metadata");
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, "session-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

it("在原会话追加自定义条目、标记与清除标签，离线可读且重开后能续问", async () => {
	const directory = await workspace();
	const { host, session, calls } = await openQueue(directory);
	onTestFinished(() => host.close());
	const path = session.sessionPath;
	if (!path) throw new Error("Missing session path");
	const first = { text: "first", messageId: "one" };
	const receipt = await session.prompt(first);
	expect(receipt.status).toBe("completed");
	const before = session.readDocument();
	const target = before.entries[0].id;
	const data = { draft: { page: 1 }, optional: undefined };
	const write = session.appendMetadataEntry("draft", data);
	data.draft.page = 2;
	await write;
	// 离线投影每页 64 条；标签目标不应因首批正文已释放而丢失。
	for (let n = 0; n < 61; n++) await session.appendMetadataEntry("note", n);
	await session.setLabel(target, "bookmark");
	await session.setLabel(target, undefined);
	const document = session.readDocument();
	expect(document.revision).toBe(before.revision + 64);
	expect(document.journalVersion).toBe(before.journalVersion);
	expect([document.entries[2], ...document.entries.slice(-2)]).toMatchObject([
		{ type: "custom", customType: "draft", parentId: before.activeLeafId, data: { draft: { page: 1 } } },
		{ type: "label", targetId: target, label: "bookmark" },
		{ type: "label", targetId: target },
	]);
	expect(document.entries.at(-1)).not.toHaveProperty("label");
	expect(session.readMessages()).toHaveLength(2);
	expect(calls).toHaveLength(1);
	await host.close();
	const window = await readDurableHistoryWindow(directory, sessionId, path);
	expect(window).toMatchObject({ revision: document.revision, total: 2 });
	const reopened = await openQueue(directory, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(reopened.session.readDocument()).toEqual(document);
	await expect(reopened.session.prompt(first)).resolves.toEqual(receipt);
	await expect(reopened.session.prompt({ text: "again", messageId: "two" })).resolves.toMatchObject({
		status: "completed",
	});
	expect(reopened.calls).toHaveLength(1);
	expect(reopened.session.readDocument().entries.at(-2)?.parentId).toBe(document.activeLeafId);
	const history = reopened.session.readHistory();
	expect(history).toHaveLength(4);
	await reopened.host.close();
	expect(await readDurableHistory(directory, sessionId, path)).toEqual(history);
});

it("标签目标不存在或自定义数据不可持久化时拒绝，保留原文档和队列", async () => {
	const { session, host, calls } = await openQueue(await workspace());
	onTestFinished(() => host.close());
	const before = session.readDocument();
	await expect(session.setLabel("pi:entry:1", "unknown")).rejects.toThrow(/target/i);
	await expect(session.appendMetadataEntry("invalid", { size: Number.NaN })).rejects.toThrow(/JSON/);
	expect(session.readDocument()).toEqual(before);
	expect(session.readQueuedMessages()).toEqual({ steering: [], followUp: [] });
	await session.appendMetadataEntry("empty");
	expect(session.readDocument().entries).toMatchObject([{ type: "custom", customType: "empty", parentId: null }]);
	expect(session.readHistory()).toEqual([]);
	expect(calls).toEqual([]);
});

function recordedModel() {
	const initialModel = {
		id: "fixed",
		provider: "offline",
		name: "Fixed",
		api: "openai-responses" as const,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32000,
		maxTokens: 1024,
	};
	return new RuntimeModel({
		initialModel,
		initialThinkingLevel: "off",
		credentials: { resolve: async () => "offline", refreshAuth: async () => undefined },
		catalog: { refresh() {}, find: () => initialModel, listAvailable: () => [initialModel] },
	});
}

const read = {
	name: "read",
	label: "Read",
	description: "Read",
	inputSchema: Type.Object({}),
	async execute() {
		throw new Error("Unexpected tool");
	},
};

it("参与者 ID 在 Fork 与离线窗口恢复，关停只结算原参与者写入，不向模型披露", async () => {
	const directory = await workspace();
	const contexts: Context[] = [];
	const observed: string[] = [];
	let family: { familyId: string; familyPath: string } | undefined;
	let writer!: RuntimeDocumentParticipantContext;
	const timestamp = new Date(300).toISOString();
	const draft = { entryId: "draft-1", timestamp, customType: "draft", data: "private-note" };
	const branchPath = join(directory, "branch");
	const backend = createDurableSessionBackend({
		directory,
		forks: {
			allocate(source) {
				family = source;
				return { sessionId: "branch", path: branchPath };
			},
			resolve: (id, path) => (id === "branch" && path === branchPath ? family : undefined),
		},
		async bind(request) {
			const model = recordedModel();
			return {
				sessionId: request.sessionId!,
				cwd: directory,
				agentId: "metadata",
				revision: "r1",
				model,
				read,
				stream(_model, context) {
					contexts.push(context);
					return reply();
				},
				resources: {
					stateSource: { read: () => ({ activeToolNames: [], contextWindow: 32000, contextPercent: null }) },
					documentParticipants: request.sessionPath
						? []
						: [
								{
									initialize(_document, context) {
										writer = context;
									},
									onDocumentChanged(document) {
										const row = document.entries.at(-1);
										if (row) observed.push(row.type === "custom" ? row.customType : row.type);
									},
									async onSessionEvent(event) {
										if (event.type !== "turn.completed") return;
										await writer.appendCustomEntry({
											entryId: `assistant-turn-timing:${event.turnId}`,
											timestamp,
											customType: "pi-square.assistant_turn_timing",
											data: { startedAt: 100, endedAt: 300, durationMs: 200 },
										});
									},
									dispose: () => writer.appendCustomEntry({ ...draft, entryId: "end" }),
								},
							],
				},
				async dispose() {},
			};
		},
	});
	const host = new RuntimeHost({ sessionBackend: backend });
	onTestFinished(() => host.close());
	const open = (id: string, sessionPath?: string) =>
		host.createConversation({ sessionId: id, cwd: directory, executionMode: "sandbox", sessionPath });
	const session = await open(sessionId);
	const path = session.sessionPath!;
	const competing = await Promise.allSettled([writer.appendCustomEntry(draft), writer.appendCustomEntry(draft)]);
	expect(competing.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
	await expect(writer.appendCustomEntry({ ...draft, entryId: "pi:entry:42" })).rejects.toThrow(/identity/);
	await session.setLabel(draft.entryId, "start");
	await session.appendMetadataEntry("external");
	expect(observed).toEqual(["draft", "label", "external"]);
	await session.prompt({ messageId: "one", text: "question" });
	const history = session.readHistory();
	expect(history.at(-1)).toMatchObject({ type: "assistant_turn_timing", timestamp, timing: { durationMs: 200 } });
	const entries = session.readDocument().entries;
	expect(entries[0]).toMatchObject({ id: "draft-1", timestamp, data: "private-note" });
	const user = entries.find((entry) => entry.type === "message");
	if (!user) throw new Error("Missing first message");
	const fork = await host.forkSession(sessionId, user.id);
	await session.dispose();
	await expect(writer.appendCustomEntry({ ...draft, entryId: "late" })).rejects.toThrow(/retired/);
	const window = await readDurableHistoryWindow(directory, sessionId, path);
	expect(window.entries).toEqual(history);
	const branch = await open("branch", fork.path);
	expect(branch.readDocument().entries).toEqual(entries);
	await branch.prompt("branch only");
	await branch.dispose();
	const reopened = await open(sessionId, path);
	expect(reopened.readDocument().entries.at(-1)).toMatchObject({ id: "end" });
	await reopened.prompt("root only");
	expect(contexts).toHaveLength(3);
	expect(JSON.stringify(contexts)).not.toContain("private-note");
	expect(JSON.stringify(contexts[2])).not.toContain("branch only");
});

it("初始化写入不提前通知未就绪的参与者，后者能直接从真实文档恢复", async () => {
	const directory = await workspace();
	const seen: string[] = [];
	const host = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				return {
					sessionId,
					cwd: directory,
					agentId: "metadata",
					revision: "r1",
					model: recordedModel(),
					read,
					stream: () => reply(),
					async dispose() {},
					resources: {
						stateSource: { read: () => ({ activeToolNames: [], contextWindow: 32000, contextPercent: null }) },
						documentParticipants: [
							{
								initialize: (_, context) =>
									context.appendCustomEntry({
										entryId: "config",
										timestamp: new Date(1).toISOString(),
										customType: "settings",
									}),
								onDocumentChanged() {},
							},
							{
								initialize(document) {
									seen.push(`init:${document.entries.at(-1)?.id}`);
								},
								onDocumentChanged(document) {
									seen.push(`update:${document.entries.length}`);
								},
							},
						],
					},
				};
			},
		}),
	});
	onTestFinished(() => host.close());
	const session = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox" });
	await session.appendMetadataEntry("after");
	expect(seen).toEqual(["init:config", "update:2"]);
});

it("压缩完成与核销之间追加元数据，原提交仍返回本次摘要", async () => {
	const directory = await workspace();
	let write: Promise<void> | undefined;
	const host = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				return {
					sessionId,
					cwd: directory,
					agentId: "metadata",
					revision: "r1",
					read,
					model: recordedModel(),
					stream: () => reply(),
					attachSession(current) {
						current.harness.observeCommits({
							advance({ changes }) {
								if (changes.some((change) => change.type === "entry" && CompactionEntry.is(change.value)))
									write = Promise.resolve().then(() => host.appendSessionMetadataEntry(sessionId, "marker"));
							},
							end() {},
						});
					},
					async dispose() {},
				};
			},
		}),
	});
	onTestFinished(() => host.close());
	const session = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox" });
	await session.prompt("first");
	await session.prompt("latest");
	const result = await session.compact();
	await write;
	expect(session.readDocument().entries.slice(-2)).toMatchObject([
		{ type: "compaction", summary: result.summary },
		{ type: "custom", customType: "marker" },
	]);
	expect(result.summary).toContain("done");
});
