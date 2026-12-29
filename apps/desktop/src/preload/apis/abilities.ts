import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent, onIpcVoidEvent } from "./helper.js";

export function createAbilitiesApi(ipc: IpcRenderer): Pick<DesktopApi, "abilities"> {
	return {
		abilities: {
			getLedger: () => ipc.invoke("pi-square:abilities:get-ledger"),
			listLocalPresentations: () => ipc.invoke("pi-square:abilities:list-local-presentations"),
			recordMcpInstall: (runtimeName, version, metadata) =>
				ipc.invoke("pi-square:abilities:record-mcp-install", runtimeName, version, metadata),
			listOpenMarketplace: () => ipc.invoke("pi-square:abilities:list-open-marketplace"),
			refreshOpenMarketplace: () => ipc.invoke("pi-square:abilities:refresh-open-marketplace"),
			listOpenMarketplaces: () => ipc.invoke("pi-square:abilities:list-open-marketplaces"),
			refreshOpenMarketplaces: () => ipc.invoke("pi-square:abilities:refresh-open-marketplaces"),
			listMarketplaceSources: () => ipc.invoke("pi-square:abilities:list-marketplace-sources"),
			addMarketplaceSource: (input) => ipc.invoke("pi-square:abilities:add-marketplace-source", input),
			updateMarketplaceSource: (id, input) => ipc.invoke("pi-square:abilities:update-marketplace-source", id, input),
			clearMarketplaceSourceCredential: (id) =>
				ipc.invoke("pi-square:abilities:clear-marketplace-source-credential", id),
			removeMarketplaceSource: (id) => ipc.invoke("pi-square:abilities:remove-marketplace-source", id),
			refreshMarketplaceSource: (id) => ipc.invoke("pi-square:abilities:refresh-marketplace-source", id),
			onOpenMarketplacesUpdated: (handler) =>
				onIpcVoidEvent(ipc, "pi-square:abilities:open-marketplaces-updated", handler),
			installOpenAbility: (type, slug, sourceId) =>
				ipc.invoke("pi-square:abilities:install-open-ability", type, slug, sourceId),
			prepareOpenMcpAbility: (slug, sourceId) =>
				ipc.invoke("pi-square:abilities:prepare-open-mcp-ability", slug, sourceId),
			onMcpRuntimeProgress: (handler) => onIpcEvent(ipc, "pi-square:abilities:mcp-runtime-progress", handler),
			getOpenMcpSetupStatus: () => ipc.invoke("pi-square:abilities:get-open-mcp-setup-status"),
			removeOpenMcpRuntime: (slug, sourceId) =>
				ipc.invoke("pi-square:abilities:remove-open-mcp-runtime", slug, sourceId),
		},
	};
}
