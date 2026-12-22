import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Worker } from "node:worker_threads";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { HistoryPreview } from "../conversations/history-preview.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { createManagedDesktopProject } from "./managed-project.js";

type ToolCall = { name: string; input: Record<string, unknown> };
async function provider(tools: Map<number, ToolCall>, replies: Map<number, string>) {
	const calls: string[] = [];
	const server = createServer(async (req, res) => {
		let input = "";
		// HTTP 分块可能落在同一 Unicode 字符中间，不能逐块单独解码。
		req.setEncoding("utf8");
		for await (const chunk of req) input += chunk;
		if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer isolated")
			return res.writeHead(403).end();
		calls.push(input);
		const n = calls.length;
		const text = replies.get(n) ?? `result-${n}`;
		const tool = tools.get(n);
		const item = tool
			? {
					type: "function_call",
					name: tool.name,
					id: `fc_${n}`,
					call_id: `call_${n}`,
					arguments: JSON.stringify(tool.input),
					status: "completed",
				}
			: {
					type: "message",
					id: `msg_${n}`,
					role: "assistant",
					content: [{ type: "output_text", text, annotations: [] }],
					status: "completed",
				};
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: tool
					? { ...item, status: "in_progress", arguments: "" }
					: { ...item, status: "in_progress", content: [] },
			},
			...(tool
				? [
						{
							type: "response.function_call_arguments.delta",
							item_id: item.id,
							output_index: 0,
							delta: JSON.stringify(tool.input),
						},
					]
				: [
						{
							type: "response.content_part.added",
							item_id: item.id,
							output_index: 0,
							content_index: 0,
							part: { type: "output_text", text: "", annotations: [] },
						},
						{
							type: "response.output_text.delta",
							item_id: item.id,
							output_index: 0,
							content_index: 0,
							delta: text,
						},
					]),
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: {
					id: `resp_${n}`,
					object: "response",
					status: "completed",
					output: [],
					usage: { input_tokens: 8, output_tokens: 3 },
				},
			},
		];
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No loopback address");
	return {
		calls,
		model: {
			provider: "local",
			id: "offline",
			api: "openai-responses" as const,
			baseUrl: `http://127.0.0.1:${address.port}/v1`,
			input: ["text" as const],
			name: "Local",
			reasoning: false,
			contextWindow: 32000,
			maxTokens: 256,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	};
}

let entries: string;
beforeAll(async () => {
	entries = await mkdtemp(join(import.meta.dirname, ".managed-entries-"));
	for (const name of ["text-host", "text-worker", "durable-directory"]) {
		await promisify(execFile)(process.execPath, [
			resolve(import.meta.dirname, "../../../../cli-host/scripts/compile-standalone.mjs"),
			"--entry",
			name,
			"--outfile",
			join(entries, `${name}.mjs`),
		]);
	}
}, 60000);
afterAll(async () => {
	if (entries) await rm(entries, { recursive: true, force: true, maxRetries: 3 });
});

async function fixture() {
	const tools = new Map<number, ToolCall>();
	const replies = new Map<number, string>();
	const { calls, model } = await provider(tools, replies);
	const root = await mkdtemp(join(import.meta.dirname, ".managed-"));
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	const directory = join(root, "sessions");
	const runtimes: DesktopRuntimeHost[] = [];
	onTestFinished(async () => {
		for (const runtime of runtimes) await runtime.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await mkdir(directory);
	await writeFile(join(cwd, "notes.txt"), "private-content");
	const a = new AbortController(),
		b = new AbortController();
	let revokeDuringMerge = false;
	function project(subject = "user", provision = false, output?: string) {
		return createManagedDesktopProject({
			executionMode: "sandbox",
			entries,
			directory,
			scope: { cwd, family: "family", agentId: "coding-agent", subject, revision: "v1" },
			model,
			leases: new Map([
				["family", a.signal],
				["shared-1", b.signal],
			]),
			resolveCredential: async () => "isolated",
			useProxy: false,
			projectRead: { file: "notes.txt", provision },
			projectCreate: output ? { file: output, provision } : undefined,
			createApproval: { title: "新建产物", message: "允许新建指定文本文件？" },
			readApproval: { title: "读取文件", message: "允许读取已绑定的项目文件？" },
		});
	}
	function host(durable: ReturnType<typeof project>) {
		const runtime = new DesktopRuntimeHost({
			sessionCatalog: {
				async ownsSession() {
					if (revokeDuringMerge) a.abort();
					return false;
				},
				async listProjects() {
					return [];
				},
				async listSessions() {
					return [];
				},
				async renameSession() {
					throw new Error("Unexpected rename");
				},
				async deleteSessionArtifacts() {
					throw new Error("Unexpected delete");
				},
			},
			durable,
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel");
				},
			},
			decoratePromptRequest: async (_, r) => r,
		});
		runtimes.push(runtime);
		return runtime;
	}
	const config = { cwd, sessionDir: directory, executionMode: "sandbox" as const };
	return {
		cwd,
		directory,
		config,
		open: (...args: Parameters<typeof project>) => host(project(...args)),
		project,
		host,
		revoke: () => a.abort(),
		calls,
		tools,
		replies,
		revokeDuringMerge: () => {
			revokeDuringMerge = true;
		},
	};
}

const read = { name: "read_project_file", input: {} };
it("Desktop 受信多轮会话经独立入口恢复，换主体、撤权不泄露离线历史或回退 Kernel", async () => {
	const { cwd, directory, config, open, calls, tools, revokeDuringMerge } = await fixture();
	tools.set(4, read).set(6, read);
	const first = open("user", true);
	const s = await first.createConversation({ ...config, sessionId: "family" });
	const path = s.sessionPath!;
	expect((await s.prompt("first-message")).status).toBe("completed");
	await first.close();
	const other = open("different");
	expect(await other.resolveSessionAccess(path)).toMatchObject({ resume: false, readHistory: false });
	expect(JSON.stringify(await other.listSessions(cwd, directory))).not.toContain("first-message");
	await expect(other.readDesktopHistory(path)).rejects.toThrow();
	await expect(other.createConversation({ ...config, sessionPath: path })).rejects.toThrow();
	await other.close();
	const second = open();
	expect(await second.readDesktopHistory(path)).toHaveLength(2);
	const restored = await second.createConversation({ ...config, sessionPath: path });
	expect((await restored.prompt("next-message")).status).toBe("completed");
	expect(calls[1]).toContain("result-1");
	expect(restored.readMessages()).toHaveLength(4);
	revokeDuringMerge();
	const merged = await second.listSessions(cwd, directory);
	expect(merged.find((row) => row.path === path)?.firstMessage).toBe("");
	expect(JSON.stringify(merged)).not.toContain("result-2");
	expect(() => restored.readHistory()).toThrow();
	await second.disposeSession("family");
	await expect(second.readDesktopHistory(path)).rejects.toThrow();
	await expect(second.createConversation({ ...config, sessionId: "family" })).rejects.not.toThrow("Unexpected Kernel");
	const remaining = await second.createConversation({ ...config, sessionId: "shared-1" });
	expect((await remaining.prompt("independent")).status).toBe("completed");
	expect(calls).toHaveLength(3);
	expect(calls[2]).not.toContain("first-message");
	const approvals: string[] = [];
	const off = getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
		approvals.push(request.resolvedTarget!);
		return approvals.length === 1 ? "deny" : "allow_once";
	});
	onTestFinished(off);
	const denied = await remaining.prompt("use-tool");
	expect(denied.status).toBe("completed");
	expect(calls[3]).toContain("read_project_file");
	expect(calls[4]).toContain("function_call_output");
	expect(calls[4]).not.toContain("private-content");
	const request = { messageId: "tool-replay", text: "use-tool-again" };
	const original = await remaining.prompt(request);
	expect(original.status).toBe("completed");
	expect(calls[6]).toContain("private-content");
	expect((await remaining.prompt(request)).turnId).toBe(original.turnId);
	expect(approvals).toEqual([join(cwd, "notes.txt"), join(cwd, "notes.txt")]);
	expect(calls).toHaveLength(7);
}, 60000);

it("超帧模型回复完整交付增量、终帧和提交，重开续问不重发", async () => {
	const { config, open, calls, replies } = await fixture();
	const text = `begin-${"海🌊".repeat(24000)}-end`;
	replies.set(1, text);
	const first = open("user", true);
	const session = await first.createConversation({ ...config, sessionId: "family" });
	const path = session.sessionPath!;
	const observed: string[] = [];
	const off = session.subscribe((event) => {
		if (event.channel === "assistant") {
			if (event.type === "text_delta" && event.delta === text) observed.push("delta");
			if (event.type === "done" && JSON.stringify(event.message.content).includes(text)) observed.push("done");
		} else if (
			event.type === "conversation.message.appended" &&
			event.message.role === "assistant" &&
			JSON.stringify(event.message.content).includes(text)
		)
			observed.push("committed");
		else if (event.type === "conversation.turn.completed") observed.push("completed");
	});
	const request = { messageId: "long-answer", text: "long-reply" };
	const outcome = await session.prompt(request);
	off();
	expect(outcome.status).toBe("completed");
	expect(observed).toEqual(["delta", "done", "committed", "completed"]);
	await first.close();
	const second = open();
	const restored = await second.createConversation({ ...config, sessionPath: path });
	expect(JSON.stringify(restored.readMessages()[1]).includes(text)).toBe(true);
	expect((await restored.prompt(request)).turnId).toBe(outcome.turnId);
	expect((await restored.prompt("next")).status).toBe("completed");
	expect(calls).toHaveLength(2);
	expect(calls[1].includes(text)).toBe(true);
}, 30000);

it("多轮模型上下文超过单帧时跨代续问不截断，原键重提不二次派发", async () => {
	const { config, open, calls } = await fixture();
	const first = open("user", true);
	const session = await first.createConversation({ ...config, sessionId: "family" });
	const path = session.sessionPath!;
	const a = `input-a:${"x".repeat(74000)}🌊`;
	const b = `input-b:${"y".repeat(74000)}海`;
	expect((await session.prompt(a)).status).toBe("completed");
	await first.close();
	const second = open();
	const restored = await second.createConversation({ ...config, sessionPath: path });
	const request = { messageId: "large-context", text: b };
	const result = await restored.prompt(request);
	expect(result.status).toBe("completed");
	expect((await restored.prompt(request)).turnId).toBe(result.turnId);
	expect(calls).toHaveLength(2);
	expect(Buffer.byteLength(calls[1])).toBeGreaterThan(128 * 1024);
	expect(calls[1].includes(a) && calls[1].includes(b) && calls[1].includes("result-1")).toBe(true);
	expect(restored.readMessages()).toHaveLength(4);
}, 30000);

it("Desktop 受管预览分页走原绑定，在线复用唯一写者，离线取尾页而非 JSONL", async () => {
	const { config, open, revokeDuringMerge } = await fixture();
	const runtime = open("user", true);
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	const path = session.sessionPath!;
	for (let n = 0; n < 22; n++) expect((await session.prompt(`message-${n}`)).status).toBe("completed");
	const preview = new HistoryPreview();
	const viewer = {
		async open(): Promise<never> {
			throw new Error("Unexpected JSONL reader");
		},
	};
	const online = await preview.openSession(runtime, viewer, path);
	expect(online.history).toHaveLength(40);
	expect(online.history[0]).toMatchObject({ message: { role: "user", content: [{ text: "message-2" }] } });
	expect(online.history.at(-1)).toMatchObject({ message: { role: "assistant", content: [{ text: "result-22" }] } });
	expect(online.previewId).toBeUndefined();
	await runtime.close();
	const other = open("other");
	await expect(preview.openSession(other, viewer, path)).rejects.toThrow(/unverified|unavailable/i);
	await other.close();
	const restored = open();
	const offline = await preview.openSession(restored, viewer, path);
	expect(offline.history).toEqual(online.history);
	expect(await restored.readDesktopHistory(path)).toHaveLength(44);
	revokeDuringMerge();
	await expect(preview.openSession(restored, viewer, path)).rejects.toThrow(/unverified|unavailable/i);
}, 60000);

// 直接观察真实线程从创建到退出的重叠，不依赖复制耗时或碰巧出现 SQLITE_BUSY。
function observeReaders() {
	const state = { active: 0, peak: 0, started: 0 };
	const observe = (worker: Worker) => {
		state.started++;
		state.peak = Math.max(state.peak, ++state.active);
		worker.once("exit", () => state.active--);
	};
	process.on("worker", observe);
	onTestFinished(() => {
		process.off("worker", observe);
	});
	return state;
}

it("同目录两族快速切换：A 尾页、同族历史与 B 目录不能并发争锁", async () => {
	const { config, open, project, host, directory } = await fixture();
	const first = open("user", true);
	for (const sessionId of ["family", "shared-1"]) {
		const session = await first.createConversation({ ...config, sessionId });
		expect((await session.prompt(sessionId)).status).toBe("completed");
	}
	await first.close();
	const source = project();
	const list = () => source.listDurable(directory, { activeFamilyPaths: [], ownershipOnly: false });
	const rows = await list();
	const a = rows.find((row) => row.id === "family")!;
	const b = rows.find((row) => row.id === "shared-1")!;
	let entered!: () => void;
	const reading = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const runtime = host({
		...source,
		readDurable(row, tail) {
			const result = source.readDurable(row, tail);
			if (row.id === a.id && tail) entered();
			return result;
		},
	});
	const preview = new HistoryPreview();
	const viewer = {
		async open(): Promise<never> {
			throw new Error("Unexpected JSONL reader");
		},
	};
	const readers = observeReaders();
	const previous = preview.openSession(runtime, viewer, a.path);
	await Promise.race([previous, reading]);
	const results = await Promise.allSettled([
		previous,
		list(),
		source.readDurable(a),
		preview.openSession(runtime, viewer, b.path),
	]);
	expect(readers.peak).toBe(1);
	await expect(previous).rejects.toThrow("Session preview expired");
	expect(results[1]).toMatchObject({ status: "fulfilled", value: rows });
	expect(results[2]).toMatchObject({
		status: "fulfilled",
		value: [{ message: { content: [{ text: a.id }] } }, { message: { role: "assistant" } }],
	});
	expect(results[3]).toMatchObject({
		status: "fulfilled",
		value: { history: [{ message: { content: [{ text: b.id }] } }, { message: { role: "assistant" } }] },
	});
}, 30000);

it("排队后撤权不启动正文读取，单项失败不阻断后续目录查询", async () => {
	const { config, open, project, revoke, directory } = await fixture();
	const first = open("user", true);
	const session = await first.createConversation({ ...config, sessionId: "family" });
	expect((await session.prompt("private")).status).toBe("completed");
	await first.close();
	const source = project();
	const list = () => source.listDurable(directory, { activeFamilyPaths: [], ownershipOnly: false });
	const [row] = await list();
	const readers = observeReaders();
	// 第一项的路径不属于目标族，交给真实线程拒绝。第二项在等待时撤权，连线程也不应启动。
	const started = once(process, "worker");
	const pending = source.readDurable({ ...row, path: `${row.path}.wrong` });
	await Promise.race([started, pending]);
	const denied = source.readDurable(row, 40);
	const next = list();
	revoke();
	const results = await Promise.allSettled([pending, denied, next]);
	expect(readers.started).toBe(2);
	await expect(pending).rejects.toThrow("Desktop directory read failed");
	await expect(denied).rejects.toThrow("Desktop directory unavailable");
	expect(results[2]).toMatchObject({ status: "fulfilled", value: [{ bound: false, firstMessage: "" }] });
}, 30000);

it("受管目录最多接纳四项，关闭等在途线程退出并拒绝排队与后续查询", async () => {
	const { project, directory } = await fixture();
	const source = project();
	const controller = source.connect({});
	const readers = observeReaders();
	const query = () => source.isDurableFamilyReserved(directory, "family");
	const jobs = Array.from({ length: 5 }, query);
	const settled = Promise.allSettled(jobs);
	await expect(jobs[4]).rejects.toThrow("Desktop directory unavailable");
	await controller.close();
	expect(readers).toEqual({ active: 0, peak: 1, started: 1 });
	expect((await settled).map((item) => item.status)).toEqual(Array(5).fill("rejected"));
	await expect(query()).rejects.toThrow("Desktop directory unavailable");
}, 15000);

it("审批中替换项目文件不能把替换后的内容交给模型", async () => {
	const { cwd, config, open, calls, tools } = await fixture();
	tools.set(1, read);
	const runtime = open("user", true);
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	let swapped = false;
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			await rename(join(cwd, "notes.txt"), join(cwd, "original.txt"));
			await writeFile(join(cwd, "notes.txt"), "replacement-content");
			swapped = true;
			return "allow_once";
		}),
	);
	expect((await session.prompt("read")).status).toBe("completed");
	expect(swapped).toBe(true);
	expect(calls[1]).toContain("function_call_output");
	expect(calls[1]).not.toMatch(/replacement-content|private-content/);
}, 60000);

it("受管项目分别批准读与新建；跨代重提不补写，竞争或改绑不能覆盖", async () => {
	const { cwd, config, open, calls, tools } = await fixture();
	const output = "答复.txt";
	const file = join(cwd, output);
	const create = { name: "create_project_file", input: { content: "第一版\n" } };
	tools.set(1, read).set(2, create).set(4, create).set(6, create);
	const approvals: string[] = [];
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (request) => {
			approvals.push(`${request.capability}:${request.resolvedTarget}`);
			if (approvals.length === 4) await writeFile(file, "other writer", { flag: "wx" });
			return "allow_once";
		}),
	);
	const runtime = open("user", true, output);
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	const path = session.sessionPath!;
	const request = { messageId: "make-output", text: "generate" };
	const original = await session.prompt(request);
	expect(calls[0]).toContain("create_project_file");
	expect(calls[0]).not.toContain(output);
	expect(original.status).toBe("completed");
	expect(calls[1]).toContain("private-content");
	expect(calls[2]).toContain("created");
	expect(await readFile(file, "utf8")).toBe("第一版\n");
	expect(approvals).toEqual([`file.read:${join(cwd, "notes.txt")}`, `file.write:${file}`]);
	await runtime.close();
	const changed = open("user", false, "other.txt");
	await expect(changed.createConversation({ ...config, sessionPath: path })).rejects.toThrow();
	await changed.close();
	const next = open("user", false, output);
	const restored = await next.createConversation({ ...config, sessionPath: path });
	await rm(file);
	expect((await restored.prompt(request)).turnId).toBe(original.turnId);
	expect(calls).toHaveLength(3);
	expect(approvals).toHaveLength(2);
	await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
	await writeFile(file, "existing");
	expect((await restored.prompt("existing")).status).toBe("completed");
	expect(await readFile(file, "utf8")).toBe("existing");
	expect(calls[4]).toContain("failed");
	await rm(file);
	expect((await restored.prompt("race")).status).toBe("completed");
	expect(await readFile(file, "utf8")).toBe("other writer");
	expect(approvals).toHaveLength(4);
}, 60000);

it("精确路径查询等待原生目录时撤权，不再交付活动会话预览", async () => {
	const { config, open, revokeDuringMerge } = await fixture();
	const runtime = open("user", true);
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	expect((await session.prompt("private preview")).status).toBe("completed");
	const path = session.sessionPath!;
	expect((await runtime.resolveManagedSession(path))?.firstMessage).toBe("private preview");
	revokeDuringMerge();
	expect((await runtime.resolveManagedSession(path))?.firstMessage).toBe("");
}, 30000);

it("新建审批期间工作区被移走，明确未发布不隔离原会话", async () => {
	const { cwd, config, open, calls, tools } = await fixture();
	tools.set(1, { name: "create_project_file", input: { content: "not published" } });
	const runtime = open("user", true, "output.txt");
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	const moved = `${cwd}-moved`;
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			await rename(cwd, moved);
			return "allow_once";
		}),
	);
	expect((await session.prompt("move")).status).toBe("completed");
	expect(calls[1]).toContain("failed");
	await rename(moved, cwd);
	await expect(readFile(join(cwd, "output.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	expect((await session.prompt("after")).status).toBe("completed");
}, 60000);

it("模型不能指定路径或超出 UTF-8 字节预算，页面退出后迟到的批准不能新建", async () => {
	const { cwd, config, open, calls, tools } = await fixture();
	const name = "create_project_file";
	tools.set(1, { name, input: { content: "custom", path: "other.txt" } });
	tools.set(3, { name, input: { content: "汉".repeat(5500) } });
	tools.set(5, { name, input: { content: "would create" } });
	const runtime = open("user", true, "output.txt");
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	const broker = getDesktopSandboxAuthorizationBroker();
	const approvals: string[] = [];
	const off = broker.setInteractiveHandler(async (request) => {
		approvals.push(request.capability);
		off();
		return "allow_once";
	});
	onTestFinished(off);
	for (const prompt of ["path", "oversize", "withdraw"]) {
		expect((await session.prompt(prompt)).status).toBe("completed");
		if (prompt !== "withdraw") expect(approvals).toEqual([]);
	}
	expect(calls).toHaveLength(6);
	expect(approvals).toEqual(["file.write"]);
	for (const file of ["output.txt", "other.txt"])
		await expect(readFile(join(cwd, file))).rejects.toMatchObject({ code: "ENOENT" });
}, 60000);
