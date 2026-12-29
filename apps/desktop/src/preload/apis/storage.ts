import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";

export function createStorageApi(ipc: IpcRenderer): Pick<DesktopApi, "storage"> {
	return {
		storage: {
			scan: () => ipc.invoke("pi-square:storage:scan"),
			getLastScan: () => ipc.invoke("pi-square:storage:get-last-scan"),
			clean: (ids) => ipc.invoke("pi-square:storage:clean", ids),
			trashOwner: (path) => ipc.invoke("pi-square:storage:trash-owner", path),
			getLocationOverview: () => ipc.invoke("pi-square:storage:get-location-overview"),
			setUpdateCacheDir: (request) => ipc.invoke("pi-square:storage:set-update-cache-dir", request),
		},
	};
}
