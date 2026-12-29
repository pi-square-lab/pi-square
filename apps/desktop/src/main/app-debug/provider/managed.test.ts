import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { ApplicationCacheService } from "../../cache/application-cache-service.js";
import { compileManagedEntries, runManagedProbe } from "./managed.js";
import { runManagedConversation } from "./managed-conversation.js";
import { createManagedDefinition, isManagedDebugProfile, managedInput } from "./managed-definition.js";

const key = "local/text";
const fixtureKey = "synthetic-credential-for-loopback";
let root: string;
beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "managed-model-"));
	await compileManagedEntries(root, resolve(import.meta.dirname, "../../../.."), AbortSignal.timeout(60000));
}, 90000);
afterAll(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

function reply(res: ServerResponse) {
	const item = {
		type: "message",
		id: "msg-local",
		status: "completed",
		role: "assistant",
		content: [{ type: "output_text", text: "OK", annotations: [] }],
	};
	const reasoning = {
		type: "reasoning",
		id: "rs_local",
		summary: [{ type: "summary_text", text: "synthetic-private-reasoning" }],
	};
	const events = [
		{ type: "response.output_item.added", output_index: 1, item: { ...reasoning, summary: [] } },
		{ type: "response.output_item.done", output_index: 1, item: reasoning },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "OK" },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: "resp-local",
				object: "response",
				status: "completed",
				output: [],
				usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
			},
		},
	];
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
	res.end("data: [DONE]\n\n");
}

async function fixture(handle: (response: ServerResponse) => void = reply) {
	const hits: { url?: string; auth: boolean; body: string; selected: boolean }[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		hits.push({
			url: req.url,
			auth: req.headers.authorization === `Bearer ${fixtureKey}`,
			body,
			selected: req.headers["x-test-provider"] === "local",
		});
		handle(res);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing fixture port");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	const cache = new ApplicationCacheService(root).namespace("model-probe");
	const controller = new AbortController();
	const options = {
		entries: root,
		cache,
		modelKey: key,
		signal: controller.signal,
		hostInput: async () =>
			Buffer.from(JSON.stringify({ provider: "local", modelId: "text", baseUrl, apiKey: fixtureKey, env: {} })),
	};
	return { options, hits, cache, controller, baseUrl };
}

describe("受管模型验收", () => {
	it("两代桌面宿主复用原路径和回执，只向回环发送两次合成请求", async () => {
		const { options, hits, cache, baseUrl } = await fixture();
		const result = await runManagedConversation({
			cache,
			signal: options.signal,
			desktopRoot: resolve(import.meta.dirname, "../../../.."),
			baseUrl,
			headers: { "X-Test-Provider": "local" },
			resolveCredential: async () => fixtureKey,
			useProxy: false,
		});
		expect(result).toMatchObject({ status: "reopened", sameTurn: true, messages: 4, input: 20, output: 4 });
		expect(hits).toHaveLength(2);
		expect(hits.every((hit) => hit.auth && hit.selected && hit.url === "/v1/responses")).toBe(true);
		expect(hits[1].body).toContain("Reply with OK only.");
		expect(hits[1].body).not.toContain("synthetic-private-reasoning");
		expect(JSON.stringify(result)).not.toContain(fixtureKey);
		expect(await readdir(cache.temporaryRootDir)).toEqual([]);
	}, 60000);
	it("通过 Host 请求一次，换代后重开并复用原回执，清理临时库", async () => {
		const { options, hits, cache } = await fixture();
		const result = await runManagedProbe(options);
		expect(result).toMatchObject({
			status: "reopened",
			sameTurn: true,
			modelKey: key,
			messages: 2,
			usage: { input: 10, output: 2 },
		});
		expect(JSON.stringify(result)).not.toContain(fixtureKey);
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ url: "/v1/responses", auth: true });
		expect(hits[0].body).not.toContain(fixtureKey);
		expect(JSON.parse(hits[0].body)).toMatchObject({ model: "text", max_output_tokens: 64 });
		expect(await readdir(cache.temporaryRootDir)).toEqual([]);
	}, 45000);
	it("撤权立即断开静默请求且不重发", async () => {
		let close!: () => void;
		const closed = new Promise<void>((done) => {
			close = done;
		});
		const { options, controller, hits } = await fixture((res) => {
			res.once("close", close);
			controller.abort();
		});
		await expect(runManagedProbe(options)).rejects.toMatchObject({ code: "DEBUG_MANAGED_ABORTED" });
		await closed;
		expect(await readdir(options.cache.temporaryRootDir)).toEqual([]);
		expect(hits).toHaveLength(1);
	}, 30000);
	it("拒绝跳转，不能换目标或重发", async () => {
		const { options, hits } = await fixture((res) => {
			res.writeHead(307, { location: "/elsewhere" });
			res.end();
		});
		await expect(runManagedProbe(options)).rejects.toMatchObject({ code: "DEBUG_MANAGED_TURN_FAILED" });
		expect(hits).toHaveLength(1);
	}, 30000);
	it("启动数据绑定错误时不得访问任何端点", async () => {
		const { options, hits } = await fixture();
		await expect(runManagedProbe({ ...options, modelKey: "local/other" })).rejects.toMatchObject({
			code: "DEBUG_MANAGED_START_FAILED",
		});
		expect(hits).toHaveLength(0);
	}, 30000);
	it("只选择同一启用服务商的保险库引用，不从环境或停用配置取密钥", () => {
		const provider = {
			api: "openai-responses",
			credentialRef: "local-ref",
			baseUrl: "https://example.invalid",
			models: [{ id: "text" }],
		};
		const env = { OPENAI_API_KEY: "unrelated" };
		const resolveInput = (config: typeof provider & { disabled?: boolean; headers?: Record<string, string> }) =>
			managedInput(
				key,
				{ provider: () => config, credential: (ref) => (ref === "local-ref" ? fixtureKey : undefined) },
				undefined,
				env,
			);
		expect(JSON.parse(resolveInput(provider).toString())).toMatchObject({
			apiKey: fixtureKey,
			baseUrl: "https://example.invalid/v1",
			env: {},
		});
		for (const header of ["Host", "Authorization", "Cookie", "Proxy-Authorization"])
			expect(() => resolveInput({ ...provider, headers: { [header]: "synthetic" } })).toThrow();
		for (const invalid of [
			{ ...provider, disabled: true },
			{ ...provider, credentialRef: "" },
			{ ...provider, models: [] },
			{ ...provider, baseUrl: "http://example.invalid" },
		])
			expect(() => resolveInput(invalid)).toThrow();
	});
	it.each([
		{ api: "openai-codex-responses", input: ["text"] },
		{ api: "openai-responses", input: ["image"] },
	])("拒绝退役端点或非文本模型 %o", ({ api, input }) => {
		const provider = () => ({
			api,
			baseUrl: "https://example.invalid",
			credentialRef: "test",
			models: [{ id: "text", api: "openai-responses", input }],
		});
		expect(() => managedInput(key, { provider, credential: () => fixtureKey }, undefined, {})).toThrow();
	});
	it("读取代理时撤销也释放监听与独占槽", async () => {
		let listeners = 0;
		const definition = createManagedDefinition({
			cache: new ApplicationCacheService(root).namespace("model-probe"),
			credential: () => undefined,
			provider: () => undefined,
			proxy: () => new Promise(() => {}),
			watch: () => {
				listeners++;
				return () => {
					listeners--;
				};
			},
		});
		for (let i = 0; i < 2; i++) {
			const controller = new AbortController();
			const task = definition.run({ modelKey: key }, { source: "local-server", signal: controller.signal });
			controller.abort();
			await expect(task).rejects.toMatchObject({ code: "DEBUG_MANAGED_ABORTED" });
			expect(listeners).toBe(0);
		}
	}, 2000);
	it("双轮 Debug 拒绝其他模型、任意提示与认证覆写", async () => {
		const definition = createManagedDefinition(
			{
				cache: new ApplicationCacheService(root).namespace("model-probe"),
				credential: () => undefined,
				provider: () => undefined,
				proxy: async () => undefined,
				watch: () => () => undefined,
			},
			true,
		);
		expect(() => definition.validateInput({ modelKey: key })).toThrow();
		await expect(definition.run({ modelKey: key }, { source: "local-server" })).rejects.toMatchObject({
			code: "DEBUG_INVALID_INPUT",
		});
		for (const name of ["headers", "prompt", "apiKey", "baseUrl"])
			expect(() => definition.validateInput({ modelKey: "DS/deepseek-flash", [name]: "blocked" })).toThrow();
	});
	it("不接受请求里的 URL、凭据和提示词，只允许隔离 Debug 实例", () => {
		const env = { PI_SQUARE_CONFIG_DIR: ".pi-square-ui-debug-abc12345", PI_SQUARE_UI_VERIFICATION: "1" };
		expect(isManagedDebugProfile(false, env)).toBe(true);
		expect(isManagedDebugProfile(true, env)).toBe(false);
		expect(isManagedDebugProfile(false, { ...env, PI_SQUARE_CONFIG_DIR: ".pi-square-ui-fresh-abc12345" })).toBe(
			false,
		);
		expect(isManagedDebugProfile(false, {})).toBe(false);
		const definition = createManagedDefinition({
			cache: new ApplicationCacheService(root).namespace("model-probe"),
			credential: () => undefined,
			provider: () => undefined,
			proxy: async () => undefined,
			watch: () => () => undefined,
		});
		expect(definition.validateInput({ modelKey: key })).toEqual({ modelKey: key });
		for (const field of ["apiKey", "baseUrl", "prompt", "entries"])
			expect(() => definition.validateInput({ modelKey: key, [field]: "invalid" })).toThrow();
	});
});
