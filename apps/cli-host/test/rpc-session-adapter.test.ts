import type { AssistantMessage } from "@pi-square/ai";
import type { RpcSessionInitialization, RpcSessionState } from "@pi-square/coding-agent/rpc";
import { type RuntimeHostSession, RuntimeObservationHub, type SessionEvent } from "@pi-square/runtime-core";
import { describe, expect, test, vi } from "vitest";
import { RpcSessionEventAdapter } from "../src/rpc/rpc-session-event-adapter.js";
import { createRpcRuntimeCapabilities } from "../src/rpc/runtime-host/rpc-runtime-capabilities.js";

describe("受管 RPC 会话", () => {
	test("IM 只暴露文本、状态和中止，拒绝宿主外的能力和目录读取", async () => {
		const fixture = await createAdapterFixture();
		expect(fixture.adapter.profile.commands).toEqual(["prompt", "abort", "get_state"]);
		await expect(required(fixture.adapter.state).readState()).resolves.toMatchObject({
			sessionId: "session-1",
			sessionFile: "family/session.sqlite",
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			isCompacting: true,
			autoCompactionEnabled: true,
			pendingMessageCount: 2,
		} satisfies Partial<RpcSessionState>);
		expect(() => required(fixture.adapter.state).readMessages()).toThrow("Unsupported controlled CLI");
		expect(fixture.adapter.session).toBeUndefined();
		expect(fixture.adapter.commands).toBeUndefined();
		expect(fixture.adapter.model).toBeUndefined();
		expect(fixture.adapter.memory).toBeUndefined();
		expect(fixture.adapter.retry).toBeUndefined();
		await expect(required(fixture.adapter.turn).steer("unexpected")).rejects.toThrow("Unsupported controlled CLI");
		await expect(required(fixture.adapter.turn).followUp("unexpected")).rejects.toThrow("Unsupported controlled CLI");
		expect(fixture.prompt).not.toHaveBeenCalled();
		await fixture.adapter.dispose();
	});

	test("缺少 IM 桥先拒绝；重试初始化成功后只能绑定一次，关闭只重试失败的资源", async () => {
		const fixture = await createAdapterFixture();
		const init = createInitialization();
		await expect(fixture.adapter.initialize({ ...init, hostBridge: undefined })).rejects.toThrow(
			"requires a host bridge",
		);
		expect(fixture.attach).not.toHaveBeenCalled();
		await fixture.adapter.initialize(init);
		await expect(fixture.adapter.initialize(init)).rejects.toThrow("already initialized");
		expect(fixture.attach).toHaveBeenCalledOnce();
		const frames: unknown[] = [];
		fixture.adapter.subscribe((frame) => frames.push(frame));
		await fixture.adapter.shutdown();
		const failure = new Error("session cleanup failed");
		fixture.disposeSession.mockRejectedValueOnce(failure);
		const expected = { name: "AggregateError", message: "Failed to dispose RPC Runtime host", errors: [failure] };
		await Promise.all([
			expect(fixture.adapter.dispose()).rejects.toMatchObject(expected),
			expect(fixture.adapter.dispose()).rejects.toMatchObject(expected),
		]);
		await fixture.adapter.dispose();
		await fixture.adapter.dispose();
		fixture.emit(sessionEvent({ type: "session.lifecycle", phase: "agent_start" }));
		expect(frames).toEqual([]);
		expect(fixture.detach).toHaveBeenCalledOnce();
		expect(fixture.disposeSession).toHaveBeenCalledTimes(2);
	});

	test("普通 RPC 没有 IM 桥、本地工具或可写历史入口，拒绝后仍向同一族发送", async () => {
		const { adapter, prompt } = await createAdapterFixture("rpc");
		const init = createInitialization();
		await expect(adapter.initialize(init)).rejects.toThrow("does not support a host bridge");
		await adapter.initialize({ ...init, hostBridge: undefined });
		const management = required(adapter.session);
		await expect(management.newSession()).rejects.toThrow("Unsupported controlled CLI");
		await expect(management.switchSession("old.jsonl")).rejects.toThrow("Unsupported controlled CLI");
		await expect(management.fork("entry")).rejects.toThrow("Unsupported controlled CLI");
		await expect(management.exportHtml("old.jsonl")).rejects.toThrow("Unsupported controlled CLI");
		expect(adapter.bash).toBeUndefined();
		expect(adapter.commands).toBeUndefined();
		await required(adapter.turn).prompt("/extension value", { source: "rpc" });
		expect(prompt).toHaveBeenCalledWith("session-1", {
			text: "/extension value",
			images: undefined,
			streamingBehavior: undefined,
		});
		await adapter.dispose();
	});

	test("delivers agent_end only after the active turn command has settled", async () => {
		const fixture = await createAdapterFixture();
		const frames: unknown[] = [];
		fixture.adapter.subscribe((frame) => frames.push(frame));
		let finishPrompt: (() => void) | undefined;
		fixture.prompt.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishPrompt = () => resolve({ status: "completed" });
					fixture.emit(sessionEvent({ type: "session.lifecycle", phase: "agent_end" }));
				}),
		);

		const prompt = required(fixture.adapter.turn).prompt("hello", { source: "rpc" });
		await Promise.resolve();
		expect(frames).toEqual([]);

		finishPrompt?.();
		await prompt;
		expect(frames).toEqual([{ type: "agent_end" }]);
	});

	test("reports a failed turn result when no terminal event was emitted", async () => {
		const fixture = await createAdapterFixture();
		fixture.prompt.mockResolvedValueOnce({ status: "failed", error: { message: "turn setup failed" } });

		await expect(required(fixture.adapter.turn).prompt("hello", { source: "rpc" })).rejects.toThrow(
			"turn setup failed",
		);
	});

	test("uses agent_end as the sole outcome when a failed result already emitted the terminal event", async () => {
		const fixture = await createAdapterFixture();
		const frames: unknown[] = [];
		fixture.adapter.subscribe((frame) => frames.push(frame));
		fixture.prompt.mockImplementationOnce(async () => {
			fixture.emit(sessionEvent({ type: "session.lifecycle", phase: "agent_end" }));
			return { status: "failed", error: { message: "Provider stream failed" } };
		});

		await expect(required(fixture.adapter.turn).prompt("hello", { source: "rpc" })).resolves.toBeUndefined();
		expect(frames).toEqual([{ type: "agent_end" }]);
	});

	test("uses agent_end as the sole outcome when the turn command throws after the terminal event", async () => {
		const fixture = await createAdapterFixture();
		const frames: unknown[] = [];
		fixture.adapter.subscribe((frame) => frames.push(frame));
		fixture.prompt.mockImplementationOnce(async () => {
			fixture.emit(sessionEvent({ type: "session.lifecycle", phase: "agent_end" }));
			throw new Error("late turn rejection");
		});

		await expect(required(fixture.adapter.turn).prompt("hello", { source: "rpc" })).resolves.toBeUndefined();
		expect(frames).toEqual([{ type: "agent_end" }]);
	});
});

describe("RPC session event compatibility", () => {
	test("adapts a top-level assistant channel event only at the RPC boundary", () => {
		const adapter = new RpcSessionEventAdapter();
		const partial = { role: "assistant", content: [] } as unknown as AssistantMessage;
		const event = {
			schemaVersion: 1,
			channel: "assistant",
			sessionId: "session-1",
			eventId: "event-1",
			timestamp: 100,
			source: "agent",
			turnId: "turn-1",
			modelCallIndex: 0,
			sequence: 2,
			type: "text_delta",
			contentIndex: 0,
			delta: "hello",
			partial,
		} satisfies SessionEvent;

		expect(adapter.map(event)).toEqual([
			{
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello", partial },
			},
		]);
	});

	test("maps the event fields consumed by IM gateway without claiming full legacy parity", () => {
		const adapter = new RpcSessionEventAdapter();
		const frames = [
			...adapter.map(sessionEvent({ type: "session.lifecycle", phase: "agent_start" })),
			...adapter.map(sessionEvent({ type: "session.lifecycle", phase: "turn_start" })),
			...adapter.map(
				sessionEvent({
					type: "tool.start",
					toolCallId: "call-1",
					toolName: "read",
					args: { path: "README.md" },
					startedAt: 10,
				}),
			),
			...adapter.map(
				sessionEvent({
					type: "tool.end",
					toolCallId: "call-1",
					toolName: "read",
					isError: false,
					result: { content: [] },
					startedAt: 10,
					durationMs: 5,
					phases: [],
				}),
			),
			...adapter.map(
				sessionEvent({
					type: "session.path_changed",
					previousSessionId: "session-1",
					previousPath: "one/session.sqlite",
					path: "two/session.sqlite",
					reason: "rollover",
				}),
			),
			...adapter.map(sessionEvent({ type: "session.lifecycle", phase: "turn_end" })),
			...adapter.map(sessionEvent({ type: "session.lifecycle", phase: "agent_end" })),
		];

		expect(frames).toEqual([
			{ type: "agent_start" },
			{ type: "turn_start", turnIndex: 0, timestamp: 100 },
			{
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "read",
				args: { path: "README.md" },
				startedAt: 10,
			},
			{
				type: "tool_execution_end",
				toolCallId: "call-1",
				toolName: "read",
				isError: false,
				result: { content: [] },
				startedAt: 10,
				durationMs: 5,
				phases: [],
			},
			{
				type: "session_path_changed",
				from: "one/session.sqlite",
				to: "two/session.sqlite",
				reason: "rollover",
			},
			{ type: "turn_end", turnIndex: 0 },
			{ type: "agent_end" },
		]);
	});
});

async function createAdapterFixture(backend: "rpc" | "im" = "im") {
	const sessionId = "session-1";
	const sessionPath = "family/session.sqlite";
	let listener: ((event: SessionEvent) => void) | undefined;
	const detach = vi.fn();
	const attach = vi.fn(() => detach);
	const disposeSession = vi.fn(async () => {});
	const prompt = vi.fn<(activeSessionId: string, request: unknown) => Promise<unknown>>(async () => ({
		status: "completed",
	}));
	const session = {
		get sessionId() {
			return sessionId;
		},
		get sessionPath() {
			return sessionPath;
		},
		prompt: (request: unknown) => prompt(sessionId, request),
		abort: vi.fn(async () => {}),
		readState: () => ({
			thinkingLevel: "medium",
			isStreaming: false,
			messageCount: 1,
			contextPercent: 10,
			contextWindow: 100,
			activeToolNames: [],
		}),
		readCompactionState: () => ({ isCompacting: true, autoCompactionEnabled: true }),
		readQueueModes: () => ({ steering: "all", followUp: "one-at-a-time" }),
		readPendingMessageCount: () => 2,
		readName: () => undefined,
		readDocument: () => ({
			identity: { sessionId, createdAt: 0 },
			entries: [],
			activeLeafId: null,
		}),
		readAvailableModels: () => [],
		subscribe: vi.fn((handler: (event: SessionEvent) => void) => {
			listener = handler;
			return () => {
				listener = undefined;
			};
		}),
		dispose: disposeSession,
	} as unknown as RuntimeHostSession;

	const adapter = await createRpcRuntimeCapabilities({
		backend,
		textState: true,
		assembly: { session, observations: new RuntimeObservationHub(), dispose: disposeSession },
		captureImBridge: backend === "im" ? () => attach : undefined,
	});
	return {
		adapter,
		disposeSession,
		prompt,
		attach,
		detach,
		emit(event: SessionEvent) {
			listener?.(event);
		},
	};
}

function createInitialization(): RpcSessionInitialization {
	return {
		uiContext: {} as RpcSessionInitialization["uiContext"],
		hostBridge: { sendAttachment: vi.fn(async () => ({})) },
		onShutdownRequested: vi.fn(),
		onExtensionError: vi.fn(),
	};
}

function sessionEvent(
	event:
		| { readonly type: "session.lifecycle"; readonly phase: "agent_start" | "turn_start" | "turn_end" | "agent_end" }
		| {
				readonly type: "tool.start";
				readonly toolCallId: string;
				readonly toolName: string;
				readonly args: unknown;
				readonly startedAt: number;
		  }
		| {
				readonly type: "tool.end";
				readonly toolCallId: string;
				readonly toolName: string;
				readonly isError: boolean;
				readonly result: unknown;
				readonly startedAt: number;
				readonly durationMs: number;
				readonly phases: [];
		  }
		| {
				readonly type: "session.path_changed";
				readonly previousSessionId: string;
				readonly previousPath: string;
				readonly path: string;
				readonly reason: string;
		  },
): SessionEvent {
	return {
		schemaVersion: 1,
		sessionId: "session-1",
		eventId: "event-1",
		timestamp: 100,
		source: "runtime-core",
		...event,
	} as SessionEvent;
}

function required<T>(value: T | undefined): T {
	if (!value) throw new Error("Expected capability");
	return value;
}
