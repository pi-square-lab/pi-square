import { link, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { createSession } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase, openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createAssistantMessage } from "@pi-square/ai";
import type {
	ConversationAgentMessageRecord,
	ConversationUserMessageRecord,
} from "@pi-square/runtime-core/conversation";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDurableLedgerBackend, durableFamilyPath, readDurableLedgerDocument } from "../src/index.js";
import { acquireFamily } from "../src/storage/lease.js";
import { openQueue, sessionId } from "./queue-fixture.js";

const user: ConversationUserMessageRecord = {
	id: "post",
	turnId: "turn",
	kind: "user",
	author: { kind: "user", id: "writer" },
	timestamp: 123,
	message: { role: "user", content: "hello", timestamp: 123 },
	attachments: [
		{ kind: "file", path: "folder/report" },
		{ kind: "image", path: "image.png" },
	],
};
const agent: ConversationAgentMessageRecord = {
	id: "reply",
	turnId: "turn",
	kind: "agent",
	author: { kind: "agent", id: "reviewer", agentId: "profile" },
	timestamp: 456,
	message: {
		...createAssistantMessage({ provider: "offline", model: "test", api: "openai-responses" }, { timestamp: 456 }),
		content: [{ type: "text", text: "received" }],
	},
};

async function fixture(subdirectory = "ledger") {
	const root = await mkdtemp(join(import.meta.dirname, ".ledger-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, subdirectory);
	const grant = new AbortController();
	const binding = { directory, sessionId, cwd: root, agentId: "host", revision: "v1", signal: grant.signal };
	const path = durableFamilyPath(directory, sessionId);
	const request = {
		sessionId,
		cwd: root,
		sessionDir: directory,
		executionMode: "sandbox" as const,
		getSessionId: () => sessionId,
	};
	async function open(sessionPath?: string, options = binding) {
		const assembly = await createDurableLedgerBackend(options).createAssembly({ ...request, sessionPath });
		onTestFinished(() => assembly.lifecycle.dispose());
		return assembly;
	}
	return { root, directory, grant, binding, path, request, open };
}

it("深路径账本的用户消息、路由元数据、成员回复经 Pi 事务确认，冷开和重复提交不改动原标识或版本", async () => {
	const { open, path, binding } = await fixture(join("team-".repeat(20), "ledger-".repeat(14)));
	const first = await open();
	expect(first.lifecycle.sessionPath).toBe(path);
	expect(first.modelView.readCurrentModel()).toBeUndefined();
	expect(first.modelView.readAvailableModels()).toEqual([]);
	expect(first.queueController).toBeUndefined();
	expect(first.toolController).toBeUndefined();
	await expect(first.corePorts.turnControl.prompt({ text: "blocked" })).rejects.toThrow(/Unsupported/);
	await expect(first.historyController.forkSession("post")).rejects.toThrow(/Unsupported/);
	await expect(open(path)).rejects.toThrow(/writer/);
	await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow(/writer/);
	const writer = first.conversationController!;
	await expect(Promise.all([writer.appendMessage(user), writer.appendMessage(user)])).resolves.toEqual([
		{ entryId: user.id },
		{ entryId: user.id },
	]);
	const data = { audience: ["reviewer"] };
	const added = first.metadataController!.appendEntry("routing", data);
	data.audience.push("not-committed");
	await added;
	const custom = first.conversationView!.readDocument().entries[1];
	expect(custom.id).toMatch(/^[a-f0-9-]{36}$/);
	await writer.appendMessage(agent);
	await expect(writer.appendMessage({ ...user, attachments: [] })).rejects.toThrow(/already exists/);
	await expect(writer.appendMessage({ ...user, message: { ...user.message, content: "different" } })).rejects.toThrow(
		/already exists/,
	);
	await expect(writer.appendMessage({ ...agent, author: { ...agent.author, id: "other" } })).rejects.toThrow(
		/already exists/,
	);
	expect(first.corePorts.stateReader.readState()).toMatchObject({
		messageCount: 2,
		isStreaming: false,
		activeToolNames: [],
	});
	const document = first.conversationView!.readDocument();
	expect(document).toMatchObject({
		identity: { sessionId, agentId: binding.agentId, cwd: binding.cwd },
		revision: 3,
		activeLeafId: agent.id,
		entries: [
			{ ...user, type: "message", timestamp: new Date(user.timestamp).toISOString(), parentId: null },
			{ type: "custom", id: custom.id, customType: "routing", data: { audience: ["reviewer"] }, parentId: user.id },
			{ ...agent, type: "message", timestamp: new Date(agent.timestamp).toISOString(), parentId: custom.id },
		],
	});
	await first.lifecycle.dispose();
	const before = await readFile(path);
	await expect(readDurableLedgerDocument(binding, path)).resolves.toEqual(document);
	expect(await readFile(path)).toEqual(before);
	const second = await open(path);
	await second.conversationController!.appendMessage(user);
	expect(second.conversationView!.readDocument()).toEqual(document);
	const pending = second.metadataController!.appendEntry("completion", { ok: true });
	const close = second.lifecycle.dispose();
	await expect(second.conversationController!.appendMessage(agent)).rejects.toThrow(/closed/);
	await Promise.all([pending, close]);
	const preview = await readDurableLedgerDocument(binding, path);
	expect(preview.revision).toBe(4);
	expect(preview.entries.at(-1)).toMatchObject({ parentId: agent.id, type: "custom", customType: "completion" });
});

it.each([false, true])("账本关闭失败时保留写权，确认关闭后只恢复原提交（写入失败=%s）", async (writeFailure) => {
	const { open, path, binding } = await fixture();
	const first = await open();
	await first.conversationController!.appendMessage(user);
	const committed = first.conversationView!.readDocument();
	const close = vi
		.spyOn(NodeSqliteDatabase.prototype, "close")
		.mockRejectedValueOnce(new Error("ledger close failed"));
	try {
		if (writeFailure) {
			const commit = vi.spyOn(SqliteStorage.prototype, "commit").mockRejectedValueOnce(new Error("write failed"));
			try {
				await expect(first.conversationController!.appendMessage(agent)).rejects.toThrow("write failed");
			} finally {
				commit.mockRestore();
			}
		}
		await expect(first.lifecycle.dispose()).rejects.toThrow("ledger close failed");
		await expect(open(path)).rejects.toThrow(/writer/);
		await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow(/writer/);
		await expect(first.conversationController!.appendMessage(agent)).rejects.toThrow(/closed/);
		await expect(Promise.all([first.lifecycle.dispose(), first.lifecycle.dispose()])).resolves.toEqual([
			undefined,
			undefined,
		]);
	} finally {
		close.mockRestore();
	}
	const next = await open(path);
	expect(next.conversationView!.readDocument()).toEqual(committed);
	await next.conversationController!.appendMessage(agent);
	await next.lifecycle.dispose();
	expect((await readDurableLedgerDocument(binding, path)).revision).toBe(2);
});

it("撤权阻止在途、后续、读取及重开，释放之后新授权只见原提交", async () => {
	const { open, path, grant, binding } = await fixture();
	const first = await open();
	await first.conversationController!.appendMessage(user);
	const pending = first.conversationController!.appendMessage(agent);
	grant.abort();
	await expect(pending).rejects.toThrow();
	await expect(first.metadataController!.appendEntry("test")).rejects.toThrow();
	expect(() => first.conversationView!.readDocument()).toThrow();
	await first.lifecycle.dispose();
	await expect(open(path)).rejects.toThrow();
	await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow();
	const restored = await open(path, { ...binding, signal: new AbortController().signal });
	expect(restored.corePorts.stateReader.readMessages()).toEqual([user.message]);
});

const call = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { paths: ["report"], limit: 1 } };

it.each([
	{ stopReason: "stop", content: [call, ...agent.message.content] },
	{ stopReason: "length", content: [call, ...agent.message.content] },
	{ stopReason: "toolUse", content: [call] },
	{ stopReason: "toolUse", content: agent.message.content },
	{ stopReason: "aborted", content: agent.message.content, errorMessage: "Cancelled" },
	{
		stopReason: "error",
		content: [call, ...agent.message.content],
		errorMessage: "EOF",
		failure: { code: "AI_TRANSPORT_FAILED", message: "EOF", retryable: true, phase: "stream" },
	},
] satisfies Partial<ConversationAgentMessageRecord["message"]>[])(
	"公开助手历史保留署名、正文与 $stopReason，不写 Pi 模型或任务（$#）",
	async (reply) => {
		const { open, path, binding } = await fixture();
		const record = { ...agent, message: { ...agent.message, ...reply } };
		const first = await open();
		await first.conversationController!.appendMessage(user);
		await first.conversationController!.appendMessage(record);
		await first.lifecycle.dispose();
		const restored = await readDurableLedgerDocument(binding, path);
		expect(restored.entries[1]).toEqual({
			...record,
			type: "message",
			parentId: user.id,
			timestamp: new Date(record.timestamp).toISOString(),
		});
		const reopened = await open(path);
		await reopened.conversationController!.appendMessage(record);
		expect(reopened.conversationView!.readDocument()).toEqual(restored);
		await reopened.lifecycle.dispose();
		const storage = await openNodeSqliteStorage(path);
		try {
			const root = (await storage.scanConversations({}, 1, undefined, ctx)).items[0];
			const entries = await storage.scanEntries({ conversationId: root.id, order: "ascending" }, 4, undefined, ctx);
			expect(entries.items.map((entry) => entry.kind)).toEqual([
				"pi-square.ledger.owner",
				"pi-square.ledger.append",
				"pi-square.ledger.append",
			]);
			expect(entries.items.some((entry) => "model" in entry || "byTaskId" in entry)).toBe(false);
			expect((await storage.scanTasks({}, 1, undefined, ctx)).items).toEqual([]);
			expect((await storage.scanSubmissions({}, 1, undefined, ctx)).items).toEqual([]);
		} finally {
			await storage.close(ctx);
		}
	},
);

it("写入前拒绝伪造工具描述、工具结果、推理、无效附件与自定义类型，冷开没有残留", async () => {
	const { open, path, binding } = await fixture();
	const first = await open();
	const api = first.conversationController!;
	const error = { ...agent.message, stopReason: "error" };
	const failure = { code: "AI_TIMEOUT", message: "Timed out", retryable: true };
	for (const invalid of [
		...[
			{ id: " " },
			{ name: "" },
			{ arguments: [] },
			{ arguments: null },
			{ arguments: 1 },
			{ thoughtSignature: "private" },
			{ result: "forged" },
		].map((change) => ({
			...agent,
			message: { ...agent.message, content: [...agent.message.content, { ...call, ...change }] },
		})),
		{ ...agent, message: { ...agent.message, stopReason: "pending" } },
		{ ...agent, message: { ...agent.message, failure } },
		{ ...agent, message: { ...error, errorMessage: { raw: true } } },
		...[
			{ code: "UNKNOWN" },
			{ retryable: 1 },
			{ phase: "other" },
			{ cause: "private" },
			{ responseHeaders: { auth: "private" } },
			{ responseBodyPreview: "private" },
		].map((change) => ({
			...agent,
			message: { ...error, failure: { ...failure, ...change } },
		})),
		{ ...agent, message: { ...agent.message, role: "toolResult" } },
		{ ...agent, message: { ...agent.message, content: [{ type: "thinking", thinking: "private" }] } },
		{ ...user, message: { ...user.message, content: [{ type: "text", text: "unverified" }] } },
		{ ...user, attachments: [{ kind: "unknown", path: "ref" }] },
		{ ...user, timestamp: Number.MAX_SAFE_INTEGER },
		{ ...user, author: { kind: "agent", id: "fake" } },
	])
		await expect(api.appendMessage(invalid as typeof agent | typeof user)).rejects.toThrow(/Invalid/);
	await expect(first.metadataController!.appendEntry(" ", {})).rejects.toThrow(/Invalid/);
	await first.lifecycle.dispose();
	expect((await readDurableLedgerDocument(binding, path)).entries).toEqual([]);
});

it("错根、错身份、错代、缺少发布凭证和未知标记均不打开、不替换已有族", async () => {
	const { open, binding, request, root, directory, path } = await fixture();
	const backend = createDurableLedgerBackend(binding);
	for (const mismatch of [{ sessionId: "wrong" }, { sessionDir: root }, { cwd: directory }])
		await expect(backend.createAssembly({ ...request, ...mismatch })).rejects.toThrow(/request/);
	await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow();
	expect(await readdir(root)).toEqual([]);
	const first = await open();
	await first.lifecycle.dispose();
	await expect(open()).rejects.toThrow();
	await expect(acquireFamily(directory, sessionId, path)).rejects.toThrow(/ledger/);
	await expect(acquireFamily(directory, "different")).rejects.toThrow(/ledger/);
	const before = await readFile(path);
	for (const mismatch of [{ revision: "v2" }, { agentId: "other" }]) {
		await expect(open(path, { ...binding, ...mismatch })).rejects.toThrow(/owner/);
		await expect(readDurableLedgerDocument({ ...binding, ...mismatch }, path)).rejects.toThrow(/owner/);
	}
	await expect(readDurableLedgerDocument({ ...binding, cwd: directory }, path)).rejects.toThrow(/owner/);
	await expect(readDurableLedgerDocument({ ...binding, sessionId: "other" }, path)).rejects.toThrow(/path/);
	const marker = join(dirname(path), "format.json");
	const proof = JSON.parse(await readFile(marker, "utf8"));
	expect(proof.format).toBe("pi-square.pi-ledger/1");
	await rename(marker, `${marker}.unpublished`);
	await expect(open(path)).rejects.toThrow();
	for (const format of ["pi-square.pi-durable/1", "pi-square.pi-durable/2", "pi-square.pi-ledger/2"]) {
		await writeFile(marker, JSON.stringify({ ...proof, format }));
		await expect(open(path)).rejects.toThrow(/format/);
		await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow(/format/);
	}
	expect(await readFile(path)).toEqual(before);
});

it.each([false, true])("旧族（上下文授权：%s）不接管、不另建账本", async (context) => {
	const { directory, open, path, binding } = await fixture();
	const original = await openQueue(directory, context ? { contextDelivery: new AbortController() } : {});
	await original.host.close();
	const before = await readFile(path);
	await expect(open(path)).rejects.toThrow(/root/);
	await expect(open()).rejects.toThrow(/root/);
	await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow(/root/);
	expect(await readFile(path)).toEqual(before);
});

it("控制锁新增物理别名后拒绝读写并保留唯一的已提交记录", async () => {
	const { open, path, root, binding } = await fixture();
	const first = await open();
	await first.conversationController!.appendMessage(user);
	const alias = join(root, "alias.lock");
	await link(join(dirname(path), "writer.lock"), alias);
	await expect(first.conversationController!.appendMessage(agent)).rejects.toThrow(/alias/);
	expect(() => first.conversationView!.readDocument()).toThrow(/unavailable/);
	await first.lifecycle.dispose();
	await rm(alias);
	expect((await readDurableLedgerDocument(binding, path)).revision).toBe(1);
});

it("失去族标记后拒绝读写，恢复标记也不能让旧写者重新取得授权", async () => {
	const { open, path, binding } = await fixture();
	const first = await open();
	const marker = join(dirname(path), "format.json");
	await rename(marker, `${marker}.missing`);
	await expect(first.conversationController!.appendMessage(user)).rejects.toThrow();
	await rename(`${marker}.missing`, marker);
	expect(() => first.conversationView!.readDocument()).toThrow(/unavailable/);
	await first.lifecycle.dispose();
	expect((await readDurableLedgerDocument(binding, path)).revision).toBe(0);
});

it.each([
	["foreign", { body: "unverified" }, /Unexpected Durable ledger entry/],
	[
		"pi-square.ledger.append",
		{
			version: 1,
			revision: 2,
			parentId: "post",
			command: {
				type: "message.append",
				record: {
					...agent,
					message: { ...agent.message, content: [{ ...call, thoughtSignature: "private" }] },
				},
			},
		},
		/Invalid Durable ledger append/,
	],
	["pi-square.ledger.append", { version: 2, revision: 2, parentId: "post" }, /Invalid Durable ledger revision/],
	["pi-square.ledger.append", { version: 1, revision: 2, parentId: null }, /Invalid Durable ledger revision/],
	[
		"pi-square.ledger.append",
		{ version: 1, revision: 2, parentId: "post", command: { type: "session.name.set", name: "unverified" } },
		/Invalid Durable ledger append/,
	],
] as const)("原生异常记录 %s 使离线预览和在线重开一起失败，不交付未核实正文", async (kind, data, failure) => {
	const { open, path, binding } = await fixture();
	const first = await open();
	await first.conversationController!.appendMessage(user);
	await first.lifecycle.dispose();
	const storage = await openNodeSqliteStorage(path);
	const session = createSession(storage);
	try {
		const root = (await storage.scanConversations({}, 1, undefined, ctx)).items[0];
		await session.commit((tx) => tx.appendEntry(root.id, { kind, data: copyJson(data) }), ctx);
	} finally {
		await session.close(ctx);
	}
	await expect(readDurableLedgerDocument(binding, path)).rejects.toThrow(failure);
	await expect(open(path)).rejects.toThrow(failure);
});
