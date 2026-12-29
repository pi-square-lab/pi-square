import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
	type Api,
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@pi-square/ai";
import { Type } from "@sinclair/typebox";
import { expect, it, onTestFinished } from "vitest";
import {
	createDurableLoopback,
	createDurablePeer,
	type DurableHandlers,
	hostModelHandlers,
	workerModelStream,
} from "../src/durable.js";

const model: Model<Api> = {
	provider: "fake",
	id: "one",
	name: "one",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const scope = { family: "one", subject: "subject", epoch: 1 };
const key = "fake/one";
const input: Context = { messages: [{ role: "user", content: "多轮🌊".repeat(22000), timestamp: 1 }] };
function latch() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { release, wait };
}
async function pair(
	handlers: DurableHandlers,
	override: DurableHandlers = {},
	additionalModels?: readonly Model<Api>[],
	childStream?: Parameters<typeof hostModelHandlers>[1]["childStream"],
	provider?: Partial<Pick<Parameters<typeof hostModelHandlers>[1], "model" | "stream" | "additionalServices">>,
) {
	const [a, b] = createDurableLoopback();
	const worker = createDurablePeer({ ...scope, role: "worker", peer: "host", transport: a, handlers });
	const revoked = new AbortController();
	const calls: Context[] = [];
	let credentials = 0;
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: {
			...hostModelHandlers(() => host, {
				model,
				additionalModels,
				childStream,
				authorized: () => true,
				revoked: revoked.signal,
				async resolveCredential() {
					credentials++;
					return "synthetic";
				},
				stream(selected, context) {
					calls.push(context);
					const output = createAssistantMessageEventStream();
					const message = createAssistantMessage({
						api: selected.api,
						provider: selected.provider,
						model: selected.id,
					});
					output.push({ type: "done", reason: "stop", message });
					return output;
				},
				...provider,
			}),
			...override,
		},
	});
	onTestFinished(() => {
		worker.close();
		host.close();
	});
	await worker.connect();
	return { host, worker, calls, revoked, credentials: () => credentials };
}

it("单帧子请求只走持票通道，处理器拒绝不回退；无票时仍使用父模型", async () => {
	const transport = workerModelStream();
	const issued: unknown[] = [];
	const { worker, calls } = await pair(transport.handlers, {}, [], (ticket, selected, context, options) => {
		if (ticket !== "issued") throw new Error("Child ticket refused");
		issued.push({ ticket, selected, context, options });
		const output = createAssistantMessageEventStream();
		const message = createAssistantMessage({ api: selected.api, provider: selected.provider, model: selected.id });
		message.content.push({ type: "text", text: "child reply" });
		output.push({ type: "done", reason: "stop", message });
		return output;
	});
	const frame: Context = { messages: [{ role: "user", content: "approved", timestamp: 1 }] };
	const send = transport.bind(worker, "issued");
	await expect(send(model, frame, { maxTokens: 100 }).result()).resolves.toMatchObject({
		content: [{ type: "text", text: "child reply" }],
	});
	expect(issued).toMatchObject([
		{
			ticket: "issued",
			selected: model,
			context: frame,
			options: { maxTokens: 100, maxRetries: 0, sessionId: scope.family },
		},
	]);
	await expect(transport.bind(worker, "denied")(model, frame).result()).rejects.toThrow();
	expect(calls).toEqual([]);
	await transport.bind(worker)(model, frame).result();
	expect(calls).toEqual([frame]);
});

it("缺少子处理器或票据非法时不领取凭据，带票请求不能分页", async () => {
	const transport = workerModelStream();
	const { worker, calls, credentials } = await pair(transport.handlers);
	const send = transport.bind(worker, "issued");
	await expect(send(model, { messages: [] }).result()).rejects.toThrow();
	expect(() => send(model, input)).toThrow("Invalid model context");
	const paged = { key, ticket: "issued", pages: { bytes: 100, digest: "a".repeat(64) } };
	await expect(worker.request("model.request", paged)).rejects.toMatchObject({ code: "invalid" });
	await expect(worker.request("model.request", { key, context: { messages: [] }, ticket: "" })).rejects.toMatchObject({
		code: "invalid",
	});
	expect(credentials()).toBe(0);
	expect(calls).toEqual([]);
});

it.each([
	["openai-responses", "openai-responses", JSON.stringify({ type: "reasoning", encrypted_content: "synthetic" })],
	["openai-completions-deepseek", "openai-completions", "reasoning_content"],
] as const)(
	"%s 同模型工具续问按原档位派发，保留实际回复 API、签名和工具绑定",
	async (api, replyApi, thinkingSignature) => {
		const transport = workerModelStream();
		const selected = { ...model, api, id: "reasoner", reasoning: true, reasoningLevels: ["high"] };
		const identity = { provider: model.provider, model: selected.id, api: replyApi };
		const thinking = { type: "thinking" as const, thinking: "summary", thinkingSignature };
		const tool = { name: "lookup", description: "Lookup", parameters: Type.Object({ key: Type.String() }) };
		const toolCall = { type: "toolCall" as const, name: tool.name, id: "call_1", arguments: { key: "sample" } };
		const seen: { selected: Model<Api>; context: Context; reasoning?: string }[] = [];
		const { worker } = await pair(transport.handlers, {}, [selected], undefined, {
			model: { ...model, api },
			stream(actual, context, options?: SimpleStreamOptions) {
				seen.push({ selected: actual, context, reasoning: options?.reasoning });
				const output = createAssistantMessageEventStream();
				const reason = seen.length === 1 ? "toolUse" : "stop";
				const message = createAssistantMessage(identity, { stopReason: reason });
				if (reason === "toolUse") {
					message.content.push(thinking, toolCall);
					output.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial: message });
					output.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: message });
				} else message.content.push({ type: "text", text: "answer" });
				output.push({ type: "done", reason, message });
				return output;
			},
		});
		const send = transport.bind(worker);
		const options: SimpleStreamOptions = { reasoning: "high", maxTokens: 100 };
		const initial: Context = { messages: [{ role: "user", content: "lookup", timestamp: 1 }], tools: [tool] };
		const first = send(selected, initial, options);
		const events = [];
		for await (const event of first) events.push(event);
		const assistant = await first.result();
		expect(assistant).toMatchObject({ ...identity, stopReason: "toolUse", content: [thinking, toolCall] });
		expect(events).toMatchObject([
			{ type: "thinking_end", partial: { ...identity, content: [thinking, toolCall] } },
			{ type: "toolcall_end", toolCall },
			{ type: "done", message: assistant },
		]);
		const followUp: Context = {
			...initial,
			messages: [
				...initial.messages,
				assistant,
				{
					role: "toolResult",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					isError: false,
					content: [{ type: "text", text: "检索".repeat(22000) }],
					timestamp: 2,
				},
			],
		};
		await expect(send(selected, followUp, options).result()).resolves.toMatchObject({
			...identity,
			content: [{ type: "text", text: "answer" }],
		});
		expect(seen).toEqual(
			[initial, followUp].map((context) => ({
				selected,
				reasoning: "high",
				context: structuredClone(context),
			})),
		);
	},
);

it("拒绝非文本推理参数，未解析凭证或调用模型", async () => {
	const { worker, calls, credentials } = await pair(workerModelStream().handlers);
	await expect(
		worker.request("model.request", { key, context: { messages: [], reasoning: { effort: "high" } } }),
	).rejects.toMatchObject({ code: "failed" });
	expect(credentials()).toBe(0);
	expect(calls).toEqual([]);
});

it("受管模型在同一端点切换并按所选模型限额派发；未知键和超额请求不领取凭据", async () => {
	const transport = workerModelStream();
	const second = { ...model, id: "two", maxTokens: 128 };
	const { worker, calls, credentials } = await pair(transport.handlers, {}, [second]);
	const send = transport.bind(worker);
	const fixed = { ...second };
	second.id = "replaced";
	second.maxTokens = 512;
	for (const key of ["fake/missing", "fake/replaced", "another/two", "fake/two"]) {
		await expect(
			worker.request("model.request", { key, context: { messages: [], maxTokens: 129 } }),
		).rejects.toMatchObject({ code: "failed" });
	}
	expect(credentials()).toBe(0);
	expect(calls).toEqual([]);
	await expect(send(model, { messages: [] }, { maxTokens: 129 }).result()).resolves.toMatchObject({ model: "one" });
	await expect(send(fixed, input, { maxTokens: 128 }).result()).resolves.toMatchObject({ model: "two" });
	await expect(send(model, { messages: [] }).result()).resolves.toMatchObject({ model: "one" });
	expect(calls[1].messages).toEqual(input.messages);
	expect(credentials()).toBe(3);
});

it.each([
	{ provider: "other" },
	{ api: "other-api" },
	{ baseUrl: "https://other.invalid" },
	{ gatewayUrl: "https://other.invalid" },
	{ headers: { "X-Test": "other" } },
	{ id: "one" },
	{ id: " two" },
	{ id: "" },
])("不接受不匹配或歧义的同凭据模型目录 %o", (fields) => {
	const unexpected = (): never => {
		throw new Error("Unexpected dispatch");
	};
	expect(() =>
		hostModelHandlers(unexpected, {
			model,
			additionalModels: [{ ...model, id: "two", ...fields }],
			authorized: () => true,
			resolveCredential: unexpected,
			stream: unexpected,
		}),
	).toThrow("Invalid model binding");
});

it("不同服务同名模型按原绑定请求各自回环端点，缺凭证或超额不回落，主服务备选仍可用", async () => {
	const received: string[] = [];
	async function endpoint(provider: string, credential: string) {
		const server = createServer(async (req, res) => {
			let body = "";
			req.setEncoding("utf8");
			for await (const chunk of req) body += chunk;
			const { model: id } = JSON.parse(body);
			received.push(`${provider}/${id}`);
			if (req.url !== "/v1/chat/completions" || req.headers.authorization !== `Bearer ${credential}`)
				return res.writeHead(403).end();
			const event = {
				id: "chatcmpl_1",
				object: "chat.completion.chunk",
				created: 1,
				model: id,
				choices: [{ index: 0, delta: { role: "assistant", content: provider }, finish_reason: "stop" }],
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		onTestFinished(() => server[Symbol.asyncDispose]());
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No loopback listener");
		return { ...model, api: "openai-completions" as const, provider, baseUrl: `http://127.0.0.1:${address.port}/v1` };
	}
	const primary = await endpoint("first", "synthetic");
	const alternate = { ...primary, id: "two" };
	const extra = { ...(await endpoint("other", "second-only")), maxTokens: 128 };
	let credential: string | undefined = "second-only";
	const service = { model: { ...extra }, resolveCredential: async () => credential };
	const transport = workerModelStream();
	const { worker, credentials } = await pair(transport.handlers, {}, [alternate], undefined, {
		model: primary,
		additionalServices: [service],
		stream: streamSimple,
	});
	service.model.baseUrl = primary.baseUrl;
	service.resolveCredential = async () => "synthetic";
	const send = transport.bind(worker);
	const frame: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
	for (const selected of [primary, extra, alternate]) {
		const answer = await send({ ...selected, baseUrl: primary.baseUrl }, frame).result();
		expect(answer).toMatchObject({
			provider: selected.provider,
			model: selected.id,
			stopReason: "stop",
			content: [{ type: "text", text: selected.provider }],
		});
	}
	await expect(send(extra, frame, { maxTokens: 129 }).result()).rejects.toThrow();
	await expect(
		worker.request("model.request", { key: "other/one", context: { messages: [], reasoning: "high" } }),
	).rejects.toMatchObject({ code: "failed" });
	await expect(send({ ...extra, id: "two" }, frame).result()).rejects.toThrow();
	for (credential of [undefined, "   "]) await expect(send(extra, frame).result()).rejects.toThrow();
	credential = "denied";
	await expect(send(extra, frame).result()).resolves.toMatchObject({ provider: "other", stopReason: "error" });
	expect(credentials()).toBe(2);
	expect(received).toEqual(["first/one", "other/one", "first/two", "other/one"]);
});

const otherModel = { ...model, provider: "other", baseUrl: "https://other.invalid/v1" };
function bindServices(primary: Model<Api>, additional: Model<Api>[], candidates: Model<Api>[] = []) {
	const unexpected = (): never => {
		throw new Error("Unexpected dispatch");
	};
	return hostModelHandlers(unexpected, {
		model: primary,
		additionalModels: candidates,
		additionalServices: additional.map((model) => ({ model, resolveCredential: unexpected })),
		authorized: () => true,
		resolveCredential: unexpected,
		stream: unexpected,
	});
}

it("跨服务绑定拒绝多项、同名服务及推理备选", () => {
	expect(() => bindServices(model, [otherModel, { ...otherModel, provider: "third" }])).toThrow(
		"Invalid model binding",
	);
	expect(() => bindServices(model, [{ ...otherModel, provider: model.provider, id: "two" }])).toThrow(
		"Invalid model binding",
	);
	expect(() => bindServices(model, [otherModel], [{ ...model, id: "two", reasoning: true }])).toThrow(
		"Invalid model binding",
	);
});

it.each([
	{ reasoning: true },
	{ headers: { "X-Test": "custom" } },
	{ gatewayUrl: "https://proxy.invalid" },
	{ provider: "" },
	{ provider: "bad/provider" },
	{ id: "one " },
	{ id: "bad/key" },
	{ id: "x".repeat(129) },
	{ baseUrl: "http://other.invalid" },
	{ baseUrl: "http://127.0.0.2" },
	{ baseUrl: "https://name@example.invalid" },
	{ baseUrl: "https://example.invalid?" },
	{ baseUrl: "https://example.invalid/#anchor" },
	{ api: "other-api" },
])("跨服务对两侧模型均拒绝不合规配置 %o", (fields) => {
	expect(() => bindServices({ ...model, ...fields }, [otherModel])).toThrow("Invalid model binding");
	expect(() => bindServices(model, [{ ...otherModel, ...fields }])).toThrow("Invalid model binding");
});

it("额外服务取凭据时撤权，迟到凭据不能派发或改用主凭据", async () => {
	const entered = latch(),
		gate = latch();
	onTestFinished(gate.release);
	const transport = workerModelStream();
	const { worker, revoked, calls, credentials } = await pair(transport.handlers, {}, [], undefined, {
		additionalServices: [
			{
				model: otherModel,
				async resolveCredential() {
					entered.release();
					await gate.wait;
					return "late";
				},
			},
		],
	});
	const result = transport.bind(worker)(otherModel, input).result();
	await entered.wait;
	revoked.abort();
	gate.release();
	await expect(result).rejects.toThrow();
	expect(calls).toEqual([]);
	expect(credentials()).toBe(0);
});

it("分页按 UTF-8 字节还原跨页字符，成功后不能重读，普通请求仍可用", async () => {
	const transport = workerModelStream();
	let id = "";
	const offsets: number[] = [];
	const { host, worker, calls } = await pair({
		...transport.handlers,
		"model.context"(request, ctx) {
			id = request.id;
			offsets.push(request.offset);
			return transport.handlers["model.context"]!(request, ctx);
		},
	});
	const send = transport.bind(worker);
	await send(model, input).result();
	expect(calls[0].messages).toEqual(input.messages);
	expect(offsets).toEqual([0, 49152, 98304, 147456, 196608]);
	await expect(host.request("model.context", { id, offset: 0 })).rejects.toMatchObject({ code: "failed" });
	await send(model, { messages: [] }).result();
	expect(calls).toHaveLength(2);
	expect(() => send(model, { messages: [], systemPrompt: "x".repeat(4 * 1024 * 1024) })).toThrow(
		"Invalid model context",
	);
});

it.each(["digest", "short", "utf8", "json", "depth", "options", "size"])(
	"分页异常 %s 不得解析凭证或派发模型",
	async (fault) => {
		const bytes =
			fault === "utf8"
				? Buffer.from([255])
				: Buffer.from(
						fault === "json"
							? "{"
							: fault === "depth"
								? `{"messages":[],"x":${"[".repeat(33)}0${"]".repeat(33)}}`
								: JSON.stringify({ messages: [], maxTokens: fault === "options" ? 50000 : 100 }),
					);
		const pages = {
			bytes: fault === "size" ? 4194305 : bytes.length,
			digest: fault === "digest" ? "a".repeat(64) : createHash("sha256").update(bytes).digest("hex"),
		};
		const { worker, calls, credentials } = await pair({
			"model.context": () => ({ data: (fault === "short" ? bytes.subarray(1) : bytes).toString("base64") }),
		});
		await expect(worker.request("model.request", { key, pages })).rejects.toMatchObject({
			code: fault === "size" ? "invalid" : "failed",
		});
		expect(credentials()).toBe(0);
		expect(calls).toEqual([]);
	},
);

it.each(["abort", "revoke", "disconnect"])("分片等待时 %s 立即退休，迟到页不再授权", async (fault) => {
	const gate = latch(),
		entered = latch();
	onTestFinished(gate.release);
	const content = Buffer.from(JSON.stringify({ messages: [] }));
	const pages = { bytes: content.length, digest: createHash("sha256").update(content).digest("hex") };
	const { worker, calls, credentials, revoked } = await pair({
		async "model.context"() {
			entered.release();
			await gate.wait;
			return { data: content.toString("base64") };
		},
	});
	const flight = worker.request("model.request", { key, pages }, { requestId: "original" });
	const settled = flight.then(
		() => "completed",
		() => "retired",
	);
	await entered.wait;
	if (fault === "abort") expect(await worker.request("model.abort", { id: "original" })).toEqual({ accepted: true });
	else if (fault === "revoke") revoked.abort();
	else worker.close();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const status = await Promise.race([settled, Promise.resolve("waiting")]);
	gate.release();
	expect(status).toBe("retired");
	expect(await settled).toBe("retired");
	expect(credentials()).toBe(0);
	expect(calls).toEqual([]);
});

it("共享 Worker 交付末页后立即归还上下文配额，不等待静默模型的终态", async () => {
	const transport = workerModelStream();
	const held = latch();
	onTestFinished(held.release);
	const body = { messages: [], systemPrompt: "x".repeat(3500000) };
	const streams = [];
	for (let i = 0; i < 5; i++) {
		const read = latch();
		const { host, worker } = await pair(transport.handlers, {
			async "model.request"(request, ctx) {
				if (!("pages" in request)) throw new Error("Expected paged context");
				for (let offset = 0; offset < request.pages.bytes; offset += 49152)
					await host.request("model.context", { id: ctx.requestId, offset });
				read.release();
				await held.wait;
				return { accepted: false };
			},
		});
		const output = transport.bind(worker)(model, body);
		streams.push(output.result());
		await read.wait;
	}
	held.release();
	expect((await Promise.allSettled(streams)).map((r) => r.status)).toEqual(Array(5).fill("rejected"));
}, 15000);

it("同一个 Host 的并发接收限额跨连接生效，中止后可重新接纳", async () => {
	const gate = latch(),
		entered = latch();
	onTestFinished(gate.release);
	let count = 0;
	const waiting: DurableHandlers = {
		async "model.context"() {
			if (++count === 4) entered.release();
			await gate.wait;
			return { data: "AA==" };
		},
	};
	const first = await pair(waiting);
	const second = await pair({
		"model.context"() {
			count++;
			return { data: "AA==" };
		},
	});
	const request = { key, pages: { bytes: 4 * 1024 * 1024, digest: "a".repeat(64) } };
	const flights = Array.from({ length: 4 }, (_, i) =>
		first.worker.request("model.request", request, { requestId: `r${i}` }),
	);
	const settled = Promise.allSettled(flights);
	await entered.wait;
	await expect(second.worker.request("model.request", request)).rejects.toMatchObject({ code: "failed" });
	expect(count).toBe(4);
	await first.worker.request("model.abort", { id: "r0" });
	await expect(flights[0]).rejects.toMatchObject({ code: "failed" });
	await expect(second.worker.request("model.request", request)).rejects.toMatchObject({ code: "failed" });
	expect(count).toBe(5);
	gate.release();
	await settled;
	expect([first.credentials(), second.credentials()]).toEqual([0, 0]);
});

it("共享 Worker 不向另一条同身份连接交付分片，跳页、重复页和撤销后均拒绝", async () => {
	const transport = workerModelStream();
	const entered = latch(),
		gate = latch();
	onTestFinished(gate.release);
	let id = "";
	const { worker, host } = await pair(transport.handlers, {
		async "model.request"(_, ctx) {
			id = ctx.requestId;
			entered.release();
			await gate.wait;
			return { accepted: false };
		},
	});
	const other = await pair(transport.handlers);
	const abort = new AbortController();
	const stream = transport.bind(worker)(model, input, { signal: abort.signal });
	await entered.wait;
	await expect(other.host.request("model.context", { id, offset: 0 })).rejects.toMatchObject({ code: "failed" });
	await expect(host.request("model.context", { id, offset: 1 })).rejects.toMatchObject({ code: "failed" });
	const first = await host.request("model.context", { id, offset: 0 });
	expect(Buffer.from(first.data, "base64").length).toBe(49152);
	await expect(host.request("model.context", { id, offset: 0 })).rejects.toMatchObject({ code: "failed" });
	abort.abort();
	await expect(stream.result()).rejects.toThrow();
	await expect(host.request("model.context", { id, offset: 49152 })).rejects.toMatchObject({ code: "failed" });
	gate.release();
});
