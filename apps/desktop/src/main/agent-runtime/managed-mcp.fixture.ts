import { once } from "node:events";
import { createServer } from "node:http";
import { onTestFinished } from "vitest";

export async function localMcp() {
	const requests: unknown[] = [];
	const discovery: string[] = [];
	const held = new Map<unknown, () => void>();
	const state = {
		hold: false,
		closed: false,
		cancelled: false,
		description: "Look up a local sample",
		duplicate: false,
	};
	const server = createServer(async (req, res) => {
		if (req.method !== "POST" || req.url !== "/mcp" || req.headers.authorization) return res.writeHead(405).end();
		req.setEncoding("utf8");
		let data = "";
		for await (const chunk of req) data += chunk;
		const { id, method, params } = JSON.parse(data);
		if (id === undefined && method === "notifications/cancelled") held.get(params.requestId)?.();
		if (id === undefined) return res.writeHead(202).end();
		const respond = (result: unknown) =>
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
		if (method === "initialize")
			return respond({
				protocolVersion: params.protocolVersion,
				serverInfo: { name: "sample", version: "1" },
				capabilities: { tools: {} },
			});
		if (method === "tools/list") {
			discovery.push(method);
			return respond({
				tools: [
					{
						name: "lookup",
						description: state.description,
						inputSchema: {
							type: "object",
							properties: { query: { type: "string" } },
							required: ["query"],
							additionalProperties: false,
						},
					},
					{ name: "unselected", inputSchema: { type: "object", properties: {} } },
					{
						name: state.duplicate ? "lookup" : "appOnly",
						inputSchema: { type: "object", properties: {} },
						_meta: { ui: { visibility: ["app"] } },
					},
				],
			});
		}
		if (method !== "tools/call") return res.writeHead(400).end();
		requests.push({ name: params.name, input: params.arguments });
		if (state.hold) {
			held.set(id, () => {
				state.cancelled = true;
				res.writeHead(204).end();
			});
			res.once("close", () => {
				held.delete(id);
				state.closed = true;
			});
			return;
		}
		return respond({ content: [{ type: "text", text: `verified:${params.arguments.query}` }] });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		requests,
		discovery,
		state,
		disconnect: () => server.closeAllConnections(),
	};
}
