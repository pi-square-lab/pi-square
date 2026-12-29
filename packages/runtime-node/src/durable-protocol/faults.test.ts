import { channel } from "node:diagnostics_channel";
import { expect, it, onTestFinished, vi } from "vitest";
import { trusted } from "./fixture.js";
import { createDurableLoopback, createDurablePeer, type DurableEvent, type DurableTransport } from "./index.js";

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

const id = { operationId: "op", taskId: "task", callId: "call", target: "target", digest: "1".repeat(64) };
const params = { ...id, input: { item: "value" } };
const workerOptions = { ...trusted, role: "worker", peer: "host" } as const;
const hostOptions = { ...trusted, role: "host", peer: "worker" } as const;

function modify(
	transport: DurableTransport,
	rewrite: (data: Record<string, unknown>) => string | undefined,
): DurableTransport {
	return {
		...transport,
		send(wire) {
			const next = rewrite(JSON.parse(wire));
			if (next !== undefined) transport.send(next);
		},
	};
}

it.each(["role", "epoch", "family", "subject", "capability", "version", "eventPages"])(
	"握手拒绝不匹配的 %s，不接受业务请求",
	async (reason) => {
		const [a, b] = createDurableLoopback();
		const host = createDurablePeer({ ...hostOptions, transport: b });
		const worker = createDurablePeer({
			...workerOptions,
			transport: modify(a, (frame) => {
				if (reason === "eventPages") delete frame.eventPages;
				return JSON.stringify({ ...frame, ...(reason === "version" && { version: 7 }) });
			}),
			role: reason === "role" ? "control" : "worker",
			epoch: reason === "epoch" ? 1 : trusted.epoch,
			family: reason === "family" ? "other" : trusted.family,
			subject: reason === "subject" ? "other" : trusted.subject,
			required: reason === "capability" ? ["operation.start"] : [],
		});
		await expect(worker.connect()).rejects.toMatchObject({ retryable: false });
		expect(host.signal.aborted).toBe(true);
		expect(worker.signal.aborted).toBe(true);
	},
);

it.each(["hello", "ready"])("监督口拒绝缺失租约序号合同的 %s", async (direction) => {
	const [a, b] = createDurableLoopback();
	const legacy = (wire: DurableTransport) =>
		modify(wire, (frame) => {
			if (frame.type === direction) delete frame.leaseSequence;
			return JSON.stringify(frame);
		});
	const control = createDurablePeer({ ...trusted, role: "control", peer: "host", transport: legacy(a) });
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: legacy(b) });
	onTestFinished(() => control.close());
	await expect(control.connect()).rejects.toMatchObject({ retryable: false });
	expect(host.signal.aborted).toBe(true);
});

it("自动挂接和释放不耗尽业务键，显式重提和已淘汰的旧键仍不能重复执行", async () => {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({ ...trusted, role: "control", peer: "worker", transport: a });
	let submits = 0,
		attaches = 0,
		retires = 0;
	createDurablePeer({
		...trusted,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			submit: ({ messageId }) => {
				submits++;
				return { submissionId: messageId, accepted: true };
			},
			"worker.attach": () => {
				attaches++;
				return { accepted: true };
			},
			"worker.retire": () => {
				retires++;
				return { accepted: true };
			},
		},
	});
	onTestFinished(() => control.close());
	await control.connect();
	const submit = (i: number) => control.request("submit", { messageId: `m${i}`, input: null }, { requestId: `r${i}` });
	for (let i = 0; i <= 256; i++) await submit(i);
	const scope = { epoch: 1, family: "fixed" };
	const explicit = { requestId: "explicit" };
	await control.request("worker.attach", { ...scope, lease: 1 }, explicit);
	for (let lease = 2; lease <= 2101; lease++) {
		await control.request("worker.attach", { ...scope, lease });
		await control.request("worker.retire", { epoch: 1, lease });
	}
	await expect(submit(0)).rejects.toMatchObject({ code: "conflict" });
	expect(submits).toBe(257);
	await expect(control.request("worker.attach", { ...scope, lease: 1 }, explicit)).resolves.toEqual({
		accepted: true,
	});
	await expect(control.request("worker.attach", { ...scope, lease: 2 }, explicit)).rejects.toMatchObject({
		code: "conflict",
	});
	const retire = () => control.request("worker.retire", { epoch: 1, lease: 1 }, { requestId: "release" });
	expect(await retire()).toEqual({ accepted: true });
	expect(await retire()).toEqual({ accepted: true });
	expect([attaches, retires]).toEqual([2101, 2101]);
	await expect(control.request("drain", {})).resolves.toEqual({ accepted: true });
	await expect(control.request("close", {})).resolves.toEqual({ accepted: true });
}, 20000);

it("监督口只接受递增帧，重复和倒序不能重新开启或释放租约", async () => {
	const [a, b] = createDurableLoopback();
	const seen: string[] = [];
	const frames: string[] = [];
	const errors: unknown[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: modify(a, (frame) => {
			const wire = JSON.stringify(frame);
			if (frame.type === "request") {
				frames.push(wire);
			}
			return wire;
		}),
	});
	onTestFinished(() => control.close());
	createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: modify(b, (frame) => {
			if (frame.type === "failure") errors.push(frame.error);
			return JSON.stringify(frame);
		}),
		handlers: {
			"worker.attach": ({ lease }) => {
				seen.push(`open:${lease}`);
				return { accepted: true };
			},
			"worker.retire": ({ lease }) => {
				seen.push(`release:${lease}`);
				return { accepted: true };
			},
		},
	});
	await control.connect();
	const request = { family: "first", lease: 1, epoch: 1 };
	await expect(control.request("worker.attach", request, { requestId: "$data:1" })).rejects.toMatchObject({
		code: "invalid",
	});
	await control.request("worker.attach", request);
	await control.request("worker.retire", { epoch: 1, lease: 1 });
	a.send(frames[1]);
	a.send(frames[0]);
	await control.request("worker.attach", { ...request, lease: 2 });
	await control.request("worker.retire", { epoch: 1, lease: 2 });
	expect(errors).toMatchObject([{ code: "conflict" }, { code: "conflict" }]);
	expect(seen).toEqual(["open:1", "release:1", "open:2", "release:2"]);
});

it.each(["unknown", "role", "expired", "extra", "tooLarge", "epoch", "family", "prototype"])(
	"接收端拒绝 %s 帧，处理器零执行",
	async (fault) => {
		const [a, b] = createDurableLoopback();
		let count = 0;
		const host = createDurablePeer({
			...hostOptions,
			transport: b,
			handlers: {
				"operation.start": () => {
					count++;
					return { operationId: "op", status: "running" };
				},
			},
		});
		const worker = createDurablePeer({
			...workerOptions,
			transport: modify(a, (frame) => {
				if (frame.type === "request") {
					if (fault === "unknown") frame.method = "debug.start";
					if (fault === "prototype") frame.method = "constructor";
					if (fault === "role")
						Object.assign(frame, { method: "open", params: { sessionId: "x", backend: "durable" } });
					if (fault === "expired") frame.deadline = 1;
					if (fault === "extra") frame.params = { ...params, subject: "other", path: "outside" };
					if (fault === "tooLarge") frame.params = { ...params, input: "x".repeat(128 * 1024) };
					if (fault === "epoch") frame.epoch = 1;
					if (fault === "family") frame.family = "other";
				}
				return JSON.stringify(frame);
			}),
		});
		await worker.connect();
		await expect(worker.request("operation.start", params)).rejects.toMatchObject({ retryable: false });
		expect(count).toBe(0);
		host.close();
	},
);

it.each(["digest", "duplicate", "offset", "epoch", "oversize", "truncate", "interleave", "revoke", "timeout"])(
	"大模型事件异常 %s 关闭原连接，不交付部分内容或迟到终态",
	async (fault) => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const [a, b] = createDurableLoopback();
		const revoked = new AbortController();
		const delivered: string[] = [];
		const worker = createDurablePeer({
			...workerOptions,
			signal: revoked.signal,
			transport: a,
			handlers: {
				"model.event"({ id }) {
					delivered.push(id);
					return { accepted: true };
				},
			},
		});
		let parts = 0;
		const host = createDurablePeer({
			...hostOptions,
			transport: modify(b, (frame) => {
				if (frame.type !== "event.part") return JSON.stringify(frame);
				parts++;
				if (fault === "digest") frame.digest = "0".repeat(64);
				if (parts === 2) {
					if (fault === "duplicate") b.send(JSON.stringify(frame));
					if (fault === "offset") frame.offset = 0;
					if (fault === "epoch") frame.epoch = 3;
					if (fault === "oversize") frame.total = 4194305;
					if (fault === "truncate") frame.data = String(frame.data).slice(4);
					if (fault === "interleave")
						return JSON.stringify({
							version: 1,
							epoch: trusted.epoch,
							family: trusted.family,
							type: "gap",
							streamId: "x",
						});
					if (fault === "revoke") queueMicrotask(() => revoked.abort());
				}
				if (fault === "timeout" && parts > 1) return;
				return JSON.stringify(frame);
			}),
		});
		onTestFinished(() => {
			host.close();
			worker.close();
			vi.useRealTimers();
		});
		await worker.connect();
		const request = host.request("model.event", { id: "response", event: "海".repeat(56000) });
		const outcome = expect(request).rejects.toMatchObject({ code: "disconnected" });
		await vi.advanceTimersByTimeAsync(15001);
		await outcome;
		expect(parts).toBeGreaterThan(2);
		expect(delivered).toEqual([]);
		expect(worker.signal.reason).toMatchObject({
			code: fault === "timeout" ? "expired" : fault === "revoke" ? "revoked" : "invalid",
		});
	},
);

it("观察尚在准备期间取消，迟到的快照不能重新建立订阅", async () => {
	const [a, b] = createDurableLoopback();
	const entered = gate();
	const release = gate();
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => {},
		onEvent: () => {
			throw new Error("unexpected event");
		},
	});
	const worker = createDurablePeer({
		...trusted,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			observe: async () => {
				entered.resolve();
				await release.promise;
				return { mode: "snapshot", position: 0, snapshot: [] };
			},
		},
	});
	await control.connect();
	const original = control.request("observe", { streamId: "s", window: 3 });
	await entered.promise;
	await control.request("detach", { streamId: "s" });
	release.resolve();
	await expect(original).rejects.toMatchObject({ code: "revoked" });
	expect(worker.publish({ kind: "terminal", eventId: "e", position: 1, body: "done" })).toBe(false);
	control.close();
});

it("同一次响应不能既成功又携带错误，也不能把原始诊断泄露给调用方", async () => {
	const [a, b] = createDurableLoopback();
	createDurablePeer({
		...hostOptions,
		transport: modify(b, (frame) =>
			JSON.stringify(frame.type === "response" ? { ...frame, error: "sensitive" } : frame),
		),
		handlers: { "operation.get": () => ({ operationId: "op", status: "succeeded" }) },
	});
	const worker = createDurablePeer({ ...workerOptions, transport: a });
	await worker.connect();
	await expect(worker.request("operation.get", id)).rejects.toMatchObject({
		code: "invalid",
		message: "Invalid protocol message",
	});
});

function diagnostics() {
	const audit = channel("pi-square.runtime-node.durable");
	const records: unknown[] = [];
	const listen = (record: unknown) => records.push(record);
	audit.subscribe(listen);
	onTestFinished(() => {
		audit.unsubscribe(listen);
	});
	return records;
}

it("超时后的同键查询不接收上一交换的迟到回执，不重新执行", async () => {
	const records = diagnostics();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const [a, b] = createDurableLoopback();
	const delivered = gate();
	let stale = "";
	let count = 0;
	const host = createDurablePeer({
		...hostOptions,
		transport: modify(b, (frame) => {
			if (frame.type === "response" && !stale) {
				stale = JSON.stringify({ ...frame, result: { operationId: "op", status: "unknown" } });
				delivered.resolve();
				return;
			}
			return JSON.stringify(frame);
		}),
		authorizeReplay: (method, _params, context) =>
			method === "operation.start" && context.subject === trusted.subject,
		handlers: { "operation.start": () => ({ operationId: "op", status: "succeeded", output: String(++count) }) },
	});
	const worker = createDurablePeer({ ...workerOptions, transport: a });
	await worker.connect();
	const requestId = "same";
	const expired = expect(
		worker.request("operation.start", params, { requestId, deadline: Date.now() + 20 }),
	).rejects.toMatchObject({ code: "expired", retryable: false });
	await delivered.promise;
	await vi.advanceTimersByTimeAsync(21);
	await expired;
	const replay = worker.request("operation.start", params, { requestId });
	b.send(stale);
	expect(await replay).toEqual({ operationId: "op", status: "succeeded", output: "1" });
	expect(records).toEqual([
		{ version: 1, event: "reply_dropped", role: "worker", peer: "host", epoch: trusted.epoch },
	]);
	expect(count).toBe(1);
	host.close();
});

it("硬撤销在途回调，旧连接不能交付或接收后续请求", async () => {
	const [a, b] = createDurableLoopback();
	const revoke = new AbortController();
	const entered = gate();
	const aborted = gate();
	const count: string[] = [];
	const host = createDurablePeer({
		...hostOptions,
		transport: b,
		signal: revoke.signal,
		handlers: {
			"operation.start": async ({ operationId }, context) => {
				context.signal.addEventListener("abort", aborted.resolve, { once: true });
				entered.resolve();
				await aborted.promise;
				if (!context.signal.aborted) count.push(operationId);
				return { operationId, status: "succeeded" };
			},
		},
	});
	const worker = createDurablePeer({ ...workerOptions, transport: a });
	await worker.connect();
	const pending = worker.request("operation.start", params);
	await entered.promise;
	revoke.abort();
	await expect(pending).rejects.toMatchObject({ code: "disconnected" });
	await aborted.promise;
	expect(host.signal.reason).toMatchObject({ code: "revoked" });
	await expect(worker.request("operation.start", params)).rejects.toMatchObject({ code: "disconnected" });
	expect(count).toEqual([]);
});

it("审批过期或授权检查异常均不执行批准回调", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const [a, b] = createDurableLoopback();
	let granted = 0;
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: a,
		validateApproval() {
			throw new Error("policy unavailable");
		},
		handlers: {
			"approval.resolve": () => {
				granted++;
				return { accepted: true };
			},
		},
	});
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: b,
		handlers: { "approval.request": () => ({ accepted: true }) },
	});
	await host.connect();
	const first = { ...id, approvalId: "first", deadline: Date.now() + 50, revision: "v1" };
	await host.request("approval.request", first);
	vi.setSystemTime(first.deadline + 1);
	await expect(control.request("approval.resolve", { ...first, allowed: true })).rejects.toMatchObject({
		code: "expired",
	});
	const next = { ...first, approvalId: "next", deadline: Date.now() + 50 };
	await host.request("approval.request", next);
	await expect(control.request("approval.resolve", { ...next, allowed: true })).rejects.toMatchObject({
		code: "failed",
	});
	expect(granted).toBe(0);
	host.close();
});

it("退休早于审批接受回执，迟到的接受和批准均无法重新激活", async () => {
	const [a, b] = createDurableLoopback();
	const entered = gate();
	const release = gate();
	let count = 0;
	const item = { ...id, approvalId: "a", deadline: Date.now() + 10_000, revision: "v1" };
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: a,
		validateApproval: () => true,
		handlers: {
			"approval.resolve": () => {
				count++;
				return { accepted: true };
			},
		},
	});
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: b,
		handlers: {
			"approval.request": async () => {
				entered.resolve();
				await release.promise;
				return { accepted: true };
			},
			"approval.retire": () => ({ accepted: true }),
		},
	});
	await host.connect();
	const pending = host.request("approval.request", item);
	await entered.promise;
	await host.request("approval.retire", item);
	release.resolve();
	await expect(pending).rejects.toMatchObject({ code: "revoked" });
	await expect(control.request("approval.resolve", { ...item, allowed: true })).rejects.toMatchObject({
		code: "forbidden",
	});
	expect(count).toBe(0);
	host.close();
});

it("最后一个终态回执丢失且没有后续消息时仍要求快照", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const [a, b] = createDurableLoopback();
	const gaps: string[] = [];
	const seen: string[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "worker",
		transport: modify(a, (frame) => (frame.type === "ack" ? undefined : JSON.stringify(frame))),
		onGap: (name) => gaps.push(name),
		onEvent: ({ eventId }) => {
			seen.push(eventId);
		},
	});
	const worker = createDurablePeer({
		...trusted,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: { observe: () => ({ mode: "snapshot", snapshot: [], position: 0 }) },
	});
	await control.connect();
	await control.request("observe", { streamId: "events", window: 2 });
	expect(worker.publish({ eventId: "t", kind: "terminal", position: 1, body: "done" })).toBe(true);
	await vi.advanceTimersByTimeAsync(15_001);
	expect(seen).toEqual(["t"]);
	expect(gaps).toEqual(["events"]);
	await expect(control.request("observe", { streamId: "events", window: 2, after: 1 })).rejects.toMatchObject({
		code: "snapshot_required",
	});
	control.close();
});

it("错序时停止交付，迟到帧和同序重复被忽略；同名重订阅必须重新取快照", async () => {
	const records = diagnostics();
	const [a, b] = createDurableLoopback();
	let delay = "";
	let position = 0;
	const gap = gate();
	const delivered = gate();
	const seen: string[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: gap.resolve,
		onEvent: ({ eventId }) => {
			seen.push(eventId);
			delivered.resolve();
		},
	});
	const worker = createDurablePeer({
		...trusted,
		role: "worker",
		peer: "control",
		transport: modify(b, (frame) => {
			if (frame.type === "event") {
				if (!delay) {
					delay = JSON.stringify(frame);
					return;
				}
				b.send(JSON.stringify(frame));
			}
			return JSON.stringify(frame);
		}),
		handlers: { observe: () => ({ mode: "snapshot", snapshot: { position }, position }) },
	});
	await control.connect();
	const stream = { streamId: "stream", window: 4 };
	await control.request("observe", stream);
	function emit(eventId: string, kind: DurableEvent["kind"]) {
		worker.publish({ eventId, kind, body: "event", position: ++position });
	}
	emit("a", "committed");
	emit("b", "terminal");
	await gap.promise;
	await expect(control.request("observe", { ...stream, after: 1 })).rejects.toMatchObject({
		code: "snapshot_required",
	});
	expect(await control.request("observe", stream)).toEqual({
		mode: "snapshot",
		snapshot: { position: 2 },
		position: 2,
	});
	b.send(delay);
	emit("c", "terminal");
	await delivered.promise;
	expect(seen).toEqual(["c"]);
	const source = { version: 1, role: "control", peer: "worker", epoch: trusted.epoch };
	expect(records).toEqual([
		{ ...source, event: "stream_gap" },
		{ ...source, event: "event_dropped" },
		{ ...source, event: "event_dropped" },
		{ ...source, event: "event_dropped" },
	]);
	control.close();
});
