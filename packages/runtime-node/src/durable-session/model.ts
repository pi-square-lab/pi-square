import { randomUUID } from "node:crypto";
import {
	type Api,
	type AssistantMessageEvent,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
} from "@tengen/ai";
import type { DurableHandlers } from "../durable-protocol/index.js";
import { dto, type Peer, record } from "./wire.js";

// Worker 只选取已绑定模型；不接受其指定 URL、认证头、网络选项或会话身份。
export function hostModelHandlers(
	worker: () => Peer,
	binding: {
		model: Model<Api>;
		resolveCredential(signal: AbortSignal): Promise<string | undefined>;
		stream: StreamFunction;
		authorized(): boolean;
		/** Host 的硬撤权信号；静默 Provider 不能只等下一帧再检查。 */
		revoked?: AbortSignal;
	},
): DurableHandlers {
	const active = new Map<string, AbortController>();
	return {
		"model.abort"({ id }) {
			const flight = active.get(id);
			flight?.abort();
			return { accepted: !!flight };
		},
		async "model.request"({ key, context }, ctx) {
			const { model } = binding;
			if (
				key !== `${model.provider}/${model.id}` ||
				!binding.authorized() ||
				!record(context) ||
				!Array.isArray(context.messages) ||
				!context.messages.every((m) => record(m) && ["user", "assistant", "toolResult"].includes(String(m.role))) ||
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
				(reasoning !== undefined && typeof reasoning !== "string") ||
				(cacheRetention !== undefined &&
					cacheRetention !== "none" &&
					cacheRetention !== "short" &&
					cacheRetention !== "long")
			)
				throw new Error("Invalid model options");
			const id = ctx.requestId;
			const abort = new AbortController();
			const signal = AbortSignal.any([ctx.signal, abort.signal, ...(binding.revoked ? [binding.revoked] : [])]);
			signal.throwIfAborted();
			try {
				active.set(id, abort);
				const apiKey = await binding.resolveCredential(signal);
				signal.throwIfAborted();
				if (!apiKey || !binding.authorized()) throw new Error("Model unavailable");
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
				const source = binding.stream(model, input, options);
				const cancel = () => source.end();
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
	const flights = new Map<string, ReturnType<typeof createAssistantMessageEventStream>>();
	const handlers: DurableHandlers = {
		"model.event"({ id, event }) {
			const stream = flights.get(id);
			if (!stream || !record(event) || typeof event.type !== "string") return { accepted: false };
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
	function bind(host: Peer): StreamFunction {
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
			flights.set(id, stream);
			function cancel() {
				flights.delete(id);
				stream.end();
				void host.request("model.abort", { id }).catch(() => host.close());
			}
			signal?.addEventListener("abort", cancel, { once: true });
			// 缺少终帧时结束迭代，原模型桥会结算为协议失败而非成功或重试。
			function finish() {
				signal?.removeEventListener("abort", cancel);
				flights.delete(id);
				stream.end();
			}
			void host
				.request(
					"model.request",
					{ key: `${model.provider}/${model.id}`, context: input },
					{ requestId: id, deadline: Date.now() + 600_000 },
				)
				.then(finish, finish);
			return stream;
		};
	}
	return { handlers, bind };
}
