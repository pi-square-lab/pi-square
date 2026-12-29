import type { CodingAgentSandboxAuthorizationDecision } from "@pi-square/coding-agent/function-extensions";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import type { DesktopSandboxAuthorizationBroker, SandboxAuthorizationHandler } from "./sandbox-authorization-broker.js";

/** 审批与主文档同寿命，不能只看跨导航复用的 WebContents。 */
export function bindSandboxAuthorizationPage(
	webContents: WebContents,
	broker: DesktopSandboxAuthorizationBroker,
	handler: SandboxAuthorizationHandler,
	pending: Map<string, (decision: CodingAgentSandboxAuthorizationDecision) => void>,
) {
	let remove: (() => void) | undefined;
	// Electron 的 did-finish-load 回调里 isLoadingMainFrame 仍可能为真。只对已成功加载的
	// 文档补一次就绪判定；导航失败或进程崩溃也会触发 did-stop-loading，不能单独据此授权。
	let finished = !webContents.isDestroyed() && !webContents.isLoadingMainFrame();
	function finishLoad() {
		finished = true;
		ready();
	}
	function retire() {
		finished = false;
		remove?.();
		remove = undefined;
		for (const finish of pending.values()) finish("deny");
		pending.clear();
	}
	function ready() {
		if (finished && !remove && !webContents.isDestroyed() && !webContents.isLoadingMainFrame())
			remove = broker.setInteractiveHandler(handler);
	}
	function navigate(details: { isMainFrame: boolean; isSameDocument: boolean }) {
		if (details.isMainFrame && !details.isSameDocument) retire();
	}
	webContents.on("did-start-navigation", navigate);
	webContents.on("did-finish-load", finishLoad);
	webContents.on("did-stop-loading", ready);
	webContents.on("render-process-gone", retire);
	webContents.on("destroyed", retire);
	ready();
	return {
		respond(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">, id: string, decision: unknown) {
			if (
				!remove ||
				event.sender !== webContents ||
				webContents.isDestroyed() ||
				webContents.isLoadingMainFrame() ||
				!event.senderFrame ||
				event.senderFrame !== webContents.mainFrame
			)
				return;
			pending.get(id)?.(decision === "allow_once" || decision === "allow_session" ? decision : "deny");
		},
		dispose() {
			webContents.removeListener("did-start-navigation", navigate);
			webContents.removeListener("did-finish-load", finishLoad);
			webContents.removeListener("did-stop-loading", ready);
			webContents.removeListener("render-process-gone", retire);
			webContents.removeListener("destroyed", retire);
			retire();
		},
	};
}
