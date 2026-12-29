import { detectShellCandidates, type ShellCandidate } from "@pi-square/runtime-node/coding";
import { ipcMain } from "electron";
import { getRuntimeManager } from "../runtimes/manager.js";
import type { RuntimeType } from "../runtimes/types.js";
import { readCommandShellPath, writeCommandShellPath } from "../terminal/terminal-shell-settings.js";

export const RUNTIMES_CHANNELS = {
	GET_STATUS: "pi-square:runtimes:get-status",
	REINSTALL: "pi-square:runtimes:reinstall",
	UNINSTALL: "pi-square:runtimes:uninstall",
	CANCEL_INSTALL: "pi-square:runtimes:cancel-install",
	REDETECT: "pi-square:runtimes:redetect",
	INSTALL_GIT: "pi-square:runtimes:install-git",
	LIST_SHELL_CANDIDATES: "pi-square:runtimes:list-shell-candidates",
	GET_SHELL_PATH: "pi-square:runtimes:get-shell-path",
	SET_SHELL_PATH: "pi-square:runtimes:set-shell-path",
} as const;

function runtimeType(type: unknown): RuntimeType {
	if (type !== "node" && type !== "python") throw new Error("Invalid runtime type");
	return type;
}

export function registerRuntimesIpc(): () => void {
	ipcMain.handle(RUNTIMES_CHANNELS.GET_STATUS, () => {
		return getRuntimeManager().getStatus();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.REINSTALL, (_event, type: unknown) =>
		getRuntimeManager().reinstall(runtimeType(type)),
	);
	ipcMain.handle(RUNTIMES_CHANNELS.UNINSTALL, (_event, type: unknown) =>
		getRuntimeManager().uninstall(runtimeType(type)),
	);
	ipcMain.handle(RUNTIMES_CHANNELS.CANCEL_INSTALL, (_event, type: unknown) =>
		getRuntimeManager().cancelInstall(runtimeType(type)),
	);

	ipcMain.handle(RUNTIMES_CHANNELS.REDETECT, () => {
		return getRuntimeManager().redetect();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.INSTALL_GIT, () => {
		return getRuntimeManager().installGit();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.LIST_SHELL_CANDIDATES, (): ShellCandidate[] => {
		return detectShellCandidates();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.GET_SHELL_PATH, () => readCommandShellPath());

	ipcMain.handle(RUNTIMES_CHANNELS.SET_SHELL_PATH, (event, path: unknown) => {
		if (event.senderFrame !== event.sender.mainFrame) throw new Error("Untrusted shell settings caller");
		if (path !== null && typeof path !== "string") {
			throw new Error(`invalid shell path: ${String(path)}`);
		}
		writeCommandShellPath(path);
	});

	return () => {
		for (const channel of Object.values(RUNTIMES_CHANNELS)) ipcMain.removeHandler(channel);
	};
}
