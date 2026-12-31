import { EventEmitter } from "node:events";
import type { IpcRenderer } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createSessionApi } from "./session.js";

describe("createSessionApi trace propagation", () => {
	it("会话授权单独返回取消状态，不创建会话或提交消息", async () => {
		const invoke = vi.fn(async () => ({ status: "cancelled" }));
		const { session } = createSessionApi(Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer);
		const input = { cwd: "C:/workspace", scenario: "project" as const };
		await expect(session.prepare(input)).resolves.toEqual({ status: "cancelled" });
		expect(invoke.mock.calls).toEqual([["pi-square:session:prepare", input]]);
	});
	it("授权窗只提示对应目录，提前失败也会清除等待状态并取消订阅", async () => {
		const channel = "pi-square:session:admission-visibility";
		const ipc = Object.assign(new EventEmitter(), {
			invoke: async () => {
				ipc.emit(channel, {}, { cwd: "other", visible: true });
				ipc.emit(channel, {}, { cwd: "other", visible: false });
				ipc.emit(channel, {}, { cwd: "target", visible: true });
				throw new Error("closed");
			},
		});
		const { session } = createSessionApi(ipc as unknown as IpcRenderer);
		const seen: boolean[] = [];
		await expect(
			session.prepare({ cwd: "target", scenario: "project" }, (visible) => seen.push(visible)),
		).rejects.toThrow("closed");
		expect(seen).toEqual([true, false]);
		expect(ipc.listenerCount(channel)).toBe(0);
	});
	it("审批先于界面挂载到达时只回放本页仍未结算的请求", () => {
		const ipc = new EventEmitter();
		const { session } = createSessionApi(ipc as unknown as IpcRenderer);
		const send = (requestId: string) =>
			ipc.emit("pi-square:session:sandbox-grant-request", {}, { requestId, sessionId: "s" });
		const resolve = (requestId: string, sessionId = "s") =>
			ipc.emit("pi-square:session:sandbox-grant-resolved", {}, { requestId, sessionId });
		send("retired");
		resolve("retired");
		send("first");
		resolve("first", "other");
		const seen: string[] = [];
		const off = session.onSandboxGrantRequest(({ requestId }) => seen.push(requestId));
		expect(seen).toEqual(["first"]);
		send("first");
		send("second");
		off();
		resolve("first");
		send("third");
		expect(seen).toEqual(["first", "second"]);
		const remounted: string[] = [];
		const stop = session.onSandboxGrantRequest(({ requestId }) => remounted.push(requestId));
		expect(remounted).toEqual(["second", "third"]);
		stop();
	});
	it("仅查询指定项目下的会话访问能力，不请求历史列表", async () => {
		const access = { readHistory: true, resume: false, rename: false, delete: false };
		const invoke = vi.fn(async () => access);
		const session = createSessionApi(Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer).session;
		await expect(session.resolveSessionAccess("ssh://h/srv/project", "C:/sessions/file.jsonl")).resolves.toEqual(
			access,
		);
		expect(invoke.mock.calls).toEqual([
			["pi-square:session:resolve-access", "ssh://h/srv/project", "C:/sessions/file.jsonl"],
		]);
	});

	it("不向渲染进程暴露旧会话摘录入口", () => {
		const { session } = createSessionApi(new EventEmitter() as unknown as IpcRenderer);
		expect(session).not.toHaveProperty("createHandoff");
	});

	it("forwards the same correlation envelope for create and prompt", async () => {
		const response = { sessionId: "session-1", sessionPath: "original", forkDisabled: true };
		const invoke = vi.fn(async (channel: string) => (channel === "pi-square:session:create" ? response : undefined));
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;
		const traceContext = { interactionId: "00000000-0000-4000-8000-000000000001" };

		await expect(session.create({ cwd: "C:/workspace" }, "conversation", traceContext)).resolves.toEqual(response);
		await session.prompt("session-1", { text: "hello" }, traceContext);

		expect(invoke).toHaveBeenNthCalledWith(
			1,
			"pi-square:session:create",
			{ cwd: "C:/workspace" },
			"conversation",
			traceContext,
		);
		expect(invoke).toHaveBeenNthCalledWith(
			2,
			"pi-square:session:prompt",
			"session-1",
			{ text: "hello" },
			traceContext,
		);
		const request = { text: "@skill:review" };
		await session.prompt("session-1", request, traceContext, ["review"]);
		expect(invoke).toHaveBeenNthCalledWith(3, "pi-square:session:prompt", "session-1", request, traceContext, [
			"review",
		]);
	});

	it("exposes MCP Task snapshot, cancellation and cleanup channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.listMcpTasks("session-1");
		await session.cancelMcpTask("task-record-1");
		await session.clearFinishedMcpTasks("session-1");

		expect(invoke).toHaveBeenNthCalledWith(1, "pi-square:session:mcp-tasks-list", "session-1");
		expect(invoke).toHaveBeenNthCalledWith(2, "pi-square:session:mcp-tasks-cancel", "task-record-1");
		expect(invoke).toHaveBeenNthCalledWith(3, "pi-square:session:mcp-tasks-clear-finished", "session-1");
	});

	it("resumes after a failed reply through its own channel instead of the plain continue path", async () => {
		const ipc = Object.assign(new EventEmitter(), {
			invoke: async (...args: unknown[]) => args,
		}) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await expect(session.resumeAfterFailure("session-1")).resolves.toEqual([
			"pi-square:session:resume-after-failure",
			"session-1",
		]);
	});

	it("exposes queued context compaction without using the interrupting prompt path", async () => {
		const invoke = vi.fn(async () => ({ status: "queued", id: "compact-1", pendingCount: 1 }));
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.queueContextCompaction("session-1");

		expect(invoke).toHaveBeenCalledWith("pi-square:session:queue-context-compaction", "session-1");
	});

	it("安全停止与强制中断携带目标回合，并兼容无条件中断", async () => {
		const invoke = vi.fn(async () => "requested");
		const session = createSessionApi(Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer).session;
		await expect(session.requestStopAtCheckpoint("s1", "t1")).resolves.toBe("requested");
		await session.abort("s1", "t1");
		await session.abort("s1");
		expect(invoke.mock.calls).toEqual([
			["pi-square:session:request-stop-at-checkpoint", "s1", "t1"],
			["pi-square:session:abort", "s1", "t1"],
			["pi-square:session:abort", "s1"],
		]);
	});

	it("exposes queue send-now, recall, and remove channels", async () => {
		const invoke = vi.fn(async () => null);
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.sendQueuedMessageNow("session-1", "q-1");
		await session.recallQueuedMessage("session-1", "q-2");
		await session.removeQueuedMessage("session-1", "q-3");

		expect(invoke.mock.calls).toEqual([
			["pi-square:session:queue-send-now", "session-1", "q-1"],
			["pi-square:session:queue-recall", "session-1", "q-2"],
			["pi-square:session:queue-remove", "session-1", "q-3"],
		]);
	});

	it("后台输出只按会话和任务 ID 查询，区分空输出、不可用及读取失败", async () => {
		const ipc = Object.assign(new EventEmitter(), {
			async invoke(channel: string, ...args: unknown[]) {
				expect(channel).toBe("pi-square:session:background-task-output");
				expect(args).toHaveLength(2);
				const [sessionId, taskId] = args;
				if (sessionId !== "one") return undefined;
				if (taskId === "failed") throw new Error("Output unavailable");
				if (taskId === "empty") return "";
				return taskId === "done" ? "command output" : undefined;
			},
		}) as unknown as IpcRenderer;
		const { session } = createSessionApi(ipc);
		await expect(session.readBackgroundTaskOutput("one", "done")).resolves.toBe("command output");
		await expect(session.readBackgroundTaskOutput("two", "done")).resolves.toBeUndefined();
		await expect(session.readBackgroundTaskOutput("one", "empty")).resolves.toBe("");
		await expect(session.readBackgroundTaskOutput("one", "failed")).rejects.toThrow("Output unavailable");
	});

	it("本机查看按父会话和任务取回结果，不触发模型或历史读取", async () => {
		const ipc = Object.assign(new EventEmitter(), {
			async invoke(channel: string, session: string, target: string) {
				if (channel !== "pi-square:session:subagent-result") throw new Error("Unexpected channel");
				return session === "one" && target === "child" ? "review" : undefined;
			},
		}) as unknown as IpcRenderer;
		const { session } = createSessionApi(ipc);
		expect(await session.readSubagentResult("one", "child")).toBe("review");
		expect(await session.readSubagentResult("two", "child")).toBeUndefined();
	});

	it("exposes goal lifecycle channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.getGoalState("session-1");
		await session.startGoal("session-1", "Ship");
		await session.pauseGoal("session-1", "goal-1");
		await session.resumeGoal("session-1", "goal-1");
		await session.clearGoal("session-1", "goal-1");

		expect(invoke.mock.calls).toEqual([
			["pi-square:session:goal-get-state", "session-1"],
			["pi-square:session:goal-start", "session-1", "Ship"],
			["pi-square:session:goal-pause", "session-1", "goal-1"],
			["pi-square:session:goal-resume", "session-1", "goal-1"],
			["pi-square:session:goal-clear", "session-1", "goal-1"],
		]);
	});

	it("exposes the MCP Apps surface proxy channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = Object.assign(new EventEmitter(), { invoke }) as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.getMcpAppSurface("surface-1");
		await session.callMcpAppTool({ surfaceId: "surface-1", name: "refresh", arguments: { page: 1 } });
		await session.readMcpAppResource({ surfaceId: "surface-1", uri: "ui://data" });
		await session.releaseMcpAppSurface("surface-1");

		expect(invoke).toHaveBeenNthCalledWith(1, "pi-square:session:mcp-app-surface-get", "surface-1");
		expect(invoke).toHaveBeenNthCalledWith(2, "pi-square:session:mcp-app-call-tool", {
			surfaceId: "surface-1",
			name: "refresh",
			arguments: { page: 1 },
		});
		expect(invoke).toHaveBeenNthCalledWith(3, "pi-square:session:mcp-app-read-resource", {
			surfaceId: "surface-1",
			uri: "ui://data",
		});
		expect(invoke).toHaveBeenNthCalledWith(4, "pi-square:session:mcp-app-release", "surface-1");
	});

	it("forwards session search requests through the dedicated channel", async () => {
		const invoke = vi.fn(async () => "search-1");
		const ipc = { invoke, on: vi.fn(), removeListener: vi.fn() } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.searchSessions({ query: "release plan", limit: 20 }, vi.fn());

		expect(invoke).toHaveBeenCalledWith("pi-square:session:search-sessions", expect.any(String), {
			query: "release plan",
			limit: 20,
		});
	});
});
