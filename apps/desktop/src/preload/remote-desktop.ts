import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("piSquareRemoteDesktop", {
	onInput(message: unknown): void {
		ipcRenderer.send("pi-square:remote-desktop:input", message);
	},
	onControlOpen(): void {
		ipcRenderer.send("pi-square:remote-desktop:control-open");
	},
	onControlMessage(message: string): void {
		ipcRenderer.send("pi-square:remote-desktop:control-message", message);
	},
	onControlClose(reason?: string): void {
		ipcRenderer.send("pi-square:remote-desktop:control-close", reason);
	},
	onScreen(callback: (request: { id: number; active: boolean }) => void): () => void {
		const listener = (_event: Electron.IpcRendererEvent, request: { id: number; active: boolean }) =>
			callback(request);
		ipcRenderer.on("pi-square:remote-desktop:screen", listener);
		return () => ipcRenderer.removeListener("pi-square:remote-desktop:screen", listener);
	},
	screenReady(): void {
		ipcRenderer.send("pi-square:remote-desktop:screen-ready");
	},
	screenResult(id: number, streaming: boolean): void {
		ipcRenderer.send("pi-square:remote-desktop:screen-result", id, streaming);
	},
	onControlSend(callback: (message: string) => void): () => void {
		const listener = (_event: Electron.IpcRendererEvent, message: string) => callback(message);
		ipcRenderer.on("pi-square:remote-desktop:control-send", listener);
		return () => ipcRenderer.removeListener("pi-square:remote-desktop:control-send", listener);
	},
});
