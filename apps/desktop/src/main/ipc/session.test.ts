import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { WebContents } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import type { DesktopConversationSession } from "../conversations/desktop-conversation-service.js";
import { getDesktopPlanReviewBroker } from "../conversations/plan-review-broker.js";
import { registerSessionIpc } from "./session.js";

const ipc = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	subscribed: new Set<string>(),
	createSession: vi.fn<() => Promise<DesktopConversationSession>>(),
	createHandoff: vi.fn<(source: DesktopConversationSession, verify: () => void) => Promise<typeof draft>>(),
}));
vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => [] },
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipc.handlers.set(channel, handler),
		removeHandler: (channel: string) => ipc.handlers.delete(channel),
	},
}));
vi.mock("../conversations/desktop-conversation-service.js", () => ({ getDesktopConversationService: () => ipc }));
vi.mock("../runtime.js", () => ({
	getSharedRuntime: () => ({
		getRunningSessionPaths: () => [],
		getSessionPath: () => source.sessionPath,
		onRunningChanged: () => () => {},
		subscribe(id: string) {
			ipc.subscribed.add(id);
			return () => ipc.subscribed.delete(id);
		},
	}),
}));
// 注册真实会话 IPC，但不初始化桌面进程、项目插件、系统通知或用户配置。
vi.mock("../agent-teams/team-session-service.js", () => ({
	agentTeamSessionService: { onRunningChanged: () => () => {} },
}));
vi.mock("../app-monitor/app-monitor-service.js", () => ({}));
vi.mock("../batch-tasks/batch-task-executor.js", () => ({}));
vi.mock("../conversations/desktop-session-commands.js", () => ({ createDesktopSessionCommands: () => ({}) }));
vi.mock("../conversations/desktop-session-search.js", () => ({ desktopSessionSearch: { reset: vi.fn() } }));
vi.mock("../conversations/session-query-service.js", () => ({}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({}) }));
vi.mock("../message-annotations/host.js", () => ({ forgetMessageAnnotations: vi.fn() }));
vi.mock("../notifications/index.js", () => ({ notify: vi.fn() }));
vi.mock("../pet-window.js", () => ({ sendPetCommandToWindow: vi.fn() }));
vi.mock("../plugins/plugin-catalog.js", () => ({}));
vi.mock("../scheduler/session-deletion.js", () => ({}));
vi.mock("./fs.js", () => ({}));
vi.mock("./plugin-contribution-page.js", () => ({ registerPluginContributionPageIpc: () => () => {} }));
vi.mock("./settings.js", () => ({}));

const source: DesktopConversationSession = {
	sessionId: "old",
	sessionPath: "C:/project/old.conversation.jsonl",
	cwd: "C:/project",
	listCwd: "C:/project",
	source: "interactive",
	handoffAvailable: true,
};
const draft = { cwd: source.cwd, sessionPath: "C:/project/new.pi/session.sqlite", text: "可编辑摘录" };

function handoffFixture() {
	const sender = Object.assign(new EventEmitter(), {
		mainFrame: {},
		isDestroyed: () => false,
		isLoadingMainFrame: () => false,
		send: vi.fn(),
	});
	const event = { sender, senderFrame: sender.mainFrame };
	ipc.createSession.mockReset().mockResolvedValue(source);
	ipc.createHandoff.mockReset().mockResolvedValue(draft);
	const teardown = registerSessionIpc(sender as unknown as WebContents);
	onTestFinished(() => {
		teardown();
		ipc.handlers.clear();
	});
	const open = (sessionPath = source.sessionPath, config = {}) =>
		ipc.handlers.get("tengen:session:create")!(event, { cwd: source.cwd, sessionPath, ...config }, "conversation");
	const handoff = (id: unknown = source.sessionId, frame = event.senderFrame) =>
		ipc.handlers.get("tengen:session:create-handoff")!({ sender, senderFrame: frame }, id);
	return { open, handoff, sender };
}

it("打开旧会话后按原登记对象续接，只交付可编辑草稿，目标另行打开才订阅", async () => {
	const { open, handoff } = handoffFixture();
	expect(await open()).toMatchObject({ sessionId: source.sessionId, handoffAvailable: true });
	ipc.createHandoff.mockImplementationOnce(async (original, verify) => {
		expect(original).toBe(source);
		verify();
		return draft;
	});
	expect(await handoff()).toEqual(draft);
	expect([...ipc.subscribed]).toEqual([source.sessionId]);
	ipc.createSession.mockResolvedValueOnce({
		...source,
		sessionPath: draft.sessionPath,
		sessionId: "new",
		handoffAvailable: undefined,
	});
	expect(await open(draft.sessionPath)).not.toHaveProperty("handoffAvailable");
	expect([...ipc.subscribed]).toEqual([source.sessionId, "new"]);
	await expect(handoff("new")).rejects.toThrow("Session handoff unavailable");
});

it("续接拒绝未登记、无能力、非主帧、无效 ID 和等待交互的请求，不调用创建服务", async () => {
	const { open, handoff } = handoffFixture();
	await expect(handoff()).rejects.toThrow("Session handoff unavailable");
	ipc.createSession.mockResolvedValueOnce({ ...source, handoffAvailable: undefined });
	expect(await open(source.sessionPath, { handoffAvailable: true })).not.toHaveProperty("handoffAvailable");
	await expect(handoff()).rejects.toThrow("Session handoff unavailable");
	await open();
	await expect(handoff(source.sessionId, {})).rejects.toThrow("Invalid session viewer owner");
	await expect(handoff(" ")).rejects.toThrow("Invalid sessionId");
	await expect(handoff({ sessionId: source.sessionId })).rejects.toThrow("Invalid sessionId");
	const broker = getDesktopPlanReviewBroker();
	const question = broker.handle({ sessionId: source.sessionId, requestId: "review", plan: "计划" });
	await expect(handoff()).rejects.toThrow("Session handoff unavailable");
	expect(ipc.createHandoff.mock.calls).toEqual([]);
	broker.cancelAll();
	await question;
	expect(await handoff()).toEqual(draft);
});

it.each(["主帧更换", "同 ID 重新登记", "出现待审批"])("续接期间%s，服务复核与最终交付均拒绝", async (change) => {
	const { open, handoff, sender } = handoffFixture();
	await open();
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	ipc.createHandoff.mockImplementationOnce(async () => {
		await gate;
		return draft;
	});
	const result = handoff();
	const verify = ipc.createHandoff.mock.calls[0][1];
	if (change === "主帧更换") sender.mainFrame = {};
	else if (change === "同 ID 重新登记") {
		ipc.createSession.mockResolvedValueOnce({ ...source });
		await open();
	} else {
		void getDesktopPlanReviewBroker().handle({ sessionId: source.sessionId, requestId: "later", plan: "计划" });
	}
	const error = change === "主帧更换" ? "Invalid session viewer owner" : "Session handoff unavailable";
	expect(verify).toThrow(error);
	finish();
	await expect(result).rejects.toThrow(error);
});

it("清空默认会话只委托受保护的目录命令，不得绕过单条删除再递归扫目录", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const start = source.indexOf("ipcMain.handle(CHANNELS.CLEAR_DEFAULT_CONVERSATION");
	const end = source.indexOf("ipcMain.handle(CHANNELS.CLEAR_DEFAULT_ARTIFACTS", start);
	expect(start).toBeGreaterThan(0);
	expect(end).toBeGreaterThan(start);
	const handler = source.slice(start, end);
	expect(handler).not.toMatch(/rmExceptPreserved|\brm\(|recursive:\s*true/);
	expect(handler).toContain("clearDefaultSessions(");
});

it("清空产物由主帧委托领域层，不能直接递归删除会话工作区", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const start = source.indexOf("ipcMain.handle(CHANNELS.CLEAR_DEFAULT_ARTIFACTS");
	expect(start).toBeGreaterThan(0);
	const handler = source.slice(start, source.indexOf("\n\t});", start));
	expect(handler).toContain("assertViewerOwner(event)");
	expect(handler).toContain("clearDefaultArtifacts(");
	expect(handler).not.toMatch(/\brm\(|recursive:\s*true/);
});

it("受管分支交锁由原窗口主帧触发并走交互会话清理", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const handler = source.slice(
		source.indexOf("CHANNELS.CREATE,"),
		source.indexOf("ipcMain.handle(CHANNELS.LIST_PROJECTS"),
	);
	expect(handler).toMatch(/assertViewerOwner\(event\);\s*return disposeInteractiveSession\(id\)/);
	expect(handler).toContain("result.forkDisabled");
	expect(handler).not.toContain("config.forkDisabled");
});

it("搜索仅由窗口主帧发起，重载、崩溃及卸载均取消检索", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	for (const action of ["start", "cancel"]) {
		const start = source.indexOf(`ipcMain.handle(SESSION_SEARCH_CHANNELS.${action}`);
		expect(start).toBeGreaterThan(0);
		expect(source.slice(start, source.indexOf("\n\t});", start))).toContain("assertViewerOwner(event)");
	}
	const resets = source.match(/desktopSessionSearch\.reset\(webContents\)/g);
	expect(resets).toHaveLength(3);
});

// registerSessionIpc 依赖完整 Electron 宿主；此处只验证进程边界，实际读取和订阅生命周期由 Worker 测试覆盖。
it("手动查看审阅结果只允许原窗口主帧，在异步扩展返回后复核归属", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const start = source.indexOf("ipcMain.handle(CHANNELS.SUBAGENT_RESULT");
	expect(start).toBeGreaterThan(0);
	const handler = source.slice(start, source.indexOf("\n\t});", start));
	expect(handler).toMatch(
		/assertViewerOwner\(event\)[\s\S]*await runtime.invokeSessionExtension\(sessionId, CODING_AGENT_SUBAGENT_RESULT, \{ target \}\);\s*assertViewerOwner\(event\)/,
	);
});

it("手动查看后台输出只在原窗口主帧校验会话与任务，异步返回前复核归属", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	expect(source).toContain('BACKGROUND_TASK_OUTPUT: "tengen:session:background-task-output"');
	const start = source.indexOf("ipcMain.handle(CHANNELS.BACKGROUND_TASK_OUTPUT");
	expect(start).toBeGreaterThan(0);
	const handler = source.slice(start, source.indexOf("\n\t});", start));
	const [before, after] = handler.split(
		"await runtime.invokeSessionExtension(sessionId, CODING_AGENT_BACKGROUND_TASK_OUTPUT, { taskId });",
	);
	expect(before).toContain("assertViewerOwner(event)");
	expect(before).toContain('assertNonEmptyString(sessionId, "sessionId")');
	expect(before).toContain('assertNonEmptyString(taskId, "taskId")');
	expect(after).toMatch(/^\s*assertViewerOwner\(event\);\s*return /);
});

it("计划模式 IPC 将切换请求交给异步扩展并返回处理结果", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const start = source.indexOf("ipcMain.handle(CHANNELS.PLAN_MODE_SET_PERMISSION_MODE");
	expect(start).toBeGreaterThan(0);
	const handler = source.slice(start, source.indexOf("\n\t});", start));
	expect(handler).toContain("return runtime.invokeSessionExtension(sessionId, CODING_AGENT_PERMISSION_MODE_SET");
});

it("keeps synchronous file history reads out of both preview and live viewer IPC", () => {
	const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
	const start = source.indexOf("ipcMain.handle(CHANNELS.VIEWER_OPEN");
	const end = source.indexOf("ipcMain.handle(CHANNELS.VIEWER_UNSUBSCRIBE", start);
	expect(start).toBeGreaterThan(0);
	expect(end).toBeGreaterThan(start);
	const handlers = source.slice(start, end);
	expect(handlers).not.toContain("readSessionHistoryFromFile(");
	expect(handlers).toContain("viewer.open(");
	expect(handlers).toContain("viewer.subscribe(");
});
