import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createActionRpcClient, createDebugRpcClient, startActionRpcServer } from "../src/index.js";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("hono", async (original) => {
	loaded.add("hono");
	return original();
});
vi.mock("@hono/node-server", async (original) => {
	loaded.add("server");
	return original();
});

it("客户端不加载 HTTP 服务依赖；显式启动后支持回环调用，未配置 Debug 时拒绝", async () => {
	expect(loaded.size).toBe(0);
	const server = await startActionRpcServer(
		{
			search: ({ query }) => [query ?? ""],
			describe: (id) => id,
			run: (id, input, context) => ({ id, input: String(input), active: context.signal?.aborted === false }),
		},
		{ token: randomUUID() },
	);
	try {
		expect(loaded).toEqual(new Set(["hono", "server"]));
		const client = createActionRpcClient(server.endpoint);
		expect(await client.search({ query: "sample" })).toEqual(["sample"]);
		expect(await client.run("sample", "local")).toEqual({ id: "sample", input: "local", active: true });
		await expect(createDebugRpcClient(server.endpoint).search()).rejects.toMatchObject({
			code: "DEBUG_NOT_AVAILABLE",
		});
	} finally {
		await server.close();
	}
	await expect(createActionRpcClient(server.endpoint).search()).rejects.toMatchObject({
		code: "ACTION_RPC_UNREACHABLE",
	});
});
