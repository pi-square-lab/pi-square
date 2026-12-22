import { createHash, randomUUID } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import {
	type DurableApproval,
	type DurableErrorCode,
	type DurableEvent,
	type DurableJson,
	type DurableMethod,
	type DurableParams,
	DurableProtocolError,
	type DurableReply,
	type DurableRole,
	eventSchema,
	type Frame,
	isMethod,
	methods,
	permitted,
	type ReplyFrame,
	type RequestFrame,
	summaries,
	validReply,
} from "./contract.js";
import { EventPages, sendFrame } from "./event-pages.js";
import { DurableStream, type StreamConsumer } from "./stream.js";
import { type DurableTransport, decodeEnvelope, encode, isJson } from "./transport.js";

export interface DurableContext {
	/** 仅用于核对共享处理器的原连接，不由对端提供。 */
	readonly connection?: AbortSignal;
	readonly subject: string;
	readonly family: string;
	readonly epoch: number;
	readonly requestId: string;
	readonly executionId: string;
	readonly deadline: number;
	/** 连接或等待已失效；这不是物理 Operation 已终止的证据。 */
	readonly signal: AbortSignal;
}

export type DurableHandlers = {
	[M in DurableMethod]?: (
		params: DurableParams<M>,
		context: DurableContext,
	) => DurableReply<M> | Promise<DurableReply<M>>;
};

export interface DurablePeerOptions extends StreamConsumer {
	transport: DurableTransport;
	role: DurableRole;
	peer: DurableRole;
	subject: string;
	family: string;
	epoch: number;
	signal?: AbortSignal;
	handlers?: DurableHandlers;
	required?: DurableMethod[];
	/** Host 必须用当前授权和最终目标复核批准；不能只相信控制端的裁决。 */
	validateApproval?(approval: DurableApproval): boolean;
	/** 同键重提时，交付操作结果、输出或交互答案前同步复核当前读权。未提供或异常一律不回放。 */
	authorizeReplay?(method: DurableMethod, params: DurableParams<DurableMethod>, context: DurableContext): boolean;
}

export interface DurableRequestOptions {
	requestId?: string;
	executionId?: string;
	deadline?: number;
}

type Pending = {
	frame: RequestFrame;
	method: DurableMethod;
	timer: NodeJS.Timeout;
	resolve(result: DurableJson): void;
	reject(reason: DurableProtocolError): void;
};

type Outcome = { result: DurableJson } | { code: DurableErrorCode };

// 两端都留出查询与控制槽；未结束的业务处理器即使已超时也不能被当作已释放。
function capacity(method: DurableMethod, standard: number) {
	switch (method) {
		case "session.view":
		case "model.context":
		case "observe":
		case "operation.get":
			return standard + 8;
		case "worker.retire":
		case "session.release":
		case "model.abort":
		case "operation.cancel":
		case "control":
		case "detach":
		case "drain":
		case "close":
		case "approval.resolve":
		case "approval.retire":
			return standard + 16;
		default:
			return standard;
	}
}

export async function waitForReply<T>(execution: T | Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	let retire!: () => void;
	const retired = new Promise<undefined>((resolve) => {
		retire = () => resolve(undefined);
		if (signal.aborted) retire();
		else signal.addEventListener("abort", retire, { once: true });
	});
	try {
		return await Promise.race([execution, retired]);
	} finally {
		signal.removeEventListener("abort", retire);
	}
}

function fingerprint(value: DurableJson): string {
	return createHash("sha256")
		.update(
			JSON.stringify(value, (_key, item: unknown) => {
				if (item && typeof item === "object" && !Array.isArray(item))
					return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
				return item;
			}),
		)
		.digest("hex");
}

export function createDurablePeer(options: DurablePeerOptions) {
	// 这些字段均来自私有连接租约，不从首帧或请求参数学习。换代必须撤销旧租约。
	const { transport, role, peer, family, epoch, subject, signal } = options;
	const handlers: DurableHandlers = { ...options.handlers };
	const header = { version: 1 as const, epoch, family };
	const scope = fingerprint([family, subject]);
	const error = (code: DurableErrorCode) => new DurableProtocolError(code, role);
	if (!subject || !family || role === peer || !Number.isSafeInteger(epoch) || epoch <= 0) throw error("invalid");
	const capabilities = Object.keys(methods)
		.filter(isMethod)
		.filter(
			(method) =>
				permitted(method, peer, role) &&
				(handlers[method] || method === "drain" || method === "close" || method === "detach"),
		);
	const handshake = { ...header, eventPages: 1 as const, leaseSequence: 1 as const, role, scope, capabilities };
	const pages = new EventPages(peer, role, () => close("expired"));
	const connection = new AbortController();
	const pending = new Map<string, Pending>();
	const approvals = new Map<string, DurableApproval | null>();
	const approvalIds = new Set<string>();
	const requestIds = new Set<string>();
	const requests = new Map<string, { hash: string; outcome: Promise<Outcome> }>();
	let remote = new Set<string>();
	let state: "initial" | "connecting" | "ready" | "draining" | "closed" = "initial";
	let stopped: DurableProtocolError | undefined;
	let startup: { resolve(): void; reject(reason: Error): void; timer: NodeJS.Timeout } | undefined;
	let active = 0;
	// 取消等待和活动轮中止不是同一个操作；整批撤销不能挤占中止与查询槽。
	let cancelling = 0;
	let drainPending = 0;
	// 每个连接的订阅只允许单向发起；交换 UUID 防混淆，但不能判断两个请求谁更新。
	let observeOrder = 0;
	// 同一方向不可重放的帧只保留序号水位，不占用普通请求键或回执缓存。
	let sentData = 0;
	let receivedData = 0;
	const stream = new DurableStream(
		{
			onEvent: options.onEvent,
			onGap(name) {
				try {
					options.onGap?.(name);
				} catch {
					close("failed");
				}
			},
		},
		(message) => send({ ...header, ...message }),
	);
	const revoke = () => close("revoked");
	const unlisten = transport.listen(receive, () => close("disconnected"));
	signal?.addEventListener("abort", revoke, { once: true });
	if (signal?.aborted) revoke();

	function close(code: DurableErrorCode = "disconnected") {
		if (stopped) return;
		state = "closed";
		stopped = error(code);
		signal?.removeEventListener("abort", revoke);
		unlisten();
		pages.clear();
		stream.stop();
		clearTimeout(startup?.timer);
		startup?.reject(stopped);
		startup = undefined;
		for (const item of pending.values()) {
			clearTimeout(item.timer);
			item.reject(stopped);
		}
		pending.clear();
		requests.clear();
		requestIds.clear();
		approvalIds.clear();
		approvals.clear();
		connection.abort(stopped);
		transport.close();
	}

	function send(frame: Frame) {
		if (stopped) return;
		try {
			sendFrame(transport, frame, role, peer);
		} catch {
			close("disconnected");
		}
	}

	async function connect() {
		if (stopped) throw stopped;
		if (state !== "initial") throw error("conflict");
		state = "connecting";
		return new Promise<void>((resolve, reject) => {
			startup = { resolve, reject, timer: setTimeout(() => close("expired"), 10_000) };
			send({ ...handshake, type: "hello" });
		});
	}

	function receive(data: unknown) {
		if (stopped) return;
		try {
			const frame = pages.read(data, family, epoch, state === "ready" || state === "draining");
			if (!frame) return;
			if (frame.family !== family || frame.epoch !== epoch) return close("incompatible");
			switch (frame.type) {
				case "hello":
				case "ready": {
					if (
						frame.role !== peer ||
						frame.scope !== scope ||
						state !== (frame.type === "hello" ? "initial" : "connecting")
					)
						return close("incompatible");
					remote = new Set(frame.capabilities);
					if (
						frame.capabilities.some((m) => !isMethod(m) || !permitted(m, role, peer)) ||
						options.required?.some((m) => !remote.has(m))
					)
						return close("incompatible");
					state = "ready";
					if (frame.type === "hello") send({ ...handshake, type: "ready" });
					clearTimeout(startup?.timer);
					startup?.resolve();
					startup = undefined;
					return;
				}
				case "request":
					return incoming(frame);
				case "failure":
				case "response":
					return receiveReply(frame);
				default:
					if (state !== "ready" && state !== "draining") return close("not_ready");
					return stream.receive(frame, role === "control");
			}
		} catch {
			close("invalid");
		}
	}

	function check(method: string, params: DurableJson, outgoing: boolean): DurableErrorCode | undefined {
		if (!isMethod(method) || !Value.Check(methods[method].params, params)) return "invalid";
		if (!permitted(method, outgoing ? role : peer, outgoing ? peer : role)) return "forbidden";
		if (state !== "ready" && state !== "draining") return "not_ready";
		if (
			(state === "draining" || drainPending > 0) &&
			([
				"open",
				"submit",
				"operation.start",
				"approval.request",
				"interaction",
				"session.command",
				"worker.attach",
				"model.request",
			].includes(method) ||
				(method === "control" && (params as DurableParams<"control">).action === "continue"))
		)
			return "not_ready";
		if (!(outgoing ? remote.has(method) : capabilities.includes(method))) return "unavailable";
		if (method === "observe") return stream.checkObserve(params as DurableParams<"observe">);
	}

	function trackApproval(method: DurableMethod, params: DurableJson) {
		const item = params as DurableApproval;
		if (method === "approval.retire") {
			approvals.delete(item.approvalId);
		} else if (method === "approval.request") {
			if (item.deadline <= Date.now()) throw error("expired");
			if (approvalIds.has(item.approvalId)) throw error("conflict");
			if (approvalIds.size >= 4096) throw error("busy");
			approvalIds.add(item.approvalId);
			approvals.set(item.approvalId, null);
		}
	}

	function leaseMethod(method: DurableMethod) {
		return method === "worker.attach" || method === "worker.retire";
	}

	function dataMethod(method: DurableMethod) {
		return (
			method === "model.event" ||
			method === "model.context" ||
			method === "session.view" ||
			method === "session.cancelWait"
		);
	}

	async function request<M extends DurableMethod>(
		method: M,
		params: DurableParams<M>,
		config: DurableRequestOptions = {},
	): Promise<DurableReply<M>> {
		if (stopped) throw stopped;
		// 同租约重试释放也需要新的传输序号。调用方显式提供的键保留原回执语义。
		const data = dataMethod(method) || (leaseMethod(method) && config.requestId === undefined);
		if (config.requestId?.startsWith("$data:") || (data && config.requestId !== undefined)) throw error("invalid");
		const requestId = data ? `$data:${++sentData}` : (config.requestId ?? randomUUID());
		const deadline = config.deadline ?? Date.now() + 30_000;
		const executionId = config.executionId ?? ("taskId" in params ? params.taskId : requestId);
		if (deadline <= Date.now()) throw error("expired");
		if (deadline - Date.now() > 2_147_483_647) throw error("invalid");
		if (pending.size >= 64) {
			let cancels = 0;
			for (const item of pending.values()) if (item.method === "session.cancelWait") cancels++;
			if (method === "session.cancelWait" ? cancels >= 64 : pending.size - cancels >= capacity(method, 64))
				throw error("busy");
		}
		if (pending.has(requestId)) throw error("conflict");
		const subscription =
			method === "detach" ? stream.tokenFor((params as DurableParams<"detach">).streamId) : undefined;
		if (method === "detach" && !subscription) throw error("revoked");
		let frame: Frame;
		try {
			// 固定等待期间的参数，防止调用方改动对象或后续响应与错误关联。
			frame = decodeEnvelope(
				encode(
					{
						...header,
						type: "request",
						requestId,
						executionId,
						exchange: randomUUID(),
						...(subscription && { subscription }),
						...(method === "observe" && { observeOrder: ++observeOrder }),
						deadline,
						method,
						params,
					},
					method === "model.event",
				),
			);
		} catch {
			throw error("invalid");
		}
		if (frame.type !== "request") throw error("invalid");
		const code = check(method, frame.params, true);
		if (code) throw error(code);
		if (method === "observe") {
			if (!options.onEvent || !options.onGap) throw error("unavailable");
			stream.prepare(frame.exchange, frame.params as DurableParams<"observe">);
		}
		trackApproval(method, frame.params);
		const result = new Promise<DurableJson>((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(requestId);
				reject(error("expired"));
			}, deadline - Date.now());
			pending.set(requestId, { resolve, reject, timer, frame, method });
			send(frame);
		});
		try {
			const reply = await result;
			if (method === "approval.request") {
				const item = frame.params as DurableApproval;
				if (stopped || !approvals.has(item.approvalId)) throw error("revoked");
				if (item.deadline <= Date.now()) throw error("expired");
				if ((reply as DurableReply<"approval.request">).accepted) approvals.set(item.approvalId, item);
				else approvals.delete(item.approvalId);
			}
			return reply as DurableReply<M>;
		} catch (reason) {
			if (method === "approval.request") approvals.delete((frame.params as DurableApproval).approvalId);
			throw reason;
		} finally {
			if (method === "observe") stream.finishPreparation(frame.exchange);
		}
	}

	function receiveReply(frame: ReplyFrame) {
		const item = pending.get(frame.requestId);
		if (!item || item.frame.exchange !== frame.exchange) return;
		if (frame.executionId !== item.frame.executionId) return close("invalid");
		if (frame.type === "response" && !validReply(item.method, item.frame.params, frame.result))
			return close("invalid");
		clearTimeout(item.timer);
		pending.delete(frame.requestId);
		if (Date.now() >= item.frame.deadline) return item.reject(error("expired"));
		if (frame.type === "failure") {
			const failure = frame.error;
			if (!Object.hasOwn(summaries, failure.code) || failure.source !== peer) return item.reject(error("invalid"));
			const fault = new DurableProtocolError(failure.code as DurableErrorCode, peer);
			if (failure.summary !== fault.message || failure.retryable !== fault.retryable)
				return item.reject(error("invalid"));
			return item.reject(fault);
		}
		if (item.method === "observe") {
			const code = stream.attach(
				frame.exchange,
				item.frame.params as DurableParams<"observe">,
				frame.result as DurableReply<"observe">,
			);
			if (code) return item.reject(error(code));
		}
		// 既不能在重提冲突前提前撤掉本端订阅，也不能让迟到的成功回执撤掉同名新订阅。
		if (item.method === "detach" && (frame.result as DurableReply<"detach">).accepted) {
			const name = (item.frame.params as DurableParams<"detach">).streamId;
			if (stream.tokenFor(name) === item.frame.subscription) stream.stop(name);
		}
		if (item.method === "drain" && (frame.result as DurableReply<"drain">).accepted) state = "draining";
		item.resolve(frame.result);
		if (item.method === "close" && (frame.result as DurableReply<"close">).accepted) close();
	}

	function reply(frame: RequestFrame, outcome: Outcome) {
		const { requestId, exchange, executionId } = frame;
		const correlation = { ...header, requestId, exchange, executionId };
		if ("code" in outcome) {
			const { code, source, retryable, message } = error(outcome.code);
			send({ ...correlation, type: "failure", error: { code, source, retryable, summary: message } });
		} else send({ ...correlation, type: "response", result: outcome.result });
	}

	function incoming(frame: RequestFrame) {
		const { requestId, method, executionId, params, deadline } = frame;
		const code = check(method, params, false);
		if (code || !isMethod(method)) return reply(frame, { code: code ?? "invalid" });
		if (deadline <= Date.now()) return reply(frame, { code: "expired" });
		if (deadline - Date.now() > 2_147_483_647) return reply(frame, { code: "invalid" });
		if (
			(method === "detach") !== (frame.subscription !== undefined) ||
			(method === "observe") !== (frame.observeOrder !== undefined)
		)
			return reply(frame, { code: "invalid" });
		if (frame.observeOrder !== undefined) {
			if (frame.observeOrder <= observeOrder) return reply(frame, { code: "revoked" });
			observeOrder = frame.observeOrder;
		}
		if (dataMethod(method) || (leaseMethod(method) && requestId.startsWith("$data:"))) {
			const sequence = Number(requestId.slice(6));
			if (!Number.isSafeInteger(sequence) || sequence <= receivedData || requestId !== `$data:${sequence}`)
				return reply(frame, { code: "conflict" });
			receivedData = sequence;
			if (method === "session.cancelWait") {
				if (cancelling >= 64) return reply(frame, { code: "busy" });
				cancelling++;
				void dispatch(frame, method).then((value) => {
					cancelling--;
					reply(frame, value);
				});
				return;
			}
			if (active >= capacity(method, 64)) return reply(frame, { code: "busy" });
			active++;
			void dispatch(frame, method).then((value) => {
				active--;
				reply(frame, value);
			});
			return;
		}
		if (requestId.startsWith("$data:")) return reply(frame, { code: "invalid" });
		const hash = fingerprint([method, executionId, params, frame.subscription ?? null]);
		const known = requests.get(requestId);
		if (known) {
			if (known.hash !== hash || method === "observe") return reply(frame, { code: "conflict" });
			void known.outcome.then((outcome) => {
				if (stopped) return;
				if (deadline <= Date.now()) return reply(frame, { code: "expired" });
				if (
					"result" in outcome &&
					(method.startsWith("operation.") ||
						method.startsWith("session.") ||
						method.startsWith("model.") ||
						method === "output.read" ||
						method === "interaction")
				) {
					const context = { subject, family, epoch, requestId, executionId, deadline, signal: connection.signal };
					try {
						if (options.authorizeReplay?.(method, params as DurableParams<typeof method>, context) !== true)
							return reply(frame, { code: "forbidden" });
					} catch {
						return reply(frame, { code: "forbidden" });
					}
				}
				reply(frame, outcome);
			});
			return;
		}
		// 回执被淘汰后只拒绝重入，不允许旧键再次执行；到达连接上限须以新代次重连。
		if (requestIds.has(requestId)) return reply(frame, { code: "conflict" });
		if (active >= capacity(method, 64) || requestIds.size >= capacity(method, 4096))
			return reply(frame, { code: "busy" });
		requestIds.add(requestId);
		// 缓存仅是传输层回执；跨连接防重始终由 Submission / Host Operation 身份承担。
		if (requests.size >= 256) {
			const oldest = requests.keys().next().value;
			if (oldest) requests.delete(oldest);
		}
		active++;
		const outcome = dispatch(frame, method).finally(() => {
			active--;
		});
		requests.set(requestId, { hash, outcome });
		void outcome.then((value) => reply(frame, value));
	}

	async function dispatch<M extends DurableMethod>(frame: RequestFrame, method: M): Promise<Outcome> {
		const { requestId, executionId, params } = frame;
		const deadline =
			method === "approval.resolve" || method === "approval.request"
				? Math.min(frame.deadline, (params as DurableApproval).deadline)
				: frame.deadline;
		const expiry = new AbortController();
		const timer = setTimeout(() => expiry.abort(), Math.max(0, deadline - Date.now()));
		timer.unref();
		const observation =
			method === "observe" ? stream.prepare(frame.exchange, params as DurableParams<"observe">) : undefined;
		const signal = AbortSignal.any(
			observation ? [connection.signal, expiry.signal, observation] : [connection.signal, expiry.signal],
		);
		const context = {
			requestId,
			executionId,
			deadline,
			subject,
			family,
			epoch,
			signal,
			connection: connection.signal,
		};
		const draining = method === "drain" || method === "close";
		if (draining) drainPending++;
		try {
			if (method === "approval.resolve") {
				const { allowed, ...identity } = params as DurableParams<"approval.resolve">;
				const original = approvals.get(identity.approvalId);
				if (!original || fingerprint(original) !== fingerprint(identity)) return { code: "forbidden" };
				approvals.delete(identity.approvalId);
				if (original.deadline <= Date.now()) return { code: "expired" };
				if (allowed && options.validateApproval?.(original) !== true) return { code: "forbidden" };
			}
			const detach = method === "detach" ? (params as DurableParams<"detach">).streamId : undefined;
			if (detach && stream.tokenFor(detach) !== frame.subscription) {
				return { code: "revoked" };
			}
			if (signal.aborted || deadline <= Date.now()) return { code: "expired" };
			const handler = handlers[method];
			// method 和 params 已配对通过同一张路由表的 Schema 校验。
			const execution = handler ? handler(structuredClone(params) as DurableParams<M>, context) : { accepted: true };
			// 这些方法只等待查询或协商结果。物理 start / cancel 即使超时也不能提前归还执行槽。
			const interruptible = draining || observation || method === "operation.get" || method === "output.read";
			const result = interruptible ? await waitForReply(execution, signal) : await execution;
			if (observation?.aborted) return { code: "revoked" };
			if (signal.aborted || deadline <= Date.now()) return { code: "expired" };
			if (result === undefined || !validReply(method, params, result)) return { code: "invalid" };
			if (method === "observe") {
				const code = stream.attach(
					frame.exchange,
					params as DurableParams<"observe">,
					result as DurableReply<"observe">,
				);
				if (code) return { code };
			}
			const copy: DurableJson = JSON.parse(encode(result));
			if ((draining || detach) && (copy as DurableReply<"drain">).accepted) {
				if (draining) state = "draining";
				if (detach && stream.tokenFor(detach) === frame.subscription) stream.stop(detach);
			}
			return { result: copy };
		} catch {
			return { code: signal.aborted ? "expired" : "failed" };
		} finally {
			clearTimeout(timer);
			if (draining) drainPending--;
			if (observation) stream.finishPreparation(frame.exchange);
		}
	}

	return {
		connect,
		request,
		close: () => close(),
		signal: connection.signal,
		settled: () => stream.settled(),
		publish(event: DurableEvent) {
			if (state !== "ready" && state !== "draining") throw stopped ?? error("not_ready");
			if (role === "control" || peer !== "control") throw error("forbidden");
			if (!isJson(event, 1) || !Value.Check(eventSchema, event)) throw error("invalid");
			return stream.publish(event);
		},
	};
}
