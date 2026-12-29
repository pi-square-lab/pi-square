import { EventEmitter } from "node:events";
import type { CodingAgentSandboxAuthorizationFunctionRequest } from "@pi-square/coding-agent/function-extensions";
import type { WebContents } from "electron";
import { expect, it } from "vitest";
import { DesktopSandboxAuthorizationBroker } from "./sandbox-authorization-broker.js";
import { bindSandboxAuthorizationPage } from "./sandbox-authorization-page.js";

const request: CodingAgentSandboxAuthorizationFunctionRequest = {
	requestId: "r",
	sessionId: "s",
	title: "Allow?",
	message: "Read sample",
	toolName: "read",
	capability: "file.read",
	target: "sample",
	resolvedTarget: "sample",
	sensitive: true,
};

it("替换审批页面后旧确认失效，旧页面注销不影响新页面", async () => {
	const broker = new DesktopSandboxAuthorizationBroker();
	const yes = async () => "allow_once" as const;
	const unregister = broker.setInteractiveHandler(yes);
	const previous = broker.handle(request);
	const dispose = broker.setInteractiveHandler(yes);
	unregister();
	expect(await previous).toBe("deny");
	expect(await broker.handle(request)).toBe("allow_once");
	dispose();
	expect(await broker.handle(request)).toBe("deny");
});

it("Electron 完成导航时仍在加载，停止加载后接收审批；失败或崩溃不能复活旧页面", async () => {
	const broker = new DesktopSandboxAuthorizationBroker();
	let loading = true;
	const frame = {};
	const contents = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isLoadingMainFrame: () => loading,
		mainFrame: frame,
	});
	const page = bindSandboxAuthorizationPage(
		contents as unknown as WebContents,
		broker,
		async () => "allow_once",
		new Map(),
	);
	contents.emit("did-finish-load");
	loading = false;
	contents.emit("did-stop-loading");
	expect(await broker.handle(request)).toBe("allow_once");
	const pending = broker.handle(request);
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	contents.emit("did-stop-loading");
	expect(await pending).toBe("deny");
	expect(await broker.handle(request)).toBe("deny");
	contents.emit("did-finish-load");
	expect(await broker.handle(request)).toBe("allow_once");
	contents.emit("render-process-gone");
	contents.emit("did-stop-loading");
	expect(await broker.handle(request)).toBe("deny");
	page.dispose();
	contents.emit("did-finish-load");
	expect(await broker.handle(request)).toBe("deny");
});
