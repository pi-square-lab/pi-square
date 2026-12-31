import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, onTestFinished } from "vitest";

export type ToolCall = { name: string; input: Record<string, unknown> };
type CompletionsApi = "openai-completions" | "openai-completions-deepseek";

export async function provider(tools: Map<number, ToolCall>, replies: Map<number, string>, authorization = "isolated") {
	return loopback(tools, replies, "openai-responses", authorization);
}

export async function completionsProvider<Api extends CompletionsApi>(
	tools: Map<number, ToolCall>,
	replies: Map<number, string>,
	api: Api,
) {
	return loopback(tools, replies, api);
}

function completionChunks(n: number, model: string, text: string, tool?: ToolCall) {
	const chunk = { id: `chatcmpl_${n}`, object: "chat.completion.chunk", created: 1, model };
	const choice = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
		...chunk,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	});
	const events = [choice({ role: "assistant" })];
	if (tool && text === "reasoning-tool") events.push(choice({ reasoning_content: "private-reasoning" }));
	if (tool) {
		const call = { index: 0, id: `call_${n}`, type: "function", function: { name: tool.name, arguments: "" } };
		events.push(choice({ tool_calls: [call] }));
		events.push(choice({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(tool.input) } }] }));
		if (text === "reasoning-tool")
			events.push(
				choice({ reasoning_details: [{ type: "reasoning.encrypted", id: call.id, data: "opaque-fixture" }] }),
			);
	} else {
		events.push(choice({ content: text }));
	}
	return [
		...events,
		choice({}, tool ? "tool_calls" : "stop"),
		{ ...chunk, choices: [], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } },
	];
}

async function loopback<Api extends "openai-responses" | CompletionsApi>(
	tools: Map<number, ToolCall>,
	replies: Map<number, string>,
	api: Api,
	authorization = "isolated",
) {
	// 每个回环实例只接受一种路由，避免掩盖协议选择错误。
	const route = api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions";
	const calls: string[] = [];
	const clients: (string | undefined)[] = [];
	const failures = new Set<number>();
	const held = new Set<number>();
	const partial = new Map<number, () => void>();
	const disconnected = new Set<number>();
	const reviews = { hold: false, requests: [] as number[], invalid: false };
	const server = createServer(async (req, res) => {
		let input = "";
		// HTTP 分块可能落在同一 Unicode 字符中间，不能逐块单独解码。
		req.setEncoding("utf8");
		for await (const chunk of req) input += chunk;
		if (req.url !== route || req.headers.authorization !== `Bearer ${authorization}`) return res.writeHead(403).end();
		clients.push(req.headers["user-agent"]);
		calls.push(input);
		const n = calls.length;
		if (failures.has(n))
			return res
				.writeHead(400, { "content-type": "application/json" })
				.end(JSON.stringify({ error: { message: "invalid request" } }));
		const review = /(?:Review|Analyze|Plan) only the supplied task\./.test(input);
		if (review) reviews.requests.push(n);
		if (held.has(n) || (review && reviews.hold)) {
			res.once("close", () => disconnected.add(n));
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
			return;
		}
		const text = review ? "private-review-output" : (replies.get(n) ?? `result-${n}`);
		const tool = review && reviews.invalid ? { name: "unexpected_tool", input: {} } : tools.get(n);
		const send = (events: readonly unknown[]) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
			res.end("data: [DONE]\n\n");
		};
		if (api !== "openai-responses") {
			let body: unknown;
			try {
				body = JSON.parse(input);
			} catch {
				return res.writeHead(400).end();
			}
			if (!body || typeof body !== "object" || !("model" in body) || typeof body.model !== "string")
				return res.writeHead(400).end();
			return send(completionChunks(n, body.model, text, tool));
		}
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
		const reasoning = tool && text === "reasoning-tool";
		const thought = {
			id: `rs_${n}`,
			type: "reasoning",
			summary: [{ type: "summary_text", text: "private-reasoning" }],
			encrypted_content: "opaque-fixture",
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
		if (partial.has(n)) {
			res.once("close", () => disconnected.add(n));
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of events.slice(0, -2)) res.write(`data: ${JSON.stringify(event)}\n\n`);
			partial.set(n, () => {
				for (const event of events.slice(-2)) res.write(`data: ${JSON.stringify(event)}\n\n`);
				res.end("data: [DONE]\n\n");
			});
			return;
		}
		if (reasoning)
			return send([
				{ type: "response.output_item.added", output_index: 0, item: { ...thought, summary: [] } },
				{ type: "response.output_item.done", output_index: 0, item: thought },
				...events.map((event) => ("output_index" in event ? { ...event, output_index: 1 } : event)),
			]);
		send(events);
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
		clients,
		failures,
		held,
		partial,
		disconnected,
		reviews,
		model: {
			provider: "local",
			id: "offline",
			api,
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
