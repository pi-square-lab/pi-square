import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { createManagedDesktopProject } from "./managed-project.js";

async function provider() {
	const calls: string[] = [];
	const server = createServer(async (req, res) => {
		let input = "";
		for await (const chunk of req) input += chunk;
		if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer isolated")
			return res.writeHead(403).end();
		calls.push(input);
		const n = calls.length;
		const text = `result-${n}`;
		const tool = input.includes("use-tool") && [4, 6].includes(n);
		const item = tool
			? {
					type: "function_call",
					name: "read_project_file",
					id: `fc_${n}`,
					call_id: `call_${n}`,
					arguments: "{}",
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
				? [{ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: "{}" }]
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

it("Desktop 受信多轮会话经独立入口恢复，换主体、撤权不泄露离线历史或回退 Kernel", async () => {
	const { calls, model } = await provider();
	const cwd = await mkdtemp(join(import.meta.dirname, ".managed-"));
	const entries = join(cwd, "entries"),
		directory = join(cwd, "sessions");
	const runtimes: DesktopRuntimeHost[] = [];
	onTestFinished(async () => {
		for (const runtime of runtimes) await runtime.close();
		await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
	});
	await mkdir(directory);
	await writeFile(join(cwd, "notes.txt"), "private-content");
	for (const name of ["text-host", "text-worker", "durable-directory"]) {
		await promisify(execFile)(process.execPath, [
			resolve(import.meta.dirname, "../../../../cli-host/scripts/compile-standalone.mjs"),
			"--entry",
			name,
			"--outfile",
			join(entries, `${name}.mjs`),
		]);
	}
	const a = new AbortController(),
		b = new AbortController();
	let revokeDuringMerge = false;
	function open(subject = "user", provision = false) {
		const durable = createManagedDesktopProject({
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
			readApproval: { title: "读取文件", message: "允许读取已绑定的项目文件？" },
		});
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
	revokeDuringMerge = true;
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
