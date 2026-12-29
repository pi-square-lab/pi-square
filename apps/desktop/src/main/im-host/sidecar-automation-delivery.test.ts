import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidecarHooks } from "./sidecar-manager.js";

type FakeChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };

const spawnedChildren: FakeChild[] = [];

vi.mock("node:child_process", () => ({
	spawn: () => {
		const child = new EventEmitter() as FakeChild & Record<string, unknown>;
		const stdin = new PassThrough();
		child.pid = 4321;
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = stdin;
		child.kill = () => {
			setImmediate(() => child.emit("exit", 0, null));
			return true;
		};
		stdin.on("finish", () => setImmediate(() => child.emit("exit", 0, null)));
		child.exitCode = null;
		spawnedChildren.push(child);
		return child;
	},
}));

vi.mock("../ipc/fs.js", () => ({ DEFAULT_IM_CONVERSATION_CWD: "/fixture" }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ info() {}, error() {}, warn() {}, debug() {} }) }));
vi.mock("../models/probe.js", () => ({ probeModelProvider: vi.fn(async () => ({ ok: true })) }));
vi.mock("../proxy/proxy-host.js", () => ({ windowsImProxyEnv: () => ({}) }));
vi.mock("./binary-resolver.js", () => ({ resolveImGatewayBinary: () => ({ path: "/gateway" }) }));
vi.mock("./coding-agent-spec.js", () => ({
	buildCodingAgentSpec: vi.fn(() => ({
		bin: process.execPath,
		packageDir: "/fixture",
		prefixArgs: [],
		runAsNode: true,
	})),
}));
vi.mock("./proxy-env.js", () => ({
	electronProxyResolver: {},
	resolveSidecarProxyEnv: vi.fn(async () => ({ env: {}, source: "direct" })),
}));
vi.mock("./credential-store.js", () => ({
	loadCredentials: () => ({}),
	saveCredentials: vi.fn(() => ({ mode: "plaintext" })),
}));
vi.mock("./config-store.js", async (original) => {
	const config = await original<{ defaultImConfig(): object }>();
	return { ...config, loadImConfig: () => ({ ...config.defaultImConfig(), enabled: true }), saveImConfig() {} };
});
vi.mock("./state-store.js", async (original) => ({
	...(await original<Record<string, unknown>>()),
	loadImState: () => ({ version: 3, sessions: [] }),
	saveImState() {},
}));
const { SidecarManager } = await import("./sidecar-manager.js");
const { ImHost } = await import("./index.js");
const { probeModelProvider } = await import("../models/probe.js");
const { saveCredentials } = await import("./credential-store.js");
const { buildCodingAgentSpec } = await import("./coding-agent-spec.js");
const { resolveSidecarProxyEnv } = await import("./proxy-env.js");

function emitFromSidecar(child: FakeChild, event: Record<string, unknown>): void {
	child.stdout.write(`${JSON.stringify(event)}\n`);
}

/** Collects the frames the manager writes to the sidecar's stdin. */
function framesWrittenTo(child: FakeChild): Array<Record<string, unknown>> {
	const frames: Array<Record<string, unknown>> = [];
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString("utf-8").split("\n")) {
			if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
		}
	});
	return frames;
}

function sidecarConfig() {
	return { binaryPath: "/gateway", conversationCwd: "/conversation", state: [], codingAgent: buildCodingAgentSpec() };
}

async function startedManager(
	readyCapabilities: string[] | undefined,
	automationDeliveryTimeoutMs = 5_000,
	hooks: SidecarHooks = {},
) {
	const manager = new SidecarManager({
		readyTimeoutMs: 5_000,
		shutdownGraceMs: 50,
		backoffMs: [60_000],
		automationDeliveryTimeoutMs,
		hooks,
	});
	await manager.start(sidecarConfig);
	const child = spawnedChildren.at(-1) as FakeChild;
	const frames = framesWrittenTo(child);
	const ready = new Promise<void>((resolve) => child.stdout.once("data", () => setImmediate(resolve)));
	emitFromSidecar(child, { type: "ready", version: "test", transport: "stub", capabilities: readyCapabilities });
	await ready;
	return { manager, child, frames };
}

async function waitForDeliveryFrame(frames: Array<Record<string, unknown>>): Promise<Record<string, unknown>> {
	await vi.waitFor(() => expect(frames.some((frame) => frame.type === "automation_delivery")).toBe(true));
	return frames.find((frame) => frame.type === "automation_delivery") as Record<string, unknown>;
}

afterEach(() => {
	spawnedChildren.length = 0;
});

describe("自动化结果投递到 Claw", () => {
	it("按 requestId 收到成功回执后结束等待", async () => {
		const { manager, child, frames } = await startedManager(["automation_delivery"]);

		const delivery = manager.deliverAutomationResult("chat-1", "晨间简报已完成");
		const request = await waitForDeliveryFrame(frames);
		expect(request).toMatchObject({ chatId: "chat-1", text: "晨间简报已完成" });
		emitFromSidecar(child, { type: "automation_delivery_result", requestId: request.requestId, ok: true });

		await expect(delivery).resolves.toBeUndefined();
		await manager.stop();
	});

	it("区分还没有可发送的聊天和渠道发送失败", async () => {
		const { manager, child, frames } = await startedManager(["automation_delivery"]);

		const noChat = manager.deliverAutomationResult("chat-1", "first");
		const noChatRequest = await waitForDeliveryFrame(frames);
		emitFromSidecar(child, {
			type: "automation_delivery_result",
			requestId: noChatRequest.requestId,
			ok: false,
			code: "no_chat",
			error: "no chat to deliver to",
		});
		await expect(noChat).resolves.toEqual({ reason: "no_chat", detail: "no chat to deliver to" });

		frames.length = 0;
		const sendFailed = manager.deliverAutomationResult("chat-1", "second");
		const sendFailedRequest = await waitForDeliveryFrame(frames);
		emitFromSidecar(child, {
			type: "automation_delivery_result",
			requestId: sendFailedRequest.requestId,
			ok: false,
			error: "quota exhausted",
		});
		await expect(sendFailed).resolves.toEqual({ reason: "send_failed", detail: "quota exhausted" });
		await manager.stop();
	});

	it("旧版网关没有声明能力时不发送新帧", async () => {
		const { manager, frames } = await startedManager(undefined);

		await expect(manager.deliverAutomationResult("chat-1", "text")).resolves.toEqual({ reason: "unsupported" });
		expect(frames.some((frame) => frame.type === "automation_delivery")).toBe(false);
		await manager.stop();
	});

	it("网关没有回执或进程退出时标记为未确认", async () => {
		const timedOut = await startedManager(["automation_delivery"], 20);
		await expect(timedOut.manager.deliverAutomationResult("chat-1", "text")).resolves.toEqual({
			reason: "unconfirmed",
		});
		await timedOut.manager.stop();

		const exited = await startedManager(["automation_delivery"]);
		const delivery = exited.manager.deliverAutomationResult("chat-1", "text");
		await waitForDeliveryFrame(exited.frames);
		exited.child.emit("exit", 1, null);
		await expect(delivery).resolves.toEqual({ reason: "unconfirmed" });
		await exited.manager.stop();
	});

	it("把网关提议的接收对话交给宿主", async () => {
		const proposals: unknown[] = [];
		const { manager, child } = await startedManager(["automation_delivery"], 5_000, {
			onDeliveryChat: (event) => proposals.push(event),
		});

		emitFromSidecar(child, { type: "delivery_chat", chatId: "dm-1", userId: "u1", explicit: false });
		await vi.waitFor(() => expect(proposals).toHaveLength(1));
		expect(proposals[0]).toMatchObject({ chatId: "dm-1", userId: "u1", explicit: false });
		await manager.stop();
	});

	it("替换渠道时旧网关不能提交接收目标、状态或下一代握手", async () => {
		const visible: string[] = [];
		const { manager, child } = await startedManager(["automation_delivery"], 5000, {
			onDeliveryChat: (e) => visible.push(e.chatId),
			onReady: (e) => visible.push(e.version),
			onStatePatch: (e) => visible.push(e.sessionPath),
		});
		try {
			const change = manager.start(() => ({ ...sidecarConfig(), conversationCwd: "/other" }));
			emitFromSidecar(child, { type: "delivery_chat", chatId: "retired-chat", userId: "old", explicit: true });
			await change;
			const next = spawnedChildren.at(-1)!;
			emitFromSidecar(child, { type: "ready", transport: "old", version: "retired-ready" });
			emitFromSidecar(child, {
				type: "state_patch",
				chatId: "old",
				userId: "old",
				sessionPath: "old-path",
				updatedAt: "",
			});
			emitFromSidecar(next, {
				type: "ready",
				transport: "new",
				version: "current",
				capabilities: ["automation_delivery"],
			});
			emitFromSidecar(next, { type: "delivery_chat", chatId: "current-chat", userId: "new", explicit: false });
			await new Promise<void>((done) => setImmediate(done));
			expect(visible).toEqual(["test", "current", "current-chat"]);
		} finally {
			await manager.stop();
		}
	});

	it.each(["response", "exit", "error"])("旧网关 %s 不得结算新投递或使当前网关离线", async (late) => {
		const { manager, child } = await startedManager(["automation_delivery"]);
		try {
			await manager.start(sidecarConfig);
			const next = spawnedChildren.at(-1)!;
			const frames = framesWrittenTo(next);
			emitFromSidecar(next, {
				type: "ready",
				transport: "new",
				version: "current",
				capabilities: ["automation_delivery"],
			});
			await new Promise<void>((done) => setImmediate(done));
			const pending = manager.deliverAutomationResult("current-chat", "current-result");
			const { requestId } = await waitForDeliveryFrame(frames);
			if (late === "response")
				emitFromSidecar(child, { type: "automation_delivery_result", requestId, ok: false, error: "old failure" });
			else if (late === "error") child.emit("error", new Error("late"));
			else child.emit("exit", 1, null);
			emitFromSidecar(next, { type: "automation_delivery_result", requestId, ok: true });
			await expect(pending).resolves.toBeUndefined();
			expect(manager.getCurrentChild()).toBe(next);
		} finally {
			await manager.stop();
		}
	});

	it("快速重配共用原进程的退出确认，只启动最后选中的渠道", async () => {
		const { manager, child } = await startedManager(["automation_delivery"]);
		try {
			const first = manager.start(() => ({ ...sidecarConfig(), conversationCwd: "/one" }));
			const last = manager.start(() => ({ ...sidecarConfig(), conversationCwd: "/two" }));
			await Promise.resolve();
			const beforeExit = spawnedChildren.length;
			await Promise.all([first, last]);
			const next = spawnedChildren.at(-1)!;
			const frames = framesWrittenTo(next);
			await new Promise<void>((done) => setImmediate(done));
			expect(beforeExit).toBe(1);
			expect(spawnedChildren).toHaveLength(2);
			expect(next).not.toBe(child);
			expect(frames).toMatchObject([{ type: "init", conversationCwd: "/two" }]);
		} finally {
			await manager.stop();
		}
	});

	it("旧网关停止期间仍可确认自己已发出的请求，但不再接收新投递", async () => {
		const { manager, child, frames } = await startedManager(["automation_delivery"]);
		const delivery = manager.deliverAutomationResult("old", "sent");
		const request = await waitForDeliveryFrame(frames);
		const stopped = manager.stop();
		emitFromSidecar(child, { type: "automation_delivery_result", requestId: request.requestId, ok: true });
		await expect(manager.deliverAutomationResult("new", "late")).resolves.toEqual({ reason: "offline" });
		await expect(delivery).resolves.toBeUndefined();
		await stopped;
		expect(frames.filter((frame) => frame.type === "automation_delivery")).toHaveLength(1);
	});

	it("退出与重启并发时停止优先，不复活旧配置", async () => {
		const { manager } = await startedManager(["automation_delivery"]);
		try {
			await Promise.all([manager.start(sidecarConfig), manager.shutdownForQuit()]);
			expect(manager.getCurrentChild()).toBeUndefined();
			expect(spawnedChildren).toHaveLength(1);
		} finally {
			await manager.stop();
		}
	});

	it("强制停止也无法核实退出时，不启动第二个网关，迟到退出后可重试", async () => {
		const { manager, child } = await startedManager(["automation_delivery"]);
		child.stdin.removeAllListeners("finish");
		Object.assign(child, { kill: () => false });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const failed = expect(manager.start(sidecarConfig)).rejects.toThrow(/exit/i);
			await vi.advanceTimersByTimeAsync(3100);
			await failed;
			expect(spawnedChildren).toHaveLength(1);
			expect(manager.getCurrentChild()).toBeUndefined();
			child.emit("exit", 0, null);
			await manager.start(sidecarConfig);
			expect(spawnedChildren).toHaveLength(2);
			expect(manager.getCurrentChild()).toBe(spawnedChildren[1]);
		} finally {
			vi.useRealTimers();
			await manager.stop();
		}
	});

	it("手动重启从宿主已应用的最新会话继续，换渠道不使用旧网关目标", async () => {
		const host = new ImHost();
		try {
			await host.bootstrap();
			const child = spawnedChildren.at(-1)!;
			const ready = {
				type: "ready",
				transport: "feishu",
				version: "fixture",
				capabilities: ["automation_delivery"],
			};
			emitFromSidecar(child, ready);
			const patch = { chatId: "dm", userId: "user", sessionPath: "original.pi/session.sqlite", updatedAt: "now" };
			emitFromSidecar(child, { type: "state_patch", ...patch });
			await new Promise<void>((done) => setImmediate(done));
			await host.restart();
			const second = spawnedChildren.at(-1)!;
			const frames = framesWrittenTo(second);
			emitFromSidecar(second, ready);
			await new Promise<void>((done) => setImmediate(done));
			expect(frames[0]).toMatchObject({ type: "init", state: [patch] });
			const switched = host.setConfig({ enabled: true, transport: "wechat" });
			emitFromSidecar(second, { type: "delivery_chat", chatId: "old", userId: "old", explicit: true });
			await switched;
			const latest = spawnedChildren.at(-1)!;
			emitFromSidecar(latest, { ...ready, transport: "wechat" });
			await new Promise<void>((done) => setImmediate(done));
			await expect(host.deliverAutomationResult("first")).resolves.toEqual({ reason: "no_chat" });
			const active = framesWrittenTo(latest);
			emitFromSidecar(latest, { type: "delivery_chat", chatId: "new", userId: "current", explicit: false });
			const delivery = host.deliverAutomationResult("second");
			const request = await waitForDeliveryFrame(active);
			expect(request).toMatchObject({ chatId: "new", text: "second" });
			emitFromSidecar(latest, { type: "automation_delivery_result", requestId: request.requestId, ok: true });
			await expect(delivery).resolves.toBeUndefined();
		} finally {
			await host.shutdownForQuit();
		}
	});

	it("停用后迟到的代理准备不再启动网关", async () => {
		let resume!: () => void;
		const gate = new Promise<void>((done) => {
			resume = done;
		});
		vi.mocked(resolveSidecarProxyEnv).mockImplementationOnce(async () => {
			await gate;
			return { env: {}, source: "direct" };
		});
		const host = new ImHost();
		try {
			const starting = host.bootstrap();
			await host.setConfig({ enabled: false });
			resume();
			await starting;
			expect(spawnedChildren).toHaveLength(0);
		} finally {
			resume();
			await host.shutdownForQuit();
		}
	});

	it.each(["disable", "quit"])("启用探测晚于 %s 返回时，不保存过期配置或恢复旧网关", async (action) => {
		const host = new ImHost();
		let complete!: () => void;
		vi.mocked(probeModelProvider).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					complete = () => resolve({ ok: true });
				}),
		);
		try {
			const enabling = host.setConfig({ enabled: true, agentModel: { provider: "fixture", model: "local" } });
			if (action === "quit") await host.shutdownForQuit();
			else await host.setConfig({ enabled: false });
			complete();
			const result = await enabling;
			expect(spawnedChildren).toHaveLength(0);
			expect(result.ok).toBe(false);
		} finally {
			await host.shutdownForQuit();
		}
	});

	it("退出后迟到的运行时初始化不能重新启动侧车", async () => {
		const host = new ImHost();
		try {
			await host.shutdownForQuit();
			await host.bootstrap();
			expect(spawnedChildren).toHaveLength(0);
		} finally {
			await host.shutdownForQuit();
		}
	});

	it("崩溃退避时切换渠道，代理准备未完成前也不能重启旧渠道", async () => {
		const host = new ImHost();
		let resume!: () => void;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await host.bootstrap();
			spawnedChildren[0]!.emit("exit", 1, null);
			vi.mocked(resolveSidecarProxyEnv).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resume = () => resolve({ env: {}, source: "direct" });
					}),
			);
			const change = host.setConfig({ enabled: true, transport: "wechat" });
			await vi.advanceTimersByTimeAsync(5500);
			const beforeReady = spawnedChildren.length;
			resume();
			await change;
			expect(beforeReady).toBe(1);
			expect(spawnedChildren).toHaveLength(2);
			const frames = framesWrittenTo(spawnedChildren[1]!);
			await new Promise<void>((done) => setImmediate(done));
			expect(frames[0]).toMatchObject({ type: "init", wechat: { enabled: true } });
		} finally {
			vi.useRealTimers();
			await host.shutdownForQuit();
		}
	});

	it("切换渠道保存失败后仍按当前渠道显示原目标", async () => {
		const host = new ImHost();
		try {
			await host.bootstrap();
			const current = spawnedChildren[0]!;
			emitFromSidecar(current, { type: "ready", transport: "feishu", version: "fixture" });
			emitFromSidecar(current, { type: "delivery_chat", chatId: "current", userId: "user", explicit: true });
			vi.mocked(saveCredentials).mockImplementationOnce(() => {
				throw new Error("unavailable");
			});
			expect((await host.setConfig({ enabled: true, transport: "wechat" })).ok).toBe(false);
			await expect(host.deliverAutomationResult("original")).resolves.toEqual({ reason: "unsupported" });
		} finally {
			await host.shutdownForQuit();
		}
	});

	it("新渠道装配失败不能继续使用旧网关，手动重启以新渠道恢复", async () => {
		const host = new ImHost();
		try {
			await host.bootstrap();
			vi.mocked(buildCodingAgentSpec).mockImplementationOnce(() => {
				throw new Error("missing runtime");
			});
			const result = await host.setConfig({ enabled: true, transport: "wechat" });
			expect(host.getStatus().sidecarPid).toBeUndefined();
			expect(result.ok).toBe(false);
			expect(host.getStatus().transport).toBe("error");
			await host.restart();
			const frames = framesWrittenTo(spawnedChildren[1]!);
			await new Promise<void>((done) => setImmediate(done));
			expect(frames[0]).toMatchObject({ type: "init", wechat: { enabled: true } });
		} finally {
			await host.shutdownForQuit();
		}
	});

	it("管道故障和退出只触发一次退避，自动重开保留最新映射并剔除已删除的聊天", async () => {
		const host = new ImHost();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await host.bootstrap();
			const current = spawnedChildren[0]!;
			const patch = { userId: "u", chatId: "dm", sessionPath: "current.jsonl", updatedAt: "now" };
			emitFromSidecar(current, { type: "state_patch", ...patch });
			emitFromSidecar(current, { type: "state_patch", ...patch, chatId: "deleted" });
			emitFromSidecar(current, { type: "state_patch", ...patch, chatId: "deleted", sessionPath: "" });
			current.stdin.emit("error", new Error("broken pipe"));
			current.emit("exit", 1, null);
			await vi.advanceTimersByTimeAsync(5000);
			expect(spawnedChildren).toHaveLength(2);
			const frames = framesWrittenTo(spawnedChildren[1]!);
			await new Promise<void>((done) => setImmediate(done));
			expect(frames[0]).toMatchObject({ type: "init", state: [patch] });
		} finally {
			vi.useRealTimers();
			await host.shutdownForQuit();
		}
	});

	it("解绑后崩溃自动重开不能恢复原账号", async () => {
		const host = new ImHost();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await host.bootstrap();
			await host.setConfig({ enabled: true, feishu: { appId: "fixture" } });
			const old = spawnedChildren.at(-1)!;
			emitFromSidecar(old, { type: "ready", version: "test", transport: "feishu" });
			emitFromSidecar(old, { type: "feishu_unbound" });
			old.emit("exit", 1, null);
			await vi.advanceTimersByTimeAsync(5000);
			const next = spawnedChildren.at(-1)!;
			expect(next).not.toBe(old);
			const frames = framesWrittenTo(next);
			await new Promise<void>((done) => setImmediate(done));
			expect(frames[0]).toMatchObject({ type: "init", feishu: { appId: "" } });
		} finally {
			vi.useRealTimers();
			await host.shutdownForQuit();
		}
	});

	it("网关未运行时直接返回离线", async () => {
		const manager = new SidecarManager();
		await expect(manager.deliverAutomationResult("chat-1", "text")).resolves.toEqual({ reason: "offline" });
	});
});
