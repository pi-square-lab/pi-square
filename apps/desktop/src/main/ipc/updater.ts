import { app, ipcMain } from "electron";
import { readCurrentReleaseNote } from "../current-release-note.js";
import { getAppLanguage } from "../i18n/index.js";
import { getAppVersion, updaterService } from "../updater.js";

export function registerUpdaterIpc(): () => void {
	ipcMain.handle("pi-square:updater:check", async () => {
		return updaterService.check();
	});

	ipcMain.handle("pi-square:updater:sync", async () => {
		await updaterService.syncInBackground();
	});

	ipcMain.handle("pi-square:updater:get-state", () => {
		return updaterService.getState();
	});

	ipcMain.handle("pi-square:updater:get-current-version", () => {
		return getAppVersion();
	});

	ipcMain.handle("pi-square:updater:get-current-release-note", () => {
		return (
			readCurrentReleaseNote({
				version: getAppVersion(),
				isPackaged: app.isPackaged,
				resourcesPath: process.resourcesPath,
				cwd: process.cwd(),
				language: getAppLanguage(),
			}) ?? null
		);
	});

	ipcMain.handle("pi-square:updater:download", async () => {
		return updaterService.startDownload();
	});

	ipcMain.handle("pi-square:updater:install", async () => {
		await updaterService.install();
	});

	ipcMain.handle("pi-square:updater:dismiss", () => {
		updaterService.dismissReady();
	});

	ipcMain.handle("pi-square:updater:cancel", () => {
		updaterService.cancel();
	});

	return () => {
		ipcMain.removeHandler("pi-square:updater:check");
		ipcMain.removeHandler("pi-square:updater:sync");
		ipcMain.removeHandler("pi-square:updater:get-state");
		ipcMain.removeHandler("pi-square:updater:get-current-version");
		ipcMain.removeHandler("pi-square:updater:get-current-release-note");
		ipcMain.removeHandler("pi-square:updater:download");
		ipcMain.removeHandler("pi-square:updater:install");
		ipcMain.removeHandler("pi-square:updater:dismiss");
		ipcMain.removeHandler("pi-square:updater:cancel");
	};
}
