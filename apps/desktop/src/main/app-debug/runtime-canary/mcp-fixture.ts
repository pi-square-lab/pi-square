import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import { z } from "zod";

// 受管服务名不允许下划线。把 canary 放在工具名中，保持模型看到的完整名称不变。
const server = "runtime";
const echo = {
	name: "canary_echo",
	description: "Desktop Runtime Canary MCP echo tool",
	inputSchema: {
		type: "object",
		properties: { value: { type: "string" } },
		required: ["value"],
		additionalProperties: false,
	},
};
export const echoTool = `mcp_${server}_${echo.name}`;

export async function writeCanaryMcp(workspace: string, baseUrl: string) {
	const directory = join(workspace, CONFIG_DIR_NAME);
	await mkdir(directory, { mode: 0o700 });
	await writeFile(
		join(directory, "mcp.json"),
		JSON.stringify({ mcpServers: { [server]: { type: "http", url: `${baseUrl}/mcp` } } }),
		{ flag: "wx", mode: 0o600 },
	);
}

const rpc = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]) });
const message = z.discriminatedUnion("method", [
	rpc.extend({ method: z.literal("initialize"), params: z.object({ protocolVersion: z.string() }) }),
	rpc.extend({ method: z.literal("notifications/initialized"), id: z.never().optional() }),
	rpc.extend({ method: z.literal("tools/list") }),
	rpc.extend({
		method: z.literal("tools/call"),
		params: z.object({ name: z.literal(echo.name), arguments: z.strictObject({ value: z.string() }) }),
	}),
]);

export async function serveCanaryMcp(request: IncomingMessage, response: ServerResponse, onCall: () => void) {
	if (request.method !== "POST") return response.writeHead(405).end();
	if (request.headers.authorization !== undefined || request.headers.origin !== undefined) {
		return response.writeHead(403).end();
	}
	let body = "";
	request.setEncoding("utf8");
	for await (const chunk of request) {
		body += chunk;
		if (body.length > 16384) return response.writeHead(413).end();
	}
	let input: unknown;
	try {
		input = JSON.parse(body);
	} catch {
		return response.writeHead(400).end();
	}
	const parsed = message.safeParse(input);
	if (!parsed.success) return response.writeHead(400).end();
	const rpc = parsed.data;
	const respond = (result: unknown) =>
		response
			.writeHead(200, { "content-type": "application/json" })
			.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
	switch (rpc.method) {
		case "initialize":
			return respond({
				protocolVersion: rpc.params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "runtime-canary", version: "1.0.0" },
			});
		case "notifications/initialized":
			return response.writeHead(202).end();
		case "tools/list":
			return respond({ tools: [echo] });
		case "tools/call":
			onCall();
			return respond({
				content: [{ type: "text", text: `RUNTIME_CANARY_MCP_RESULT:${rpc.params.arguments.value}` }],
			});
	}
}
