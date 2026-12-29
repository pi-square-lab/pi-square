import type { IpcRenderer, IpcRendererEvent } from "electron";
import type { BrowserHostEvent, BuiltinBrowserApi } from "../../shared/builtin-browser.js";

const BUILTIN_BROWSER_EVENT_CHANNEL = "pi-square:builtin-browser:event";

export function createBuiltinBrowserApi(ipc: IpcRenderer): { browser: BuiltinBrowserApi } {
	return {
		browser: {
			listTabs: (workspaceId) => ipc.invoke("pi-square:builtin-browser:list-tabs", workspaceId),
			createTab: (input) => ipc.invoke("pi-square:builtin-browser:create-tab", input),
			closeTab: (workspaceId, tabId) => ipc.invoke("pi-square:builtin-browser:close-tab", { workspaceId, tabId }),
			selectTab: (workspaceId, tabId) => ipc.invoke("pi-square:builtin-browser:select-tab", { workspaceId, tabId }),
			navigate: (input) => ipc.invoke("pi-square:builtin-browser:navigate", input),
			action: (workspaceId, tabId, action) =>
				ipc.invoke("pi-square:builtin-browser:action", { workspaceId, tabId, action }),
			setAudioMuted: (workspaceId, tabId, muted) =>
				ipc.invoke("pi-square:builtin-browser:set-audio-muted", { workspaceId, tabId, muted }),
			openExternal: (workspaceId, tabId) =>
				ipc.invoke("pi-square:builtin-browser:open-external", { workspaceId, tabId }),
			setPresentation: (input) => ipc.invoke("pi-square:builtin-browser:set-presentation", input),
			hidePresentation: () => ipc.invoke("pi-square:builtin-browser:hide-presentation"),
			captureSnapshot: (workspaceId, tabId) =>
				ipc.invoke("pi-square:builtin-browser:capture-snapshot", { workspaceId, tabId }),
			onEvent: (listener) => {
				const handler = (_event: IpcRendererEvent, payload: BrowserHostEvent) => listener(payload);
				ipc.on(BUILTIN_BROWSER_EVENT_CHANNEL, handler);
				return () => {
					ipc.removeListener(BUILTIN_BROWSER_EVENT_CHANNEL, handler);
				};
			},
		},
	};
}
