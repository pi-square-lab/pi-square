import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { app, ipcMain } from "electron";
import type { UpdateCacheDirConfigRequest } from "../../shared/storage.js";
import { getStorageLocationOverview, updateCacheDirConfig } from "../storage/home-migration-service.js";
import { getDesktopStorageService } from "../storage/host.js";

const STORAGE_CHANNELS = {
	SCAN: "pi-square:storage:scan",
	GET_LAST_SCAN: "pi-square:storage:get-last-scan",
	CLEAN: "pi-square:storage:clean",
	TRASH_OWNER: "pi-square:storage:trash-owner",
	GET_LOCATION_OVERVIEW: "pi-square:storage:get-location-overview",
	SET_UPDATE_CACHE_DIR: "pi-square:storage:set-update-cache-dir",
} as const;

export function registerStorageIpc(): () => void {
	ipcMain.handle(STORAGE_CHANNELS.SCAN, () => getDesktopStorageService().scan());
	ipcMain.handle(STORAGE_CHANNELS.GET_LAST_SCAN, () => getDesktopStorageService().getLastScan());
	ipcMain.handle(STORAGE_CHANNELS.CLEAN, (_event, ids: unknown) => {
		if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
			throw new Error("Invalid storage item ids");
		}
		return getDesktopStorageService().clean(ids, "settings");
	});
	ipcMain.handle(STORAGE_CHANNELS.TRASH_OWNER, (_event, path: unknown) => {
		if (typeof path !== "string") throw new Error("Invalid storage owner path");
		return getDesktopStorageService().trashOwner(path);
	});
	ipcMain.handle(STORAGE_CHANNELS.GET_LOCATION_OVERVIEW, () =>
		getStorageLocationOverview({
			piSquareHome: getPiSquareHomePath(),
			userDataDir: app.getPath("userData"),
		}),
	);
	ipcMain.handle(STORAGE_CHANNELS.SET_UPDATE_CACHE_DIR, (_event, payload: unknown) => {
		if (typeof payload !== "object" || payload === null) throw new Error("Invalid update cache dir request");
		const request = payload as Partial<UpdateCacheDirConfigRequest>;
		if (typeof request.followHome !== "boolean") throw new Error("Invalid update cache dir request");
		const piSquareHome = getPiSquareHomePath();
		updateCacheDirConfig(
			{
				followHome: request.followHome,
				customDir: typeof request.customDir === "string" ? request.customDir : undefined,
			},
			{ piSquareHome },
		);
		return getStorageLocationOverview({
			piSquareHome,
			userDataDir: app.getPath("userData"),
		});
	});
	return () => {
		for (const channel of Object.values(STORAGE_CHANNELS)) ipcMain.removeHandler(channel);
	};
}
