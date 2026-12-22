import { createHash } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { trusted } from "./fixture.js";
import { createDurableLoopback, createDurablePeer, type DurableTransport } from "./index.js";

const input = { messageId: "same", text: "海🌊".repeat(24000) };
const prompt = { kind: "prompt", mode: "prompt", input } as const;
function pair(
	filter?: (frame: Record<string, unknown>, from: "control" | "worker") => boolean,
	hold?: Promise<void>,
	draft = input,
) {
	const [a, b] = createDurableLoopback();
	const seen: unknown[] = [];
	const sizes: number[] = [];
	const lease = new AbortController();
	function pipe(channel: DurableTransport, from: "control" | "worker"): DurableTransport {
		return {
			...channel,
			send(wire) {
				sizes.push(Buffer.byteLength(wire));
				const frame = JSON.parse(wire);
				if (!filter || filter(frame, from)) channel.send(JSON.stringify(frame));
			},
		};
	}
	const control = createDurablePeer({ ...trusted, transport: pipe(a, "control"), role: "control", peer: "worker" });
	const worker = createDurablePeer({
		...trusted,
		transport: pipe(b, "worker"),
		role: "worker",
		peer: "control",
		signal: lease.signal,
		authorizeReplay: () => true,
		handlers: {
			"session.command": async (cmd) => {
				seen.push(cmd);
				if (cmd.kind === "prompt") await hold;
				return { value: cmd.kind === "recall" ? draft : cmd.kind === "clear" ? { followUp: [input.text] } : null };
			},
			submit: ({ messageId }) => ({ submissionId: messageId, accepted: true }),
		},
	});
	onTestFinished(() => {
		control.close();
		worker.close();
		vi.useRealTimers();
	});
	return { control, worker, lease, seen, sizes, b };
}

it.each(["hello", "ready"])("缺少或不兼容的长输入分片 %s 无法握手", async (direction) => {
	const { control } = pair((frame) => {
		if (frame.type === direction) {
			if (direction === "hello") delete frame.promptPages;
			else frame.promptPages = 2;
		}
		return true;
	});
	await expect(control.connect()).rejects.toMatchObject({ retryable: false });
});

it("长输入和队列回执只算一次请求，保留去重冲突与其它方法单帧限制", async () => {
	const { control, seen, sizes } = pair();
	await control.connect();
	const key = { requestId: "one" };
	await control.request("session.command", prompt, key);
	await control.request("session.command", prompt, key);
	await expect(control.request("session.command", { ...prompt, mode: "queue" }, key)).rejects.toMatchObject({
		code: "conflict",
	});
	await expect(control.request("submit", { messageId: "x", input })).rejects.toMatchObject({ code: "invalid" });
	await expect(
		control.request("session.command", { kind: "compact", instructions: input.text }),
	).rejects.toMatchObject({ code: "invalid" });
	await expect(
		control.request("session.command", { ...prompt, input: { text: "x".repeat(1024 * 1024) } }),
	).rejects.toMatchObject({ code: "invalid" });
	const recall = { kind: "recall", id: "one" } as const;
	const options = { requestId: "withdraw" };
	expect((await control.request("session.command", recall, options)).value).toEqual(input);
	await expect(control.request("session.command", recall, options)).rejects.toMatchObject({ code: "conflict" });
	expect((await control.request("session.command", { kind: "clear" })).value).toEqual({ followUp: [input.text] });
	expect(seen).toEqual([prompt, recall, { kind: "clear" }]);
	expect(Math.max(...sizes)).toBeLessThanOrEqual(128 * 1024);
});

it("单条按完整 UTF-8 信封计费，恰好 1 MiB 保序通过，多一字节零发送", async () => {
	let total = 0;
	const { control, sizes, seen } = pair((frame, from) => {
		if (from === "control" && frame.type === "event.part") total = Number(frame.total);
		return true;
	});
	await control.connect();
	await control.request("session.command", prompt);
	const text = input.text + "x".repeat(1024 * 1024 - total);
	const first = control.request("session.command", { ...prompt, input: { ...input, text } });
	const next = control.request("session.command", { kind: "retry" });
	await Promise.all([first, next]);
	expect(total).toBe(1024 * 1024);
	const sent = sizes.length;
	await expect(
		control.request("session.command", { ...prompt, input: { ...input, text: `${text}x` } }),
	).rejects.toMatchObject({ code: "invalid" });
	expect(sizes).toHaveLength(sent);
	expect(seen).toHaveLength(3);
	expect(seen[2]).toEqual({ kind: "retry" });
});

it("跨租约共享大输入额度，断连只回收发送额度，实际执行结束才释放接收额度", async () => {
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const one = pair(undefined, held);
	const other = pair();
	await Promise.all([one.control.connect(), other.control.connect()]);
	const large = { ...prompt, input: { text: "a".repeat(1024 * 1024 - 1024) } };
	const tasks = Promise.allSettled(Array.from({ length: 16 }, () => one.control.request("session.command", large)));
	try {
		await expect(other.control.request("session.command", large)).rejects.toMatchObject({
			code: "busy",
			source: "control",
		});
		expect(one.seen).toHaveLength(16);
		one.lease.abort();
		expect((await tasks).every((r) => r.status === "rejected")).toBe(true);
		await expect(other.control.request("session.command", large)).rejects.toMatchObject({
			code: "busy",
			source: "worker",
		});
		expect(other.seen).toEqual([]);
	} finally {
		release();
	}
	await other.control.request("session.command", { kind: "retry" });
	await other.control.request("session.command", large);
	expect(other.seen).toHaveLength(2);
});

it.each([128 * 1024, 4 * 1024 * 1024])("队列回执按完整信封而非正文判断 %i 字节上限", async (limit) => {
	const draft = { ...input, text: "x".repeat(limit - 64) };
	const { control, seen } = pair(undefined, undefined, draft);
	await control.connect();
	const recall = () => control.request("session.command", { kind: "recall", id: "one" }, { requestId: "same" });
	if (limit === 128 * 1024) {
		expect((await recall()).value).toEqual(draft);
		await expect(recall()).rejects.toMatchObject({ code: "conflict" });
	} else await expect(recall()).rejects.toMatchObject({ code: "failed", source: "worker" });
	expect(seen).toHaveLength(1);
	expect(await control.request("session.command", { kind: "retry" })).toEqual({ value: null });
});

it("撤回末片到达前过期，迟到回执不应切断同键新交换", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let last = "";
	const { control, b } = pair((frame, from) => {
		if (from === "worker" && frame.type === "event.part" && Number(frame.offset) + 49152 >= Number(frame.total)) {
			last = JSON.stringify(frame);
			return false;
		}
		return true;
	});
	await control.connect();
	const key = { requestId: "expired" };
	const expired = expect(
		control.request("session.command", { kind: "clear" }, { ...key, deadline: Date.now() + 100 }),
	).rejects.toMatchObject({ code: "expired" });
	await vi.advanceTimersByTimeAsync(101);
	await expired;
	expect(last.length).toBeGreaterThan(0);
	b.send(last);
	await expect(control.request("session.command", { kind: "clear" }, key)).rejects.toMatchObject({ code: "conflict" });
	expect(await control.request("session.command", { kind: "retry" })).toEqual({ value: null });
});

it("超时后同键长输入未结束时不能无限挂接等待者", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { control, seen } = pair(undefined, held);
	await control.connect();
	const repeat = () => control.request("session.command", prompt, { requestId: "same", deadline: Date.now() + 100 });
	try {
		const first = expect(repeat()).rejects.toMatchObject({ code: "expired" });
		await vi.advanceTimersByTimeAsync(101);
		await first;
		const second = repeat().catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(101);
		expect(await second).toMatchObject({ code: "busy", source: "worker" });
		expect(seen).toHaveLength(1);
	} finally {
		release();
	}
});

it.each(["method", "exchange", "executionId"])("大回执不能借用不匹配的 %s", async (fault) => {
	const { control, b } = pair((frame, from) => {
		if (from !== "control" || frame.type !== "request") return true;
		const { version, epoch, family, requestId, exchange, executionId } = frame;
		const bytes = Buffer.from(
			JSON.stringify({
				version,
				epoch,
				family,
				requestId,
				exchange,
				executionId,
				...(fault === "method" ? {} : { [fault]: "wrong" }),
				type: "response",
				result: { value: input },
			}),
		);
		const digest = createHash("sha256").update(bytes).digest("hex");
		for (let offset = 0; offset < bytes.length; offset += 49152) {
			b.send(
				JSON.stringify({
					version,
					epoch,
					family,
					type: "event.part",
					digest,
					offset,
					total: bytes.length,
					data: bytes.toString("base64", offset, offset + 49152),
				}),
			);
		}
		return false;
	});
	await control.connect();
	await expect(
		control.request("session.command", fault === "method" ? { kind: "retry" } : { kind: "clear" }),
	).rejects.toMatchObject({ code: "invalid" });
});

it.each(["missing", "wrongEpoch", "revoke", "expiry", "digest"])("长输入 %s 时不进入 Worker 执行", async (fault) => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let parts = 0;
	const { control, worker, lease, seen } = pair((frame, from) => {
		if (from !== "control" || frame.type !== "event.part") return true;
		parts++;
		if (fault === "digest") frame.digest = "0".repeat(64);
		if (fault === "expiry" && parts > 1) return false;
		if (parts === 2) {
			if (fault === "missing") return false;
			if (fault === "wrongEpoch") frame.epoch = 5;
			if (fault === "revoke") queueMicrotask(() => lease.abort());
		}
		return true;
	});
	await control.connect();
	const outcome = expect(control.request("session.command", prompt)).rejects.toMatchObject({ code: "disconnected" });
	await vi.advanceTimersByTimeAsync(15001);
	await outcome;
	expect(parts).toBeGreaterThan(2);
	expect(worker.signal.aborted).toBe(true);
	expect(seen).toEqual([]);
});
