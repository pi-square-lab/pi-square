import { createAssistantMessageEventStream } from "@tengen/ai";
import { createEmptyConversationDocument, type SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDurableLoopback, createDurablePeer, hostModelHandlers } from "../src/durable.js";
import { remotePorts } from "../src/durable-session/control.js";
import { dto } from "../src/durable-session/wire.js";

const scope = { subject: "control", family: "s", epoch: 1, revision: "r", cwd: "cwd", agentId: "a" };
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
