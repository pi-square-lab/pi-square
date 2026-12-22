import { createAssistantMessageEventStream } from "@tengen/ai";
import { createEmptyConversationDocument, type SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createDurableApprovalGate,
	createDurableLoopback,
	createDurablePeer,
	type DurableApproval,
	hostModelHandlers,
} from "../src/durable.js";
import { remotePorts } from "../src/durable-session/control.js";
import { dto } from "../src/durable-session/wire.js";
import { workerPorts } from "../src/durable-session/worker.js";

const scope = { subject: "control", family: "s", epoch: 1, revision: "r", cwd: "cwd", agentId: "a" };
it.each(["cancel", "revoke", "allow"])("审批等待期间 %s：按原租约撤销、复核和一次性领取", async (action) => {
	const [a, b] = createDurableLoopback();
	let current = true;
	const gate = createDurableApprovalGate(() => current);
	let show!: (item: DurableApproval) => void;
	const waiting = new Promise<DurableApproval>((resolve) => {
		show = resolve;
	});
	const dismissed: string[] = [];
	const ui = createDurablePeer({
		...scope,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"approval.request"(item) {
				setImmediate(() => show(item));
				return { accepted: true };
			},
			"approval.retire"(item) {
				dismissed.push(item.approvalId);
				return { accepted: true };
			},
		},
	});
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "control",
		transport: b,
		...gate,
		handlers: gate.interactions,
	});
	onTestFinished(() => {
		ui.close();
		host.close();
		vi.useRealTimers();
	});
	await ui.connect();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const controller = new AbortController();
	const decision = gate.request(
		host,
		scope,
		{ target: "file", digest: "a".repeat(64), operationId: "original", taskId: "t", callId: "c" },
		controller.signal,
	);
	const item = await waiting;
	const confirm = () => ui.request("approval.resolve", { ...item, allowed: true });
	if (action === "cancel") controller.abort();
	if (action === "revoke") current = false;
	if (action === "allow") await vi.advanceTimersByTimeAsync(31000);
	if (action === "allow") expect(await confirm()).toEqual({ accepted: true });
	else if (action === "revoke") await expect(confirm()).rejects.toMatchObject({ code: "forbidden" });
	await vi.advanceTimersByTimeAsync(1);
	expect(await Promise.race([decision, Promise.resolve("still waiting")])).toBe(action === "allow");
	if (action === "cancel") expect(dismissed).toEqual([item.approvalId]);
	await expect(confirm()).rejects.toMatchObject({ code: "forbidden" });
});

it("Worker 超帧进度与提交仍按原窗口确认，下一次提交可继续", async () => {
	const [a, b] = createDurableLoopback();
	const received: string[] = [];
	const sizes: number[] = [];
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => received.push("gap"),
		onEvent(event) {
			received.push(`${event.eventId}:${String(event.body).length}`);
		},
	});
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: {
			...b,
			send(data) {
				sizes.push(Buffer.byteLength(data));
				b.send(data);
			},
		},
		handlers: { observe: () => ({ mode: "snapshot", position: 0, snapshot: {} }) },
	});
	onTestFinished(() => {
		worker.close();
		client.close();
	});
	await client.connect();
	await client.request("observe", { streamId: "original", window: 2 });
	const body = "海🌊".repeat(24000);
	expect(worker.publish({ kind: "progress", position: 1, eventId: "delta", body })).toBe(true);
	expect(worker.publish({ kind: "committed", position: 2, eventId: "commit", body })).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["delta:72000", "commit:72000"]);
	expect(Math.max(...sizes)).toBeLessThanOrEqual(128 * 1024);
	expect(worker.publish({ kind: "terminal", position: 2, eventId: "end", body: "ok" })).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received.at(-1)).toBe("end:2");
});

it("慢观察者不能按 32 帧窗口积压大量分片，确认后恢复发送", async () => {
	const [a, b] = createDurableLoopback();
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const received: string[] = [];
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onGap: () => received.push("gap"),
		async onEvent(event) {
			await waiting;
			received.push(event.eventId);
		},
	});
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: { observe: () => ({ mode: "snapshot", position: 0, snapshot: {} }) },
	});
	onTestFinished(() => {
		release();
		worker.close();
		client.close();
	});
	await client.connect();
	await client.request("observe", { streamId: "limited", window: 32 });
	const body = "x".repeat(3500000);
	const send = (n: number) => worker.publish({ kind: "progress", position: n, eventId: String(n), body });
	expect([send(1), send(2), send(3), send(4), send(5)]).toEqual([true, true, true, true, false]);
	release();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["1", "2", "3", "4"]);
	expect(send(5)).toBe(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(received).toEqual(["1", "2", "3", "4", "5"]);
});

it("长模型流和分页请求不耗尽业务幂等键，下一 Turn 仍可接收终帧", async () => {
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({ ...scope, role: "host", peer: "worker", transport: a });
	let frames = 0;
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "host",
		transport: b,
		handlers: {
			"model.event"({ event }) {
				return { accepted: event === ++frames };
			},
		},
	});
	onTestFinished(() => {
		worker.close();
		client.close();
	});
	await client.connect();
	for (let i = 1; i <= 4100; i++) {
		const response = await client.request("model.event", { id: i < 4100 ? "first" : "second", event: i });
		if (!response.accepted) throw new Error(`Unexpected sequence: ${i}`);
	}
	expect(frames).toBe(4100);
}, 20000);

it("静默模型在撤权时收到物理取消，迟到凭证不得启动请求", async () => {
	const [a, b] = createDurableLoopback();
	const revoke = new AbortController();
	const caller = createDurablePeer({ ...scope, role: "worker", peer: "host", transport: a });
	let started!: (signal: AbortSignal) => void;
	const ready = new Promise<AbortSignal>((resolve) => {
		started = resolve;
	});
	let launches = 0;
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: hostModelHandlers(() => host, {
			model: {
				provider: "fake",
				id: "one",
				name: "one",
				api: "openai-responses",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				contextWindow: 2048,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			authorized: () => true,
			revoked: revoke.signal,
			resolveCredential: async () => "isolated-marker",
			stream(_model, _ctx, options) {
				launches++;
				started(options!.signal!);
				return createAssistantMessageEventStream();
			},
		}),
	});
	onTestFinished(() => {
		caller.close();
		host.close();
	});
	await caller.connect();
	const request = () => caller.request("model.request", { key: "fake/one", context: { messages: [] } });
	const flight = request();
	const signal = await ready;
	revoke.abort();
	expect(signal.aborted).toBe(true);
	await expect(flight).rejects.toMatchObject({ code: "failed" });
	await expect(request()).rejects.toMatchObject({ code: "failed" });
	expect(launches).toBe(1);
});

async function setup() {
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onEvent: (event) => ports.onEvent(event),
		onGap: () => ports.onGap(),
	});
	let live = true;
	const ports = remotePorts(scope, client, () => live);
	let resume!: () => void;
	const gate = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let writes = 0;
	const cancelled = new Set<string>();
	const view = {
		path: "file",
		busy: false,
		state: { messageCount: 0 },
		queue: { paused: false, entries: [] },
		document: createEmptyConversationDocument({ sessionId: "s", createdAt: 1 }),
	};
	let position = 0;
	let last: SessionEvent | undefined;
	const worker = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: {
			open: () => ({ sessionId: "s", position }),
			observe: () => ({
				mode: "snapshot",
				position,
				snapshot: { sessionId: "s", edges: last ? [{ position, body: dto(last) }] : [] },
			}),
			"session.view": () => {
				const data = JSON.stringify(view);
				return { data, revision: 1, total: data.length };
			},
			"session.cancelWait"({ id }) {
				cancelled.add(id);
				return { accepted: true };
			},
			"session.release"() {
				resume();
				return { accepted: true };
			},
			async "session.command"(cmd) {
				if (cmd.kind === "rename") writes++;
				else await gate;
				return { value: null };
			},
			async control({ action }) {
				if (action === "abort") {
					resume();
					return { accepted: true };
				}
				await new Promise((resolve) => setTimeout(resolve, 31000));
				return { accepted: true };
			},
		},
	});
	onTestFinished(() => {
		client.close();
		worker.close();
		vi.useRealTimers();
	});
	await client.connect();
	const assembly = await ports.backend.createAssembly({
		sessionId: "s",
		cwd: "cwd",
		executionMode: "sandbox",
		getSessionId: () => "s",
	});
	const events: string[] = [];
	assembly.corePorts.eventStream.subscribe((event) => {
		if (event.type === "session.lifecycle") events.push(event.phase);
	});
	function emit(phase: "agent_start" | "agent_end" | "turn_start") {
		const eventId = String(++position);
		last = {
			type: "session.lifecycle",
			sessionId: "s",
			turnId: "turn",
			schemaVersion: 1,
			source: "runtime-core",
			phase,
			eventId,
			timestamp: 1,
		};
		worker.publish({ eventId, position, kind: "committed", body: dto(last) });
	}
	return {
		assembly,
		worker,
		events,
		emit,
		turn: assembly.corePorts.turnControl,
		cancelled,
		dispose: assembly.lifecycle.dispose,
		history: assembly.historyController,
		retire() {
			live = false;
		},
		writes: () => writes,
	};
}
it("Worker 背压超过一次退避后，挂起模型最后一个增量只投递一次", async () => {
	const { assembly, worker } = await setup();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const received: string[] = [];
	let writable = false;
	const ports = workerPorts(scope, { createAssembly: async () => assembly }, (frame) => {
		if (!writable) return false;
		received.push(frame.eventId);
		return true;
	});
	const [a, b] = createDurableLoopback();
	const client = createDurablePeer({ ...scope, role: "control", peer: "worker", transport: a });
	const server = createDurablePeer({
		...scope,
		role: "worker",
		peer: "control",
		transport: b,
		handlers: ports.handlers,
	});
	onTestFinished(() => {
		client.close();
		server.close();
	});
	await client.connect();
	await client.request("open", { sessionId: scope.family, revision: scope.revision, backend: "durable" });
	worker.publish({
		kind: "progress",
		position: 1,
		eventId: "last",
		body: {
			type: "text_delta",
			channel: "assistant",
			schemaVersion: 1,
			sessionId: scope.family,
			eventId: "last",
			delta: "visible",
		},
	});
	await vi.advanceTimersByTimeAsync(1500);
	expect(received).toEqual([]);
	writable = true;
	await vi.advanceTimersByTimeAsync(3000);
	expect(received).toEqual(["last"]);
	await ports.release();
});

it("普通等待满载时仍可同步提交、恢复观察与取消；封存的旧句柄不能写入", async () => {
	const { events, emit, turn, retire, history, writes } = await setup();
	const waits = Array.from({ length: 64 }, () => turn.promptWhenAvailable({ text: "waiting" }));
	const settled = Promise.allSettled(waits);
	emit("agent_start");
	await expect.poll(() => events).toContain("agent_start");
	for (let i = 0; i < 35; i++) emit("turn_start");
	emit("agent_end");
	await expect.poll(() => events).toContain("agent_end");
	await turn.abort();
	expect((await settled).every((r) => r.status === "fulfilled")).toBe(true);
	retire();
	await expect(history.setName("retired")).rejects.toThrow("unavailable");
	expect(writes()).toBe(0);
});

it("撤销所有排队等待的同一拍，仍能中止活动轮", async () => {
	const { turn, cancelled } = await setup();
	const controllers = Array.from({ length: 63 }, () => new AbortController());
	const pending = Promise.allSettled([
		turn.prompt({ text: "active" }),
		...controllers.map((c) => turn.promptWhenAvailable({ text: "waiting" }, c.signal)),
	]);
	for (const c of controllers) c.abort();
	await turn.abort();
	await pending;
	expect(cancelled.size).toBe(63);
});

it("满载时同时取消 64 个等待并释放，不挤掉退出回执", async () => {
	const { turn, cancelled, dispose } = await setup();
	const controllers = Array.from({ length: 64 }, () => new AbortController());
	const pending = Promise.allSettled(controllers.map((c) => turn.promptWhenAvailable({ text: "waiting" }, c.signal)));
	for (const c of controllers) c.abort();
	await dispose();
	await pending;
	expect(cancelled.size).toBe(64);
});

it("观察窗口溢出后只从新快照补交原终态，不重复开始事件", async () => {
	const { emit, events } = await setup();
	emit("agent_start");
	await expect.poll(() => events).toEqual(["agent_start"]);
	for (let i = 0; i < 34; i++) emit("turn_start");
	emit("agent_end");
	await expect.poll(() => events.filter((e) => e !== "turn_start")).toEqual(["agent_start", "agent_end"]);
});

it("显式继续与普通提示共用等待期限，不在 30 秒误报中断", async () => {
	const { turn } = await setup();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const result = turn.continue().then(
		() => "done",
		() => "expired",
	);
	await vi.advanceTimersByTimeAsync(31001);
	expect(await result).toBe("done");
});
