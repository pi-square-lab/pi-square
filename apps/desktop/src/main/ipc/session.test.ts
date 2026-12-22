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

// registerSessionIpc 依赖完整 Electron 宿主；此处只验证进程边界，实际读取和订阅生命周期由 Worker 测试覆盖。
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
