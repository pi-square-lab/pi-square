import { ipcMain } from "electron";
import { readSessionToolCalls } from "../conversations/session-tool-calls.js";
import { clearDebugDir, listRequestFiles } from "../debug-writer.js";

const CHANNELS = {
	PARSE_TOOL_CALLS: "pi-square:debug:parse-tool-calls",
	LIST_REQUEST_FILES: "pi-square:debug:list-request-files",
	CLEAR_DEBUG_DIR: "pi-square:debug:clear-debug-dir",
} as const;

export function registerDebugIpc(): () => void {
	ipcMain.handle(CHANNELS.PARSE_TOOL_CALLS, async (_event, sessionPath: unknown) => {
		if (typeof sessionPath !== "string" || !sessionPath) {
			throw new Error("Invalid sessionPath");
		}
		return readSessionToolCalls(sessionPath);
	});

	ipcMain.handle(CHANNELS.LIST_REQUEST_FILES, async (_event, projectName: unknown, sessionId: unknown) => {
		if (typeof projectName !== "string" || !projectName) throw new Error("Invalid projectName");
		if (typeof sessionId !== "string" || !sessionId) throw new Error("Invalid sessionId");
		return listRequestFiles(projectName, sessionId);
	});

	ipcMain.handle(CHANNELS.CLEAR_DEBUG_DIR, async () => {
		await clearDebugDir();
	});

	return () => {
		ipcMain.removeHandler(CHANNELS.PARSE_TOOL_CALLS);
		ipcMain.removeHandler(CHANNELS.LIST_REQUEST_FILES);
		ipcMain.removeHandler(CHANNELS.CLEAR_DEBUG_DIR);
	};
}
