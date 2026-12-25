import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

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
