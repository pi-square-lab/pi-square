import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, onTestFinished } from "vitest";

export type ToolCall = { name: string; input: Record<string, unknown> };
export async function provider(tools: Map<number, ToolCall>, replies: Map<number, string>) {
	const calls: string[] = [];
	const failures = new Set<number>();
	const held = new Set<number>();
	const disconnected = new Set<number>();
	const server = createServer(async (req, res) => {
		let input = "";
		// HTTP 分块可能落在同一 Unicode 字符中间，不能逐块单独解码。
		req.setEncoding("utf8");
		for await (const chunk of req) input += chunk;
		if (req.url !== "/v1/responses" || req.headers.authorization !== "Bearer isolated")
			return res.writeHead(403).end();
		calls.push(input);
		const n = calls.length;
		if (failures.has(n))
			return res
				.writeHead(400, { "content-type": "application/json" })
				.end(JSON.stringify({ error: { message: "invalid request" } }));
		if (held.has(n)) {
			res.once("close", () => disconnected.add(n));
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
			return;
		}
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
		failures,
		held,
		disconnected,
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

export let entries: string;
beforeAll(async () => {
	const scratch = resolve(import.meta.dirname, "../../../../../.tmp");
	await mkdir(scratch, { recursive: true });
	entries = await mkdtemp(join(scratch, "managed-entries-"));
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
