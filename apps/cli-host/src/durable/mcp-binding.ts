import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { convertMcpJsonSchemaToTypeBox, isMcpAppToolVisibleToModel, type McpTool } from "@pi-square/runtime-mcp";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { createMcpHttpSdkSession } from "@pi-square/runtime-node/mcp";
import { z } from "zod";

const field = z
	.string()
	.regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/)
	.refine((s) => !Object.hasOwn(Object.prototype, s) && s !== "prototype");
const description = z.string().max(1024);
const parameter = z.strictObject({
	type: z.enum(["string", "integer", "number", "boolean"]),
	description: description.optional(),
	title: z.string().max(128).optional(),
});
const schema = z
	.strictObject({
		type: z.literal("object"),
		properties: z.record(field, parameter).default({}),
		required: z.array(field).max(12).optional(),
		additionalProperties: z.literal(false).optional(),
		title: z.string().max(128).optional(),
	})
	.refine(
		(s) =>
			Object.keys(s.properties).length <= 12 && s.required?.every((k) => Object.hasOwn(s.properties, k)) !== false,
	);
const selectedTool = z.object({
	name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,35}$/),
	description: description.optional(),
	inputSchema: schema,
});
export const mcpEndpoint = z.strictObject({
	server: z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,19}$/),
	url: z
		.string()
		.max(256)
		.refine((value) => {
			const url = URL.parse(value);
			return !!url && url.href === value && /^http:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9._/-]*$/.test(value);
		}),
});
export const mcpGrant = mcpEndpoint.extend({ tool: selectedTool, provision: z.boolean() });
export type McpGrant = z.infer<typeof mcpGrant>;
export const mcpDeclaration = z.strictObject({
	server: mcpEndpoint.shape.server,
	tool: selectedTool,
	target: z.string().regex(/^mcp:[a-f0-9]{64}$/),
});
export type McpDeclaration = z.infer<typeof mcpDeclaration>;
export function declareMcp({ server, url, tool }: McpGrant): McpDeclaration {
	return { server, tool, target: `mcp:${operationDigest(["desktop-mcp-v1", server, url, tool])}` };
}
export function mcpName({ server, tool }: McpDeclaration) {
	return `mcp_${server}_${tool.name}`;
}
export function mcpInput({ tool }: McpDeclaration, input: unknown): input is Record<string, string | number | boolean> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const { properties, required } = tool.inputSchema;
	if (required?.some((key) => !Object.hasOwn(input, key))) return false;
	return (
		Object.entries(input).every(([key, value]) => {
			if (!Object.hasOwn(properties, key)) return false;
			const { type } = properties[key];
			return type === "integer"
				? Number.isSafeInteger(value)
				: type === "number"
					? Number.isFinite(value)
					: typeof value === type;
		}) && Buffer.byteLength(JSON.stringify(input)) <= 4096
	);
}
export function mcpDefinition(declaration: McpDeclaration): {
	target: string;
	definition: RuntimeToolDefinition;
	accepts(input: unknown): boolean;
} {
	const { server, tool, target } = declaration;
	return {
		target,
		accepts: (input: unknown) => mcpInput(declaration, input),
		definition: {
			name: mcpName(declaration),
			label: `${server}: ${tool.name}`,
			description: tool.description?.trim() || `Call ${server}: ${tool.name} after user approval.`,
			inputSchema: { ...convertMcpJsonSchemaToTypeBox(tool.inputSchema), additionalProperties: false },
			async execute(): Promise<never> {
				throw new Error("MCP requires a managed operation");
			},
		},
	};
}

// SDK 仅连接已确认的回环服务，不继承模型请求头或允许重定向。发现连接不能调用工具。
export async function withMcpCatalog<T>(
	endpoint: z.infer<typeof mcpEndpoint>,
	signal: AbortSignal,
	visit: (
		tools: McpGrant["tool"][],
		call: (tool: string, args: Record<string, string | number | boolean>) => Promise<unknown>,
	) => Promise<T>,
) {
	const { url, server } = mcpEndpoint.parse({ server: endpoint.server, url: endpoint.url });
	let issued = false;
	const session = createMcpHttpSdkSession({
		url: new URL(url),
		serverName: server,
		clientInfo: { name: "pi-square", version: "1" },
		timeout: 10000,
		fetch: async (target, init) => {
			if (String(target) !== url) throw new Error("MCP endpoint changed");
			const signals = init?.signal ? [signal, init.signal] : [signal];
			return fetch(target, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
		},
	});
	try {
		await session.connect();
		if (!session.getServerCapabilities()?.tools) throw new Error("MCP tools unavailable");
		const tools: McpGrant["tool"][] = [];
		const names = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < 8; page++) {
			const result = z
				.object({ tools: z.array(z.unknown()).max(256), nextCursor: z.string().min(1).optional() })
				.parse(await session.listTools(cursor));
			for (const candidate of result.tools) {
				const { name } = z.object({ name: z.string() }).parse(candidate);
				if (names.has(name)) throw new Error("Ambiguous MCP tool");
				names.add(name);
				const parsed = selectedTool.safeParse(candidate);
				if (!parsed.success || !isMcpAppToolVisibleToModel(candidate as McpTool)) continue;
				tools.push(parsed.data);
			}
			cursor = result.nextCursor;
			if (!cursor) break;
		}
		if (cursor) throw new Error("Incomplete MCP catalog");
		return await visit(tools, async (name, args) => {
			signal.throwIfAborted();
			if (issued || !tools.some((tool) => tool.name === name)) throw new Error("Invalid MCP dispatch");
			issued = true;
			return session.callTool(name, args);
		});
	} finally {
		await session.close();
	}
}
export function discoverMcp(endpoint: z.infer<typeof mcpEndpoint>) {
	return withMcpCatalog(endpoint, AbortSignal.timeout(10000), async (tools) => tools);
}
