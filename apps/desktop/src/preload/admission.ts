import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import type { AdmissionBridge, AdmissionPage } from "../shared/admission-dialog.js";

// 授权页不加载主窗口 API，也不向页面暴露 Electron 事件对象。
const bridge: AdmissionBridge = {
	onPage(listener) {
		const receive = (_event: IpcRendererEvent, page: AdmissionPage) => listener(page);
		ipcRenderer.on("pi-square:admission:page", receive);
		ipcRenderer.send("pi-square:admission:ready");
		return () => {
			ipcRenderer.off("pi-square:admission:page", receive);
		};
	},
	respond: (response) => ipcRenderer.send("pi-square:admission:respond", response),
	cancel: () => ipcRenderer.send("pi-square:admission:cancel"),
};
contextBridge.exposeInMainWorld("admission", bridge);
