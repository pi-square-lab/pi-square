import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	AIAbortedError,
	type Api,
	type AssistantMessageEvent,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
} from "@pi-square/ai";
import { modelContextLimit, modelContextPage } from "../durable-protocol/contract.js";
import type { DurableContext, DurableHandlers, DurableParams } from "../durable-protocol/index.js";
import { waitForReply } from "../durable-protocol/peer.js";
import { isJson, parseDurableJson } from "../durable-protocol/transport.js";
import { dto, type Peer, record } from "./wire.js";

type ModelRequest = DurableParams<"model.request">;
function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

// Host 按会话分别创建处理器，接收缓冲的限额必须覆盖同进程所有租约。
const contextBudget = 4 * modelContextLimit;
let receiving = 0;

// Host 反向按需读取原请求的不可变字节，不能在分片上启动模型或领取凭证。
async function readContext(
	peer: Peer,
	pages: Extract<ModelRequest, { pages: unknown }>["pages"],
	ctx: DurableContext,
	signal: AbortSignal,
	authorized: () => boolean,
) {
	if (receiving + pages.bytes > contextBudget) throw new Error("Model context capacity exceeded");
	const bytes = Buffer.alloc(pages.bytes);
	receiving += bytes.length;
	try {
		for (let offset = 0; offset < bytes.length; offset += modelContextPage) {
			signal.throwIfAborted();
			if (!authorized() || peer.signal !== ctx.connection) throw new Error("Model revoked");
			const reply = await waitForReply(
				peer.request(
					"model.context",
					{ id: ctx.requestId, offset },
					{ deadline: Math.min(ctx.deadline, Date.now() + 30_000) },
				),
				signal,
			);
			signal.throwIfAborted();
			if (!reply) throw new Error("Missing model page");
			const { data } = reply;
			const page = Buffer.from(data, "base64");
			if (page.length !== Math.min(modelContextPage, bytes.length - offset) || page.toString("base64") !== data)
				throw new Error("Invalid model page");
			page.copy(bytes, offset);
		}
		if (digest(bytes) !== pages.digest) throw new Error("Model context mismatch");
		return parseDurableJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), 2);
	} finally {
		receiving -= bytes.length;
		bytes.fill(0);
	}
}

interface ModelService {
	model: Model<Api>;
	resolveCredential(signal: AbortSignal): Promise<string | undefined>;
}

// 跨服务目录只接受可无歧义传输的 provider/id，地址只能来自宿主原始绑定。
function validServiceModel({ provider, id, baseUrl, reasoning, gatewayUrl, headers }: Model<Api>) {
	const part = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
	const url = URL.parse(baseUrl);
	return (
		typeof provider === "string" &&
		part.test(provider) &&
		typeof id === "string" &&
		part.test(id) &&
		provider.length + id.length < 256 &&
		reasoning === false &&
		gatewayUrl === undefined &&
		headers === undefined &&
		!!url &&
		!url.username &&
		!url.password &&
		!/[?#\\\s]/.test(baseUrl) &&
		(/^https:\/\/[^/@]+(?:\/|$)/i.test(baseUrl) || /^http:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i.test(baseUrl))
	);
}

// Worker 只选取已绑定模型；不接受其指定 URL、认证头、网络选项或会话身份。
export function hostModelHandlers(
	worker: () => Peer,
	binding: ModelService & {
		/** 仅接受同一认证、端点和协议的宿主预授权候选。 */
		additionalModels?: readonly Model<Api>[];
		/** 最多一个独立服务，禁止借用主服务凭证。 */
		additionalServices?: readonly ModelService[];
		stream: StreamFunction;
		/** 仅处理携票的单帧请求；票据核验和消费由可信 Host 负责。 */
		childStream?: (
			ticket: string,
			model: Model<Api>,
			context: Context,
			options: SimpleStreamOptions,
		) => ReturnType<StreamFunction>;
		authorized(): boolean;
		/** Host 的硬撤权信号；静默 Provider 不能只等下一帧再检查。 */
		revoked?: AbortSignal;
	},
): DurableHandlers {
	// 绑定后不再从可变配置取模型；同一凭据也不能通过 gatewayUrl 或认证头切换目标。
	const primary = binding.model;
	const services = binding.additionalServices ?? [];
	if (!Array.isArray(services) || services.length > 1) throw new Error("Invalid model binding");
	const crossService = services.length > 0;
	const models = new Map<string, ModelService>();
	function register(model: Model<Api>, service: ModelService) {
		const key = `${model.provider}/${model.id}`;
		if (
			!model.id ||
			model.id.trim() !== model.id ||
			models.has(key) ||
			typeof service.resolveCredential !== "function" ||
			(crossService && !validServiceModel(model))
		)
			throw new Error("Invalid model binding");
		// 绑定时同时固定模型和取凭据入口；请求阶段只查询一次，失败绝不改选另一项。
		models.set(key, { model: structuredClone(model), resolveCredential: service.resolveCredential.bind(service) });
	}
	for (const model of [primary, ...(binding.additionalModels ?? [])]) {
		if (
			model.provider !== primary.provider ||
			model.api !== primary.api ||
			model.baseUrl !== primary.baseUrl ||
			model.gatewayUrl !== primary.gatewayUrl ||
			!isDeepStrictEqual(model.headers, primary.headers)
		)
			throw new Error("Invalid model binding");
		register(model, binding);
	}
	for (const service of services) {
		if (!service?.model || service.model.provider === primary.provider || service.model.api !== primary.api)
			throw new Error("Invalid model binding");
		register(service.model, service);
	}
	const active = new Map<string, AbortController>();
	return {
		"model.abort"({ id }) {
			const flight = active.get(id);
			flight?.abort();
			return { accepted: !!flight };
		},
		async "model.request"(request, ctx) {
			const service = models.get(request.key);
			if (!service || !binding.authorized()) throw new Error("Invalid model binding");
			const { model } = service;
			const ticket = "ticket" in request ? request.ticket : undefined;
			const dispatch =
				ticket === undefined ? binding.stream.bind(binding) : binding.childStream?.bind(binding, ticket);
			if (!dispatch) throw new Error("Child model unavailable");
			const id = ctx.requestId;
			const abort = new AbortController();
			const signal = AbortSignal.any([ctx.signal, abort.signal, ...(binding.revoked ? [binding.revoked] : [])]);
			signal.throwIfAborted();
			try {
				active.set(id, abort);
				const context =
					"pages" in request
						? await readContext(worker(), request.pages, ctx, signal, () => binding.authorized())
						: request.context;
				signal.throwIfAborted();
				if (
					!record(context) ||
					!Array.isArray(context.messages) ||
					!context.messages.every(
						(m) => record(m) && ["user", "assistant", "toolResult"].includes(String(m.role)),
					) ||
					(context.systemPrompt !== undefined && typeof context.systemPrompt !== "string") ||
					(context.tools !== undefined &&
						(!Array.isArray(context.tools) ||
							!context.tools.every(
								(t) =>
									record(t) &&
									typeof t.name === "string" &&
									typeof t.description === "string" &&
									record(t.parameters),
							)))
				)
					throw new Error("Invalid model request");
				const { maxTokens, reasoning, cacheRetention } = context;
				if (
					(maxTokens !== undefined &&
						(typeof maxTokens !== "number" ||
							!Number.isSafeInteger(maxTokens) ||
							maxTokens < 1 ||
							maxTokens > (model.maxTokens ?? model.contextWindow))) ||
					(reasoning !== undefined && (typeof reasoning !== "string" || (crossService && reasoning !== "off"))) ||
					(cacheRetention !== undefined &&
						cacheRetention !== "none" &&
						cacheRetention !== "short" &&
						cacheRetention !== "long")
				)
					throw new Error("Invalid model options");
				if (!binding.authorized()) throw new Error("Model revoked");
				const apiKey = await service.resolveCredential(signal);
				signal.throwIfAborted();
				if (!apiKey?.trim() || !binding.authorized()) throw new Error("Model unavailable");
				const options: SimpleStreamOptions = {
					apiKey,
					signal,
					maxRetries: 0,
					maxTokens,
					reasoning,
					cacheRetention,
					sessionId: ctx.family,
				};
				const input = {
					messages: context.messages,
					systemPrompt: context.systemPrompt,
					tools: context.tools,
				} as unknown as Context;
				const source = dispatch(model, input, options);
				const cancel = () => source.fail(new AIAbortedError());
				signal.addEventListener("abort", cancel, { once: true });
				if (signal.aborted) cancel();
				try {
					for await (const item of source) {
						signal.throwIfAborted();
						if (!binding.authorized()) throw new Error("Model revoked");
						const message =
							item.type === "done" ? item.message : item.type === "error" ? item.error : item.partial;
						const { role, content, api, provider, model: sourceModel, usage, stopReason, timestamp } = message;
						const clean = { role, content, api, provider, model: sourceModel, usage, stopReason, timestamp };
						const failure = item.type === "error" ? (item.failure ?? message.failure) : undefined;
						const event =
							item.type === "error"
								? {
										type: item.type,
										reason: item.reason,
										error: clean,
										failure: failure && {
											code: failure.code,
											message: failure.code,
											retryable: failure.retryable,
											retryAfterMs: failure.retryAfterMs,
										},
									}
								: item.type === "done"
									? { type: item.type, reason: item.reason, message: clean }
									: { ...item, partial: clean };
						if (!(await worker().request("model.event", { id, event: dto(event) })).accepted)
							throw new Error("Model stream retired");
						if (item.type === "done" || item.type === "error") return { accepted: true };
					}
					throw new Error("Incomplete model response");
				} finally {
					signal.removeEventListener("abort", cancel);
				}
			} finally {
				active.delete(id);
				abort.abort();
			}
		},
	};
}

export function workerModelStream() {
	const flights = new Map<
		string,
		{
			stream: ReturnType<typeof createAssistantMessageEventStream>;
			connection: AbortSignal;
			bytes?: Buffer;
			offset: number;
		}
	>();
	let retained = 0;
	function releaseContext(flight: { bytes?: Buffer }) {
		if (!flight.bytes) return;
		retained -= flight.bytes.length;
		flight.bytes.fill(0);
		flight.bytes = undefined;
	}
	const handlers: DurableHandlers = {
		"model.context"({ id, offset }, ctx) {
			const flight = flights.get(id);
			if (
				!flight?.bytes ||
				flight.connection !== ctx.connection ||
				flight.offset !== offset ||
				offset >= flight.bytes.length
			)
				throw new Error("Unavailable model page");
			const end = Math.min(offset + modelContextPage, flight.bytes.length);
			const data = flight.bytes.toString("base64", offset, end);
			flight.offset = end;
			// 末页已是独立字符串，后续只保留流身份，不让静默模型占住共享额度。
			if (end === flight.bytes.length) releaseContext(flight);
			return { data };
		},
		"model.event"({ id, event }, ctx) {
			const flight = flights.get(id);
			if (
				!flight ||
				flight.connection !== ctx.connection ||
				flight.bytes ||
				!record(event) ||
				typeof event.type !== "string"
			)
				return { accepted: false };
			const { stream } = flight;
			const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
			if (
				!record(message) ||
				message.role !== "assistant" ||
				!Array.isArray(message.content) ||
				!record(message.usage)
			)
				throw new Error("Invalid model event");
			stream.push(event as unknown as AssistantMessageEvent);
			return { accepted: true };
		},
	};
	function bind(host: Peer, ticket?: string): StreamFunction {
		return (model, context, options?: SimpleStreamOptions) => {
			const { signal, maxTokens, reasoning, cacheRetention } = options ?? {};
			signal?.throwIfAborted();
			const input = dto({
				messages: context.messages,
				tools: context.tools,
				systemPrompt: context.systemPrompt,
				maxTokens,
				reasoning,
				cacheRetention,
			});
			const stream = createAssistantMessageEventStream();
			const id = randomUUID();
			const key = `${model.provider}/${model.id}`;
			const wire = JSON.stringify(input);
			const size = Buffer.byteLength(wire);
			if (size > modelContextLimit || !isJson(input, 2)) throw new Error("Invalid model context");
			// 预留帧头和已验证的标识开销。共享 Worker 的大请求合计最多保留 16 MiB。
			const paged = size > 120 * 1024;
			if (paged && ticket !== undefined) throw new Error("Invalid model context");
			if (paged && retained + size > contextBudget) throw new Error("Model context capacity exceeded");
			const bytes = paged ? Buffer.from(wire) : undefined;
			const request: ModelRequest = bytes
				? { key, pages: { bytes: size, digest: digest(bytes) } }
				: { key, context: input, ...(ticket !== undefined && { ticket }) };
			flights.set(id, { stream, connection: host.signal, bytes, offset: 0 });
			retained += bytes?.length ?? 0;
			function cancel() {
				finish();
				void host.request("model.abort", { id }).catch(() => host.close());
			}
			signal?.addEventListener("abort", cancel, { once: true });
			// 仅调用方明确中止时报告取消。断连或无终帧返回仍是协议失败，不能冒充已取消。
			function finish() {
				signal?.removeEventListener("abort", cancel);
				const flight = flights.get(id);
				if (!flight) return;
				flights.delete(id);
				releaseContext(flight);
				if (signal?.aborted) stream.fail(new AIAbortedError());
				else stream.end();
			}
			void host
				.request("model.request", request, { requestId: id, deadline: Date.now() + 600_000 })
				.then(finish, finish);
			return stream;
		};
	}
	return { handlers, bind };
}
