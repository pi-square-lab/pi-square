import type { IpcRenderer } from "electron";
import type { BrowserCaptureApi } from "../../shared/browser-capture.js";

export function createBrowserCaptureApi(ipc: IpcRenderer): { browserCapture: BrowserCaptureApi } {
	return {
		browserCapture: {
			inspect: (target, point) => ipc.invoke("pi-square:browser-capture:inspect", target, point),
			capture: (target, url) => ipc.invoke("pi-square:browser-capture:capture", target, url),
			scroll: (target, delta) => ipc.invoke("pi-square:browser-capture:scroll", target, delta),
		},
	};
}
