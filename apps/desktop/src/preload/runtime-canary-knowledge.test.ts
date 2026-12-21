// @vitest-environment jsdom

import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { canaryKnowledgeArguments } from "../shared/runtime-canary-knowledge.js";
import type { DesktopApi } from "./api.js";

const env = {
	TENGEN_DESKTOP_DEV_URL: "http://127.0.0.1:34567",
	TENGEN_UI_VERIFICATION: "1",
	TENGEN_DESKTOP_RUNTIME_CANARY: "1",
};

const exposed = vi.hoisted(() => new Map<string, unknown>());
vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: (name: string, value: unknown) => exposed.set(name, value) },
	ipcRenderer: Object.assign(new EventEmitter(), { send() {}, sendSync: () => "en", invoke: vi.fn() }),
	webUtils: { getPathForFile: vi.fn() },
}));

afterEach(() => {
	vi.unstubAllGlobals();
	exposed.clear();
	vi.resetModules();
});

it("打包、普通验证、非本机开发地址均不启用 Canary 观察", () => {
	expect(canaryKnowledgeArguments(true, env)).toBeUndefined();
	expect(canaryKnowledgeArguments(false, { ...env, TENGEN_DESKTOP_RUNTIME_CANARY: "0" })).toBeUndefined();
	expect(canaryKnowledgeArguments(false, { ...env, TENGEN_UI_VERIFICATION: "0" })).toBeUndefined();
	expect(
		canaryKnowledgeArguments(false, { ...env, TENGEN_DESKTOP_DEV_URL: "https://example.invalid" }),
	).toBeUndefined();
});

async function openPage(origin: string) {
	vi.stubGlobal("location", new URL(origin));
	const args = canaryKnowledgeArguments(false, env) ?? [];
	const previous = process.argv;
	process.argv = [...previous, ...args];
	try {
		await import("./index.js");
	} finally {
		process.argv = previous;
	}
}

it("主窗口跳转到其他来源时不向新文档提供快照", async () => {
	await openPage("http://127.0.0.1:45678");
	expect([...exposed.keys()]).toEqual(["tengen"]);
});

it.each(["malformed", "overflow"])("%s 通知不能被过滤为成功的验证样本", async (kind) => {
	const { ipcRenderer } = await import("electron");
	await openPage(env.TENGEN_DESKTOP_DEV_URL);
	if (kind === "malformed") ipcRenderer.emit("tengen:kb:processing-changed", {}, { private: "unexpected" });
	else for (let i = 0; i < 257; i++) ipcRenderer.emit("tengen:kb:statuses-changed", {});
	const read = exposed.get("__runtimeCanaryKnowledgeAudit");
	if (typeof read !== "function") throw new Error("Missing Canary observation");
	expect(() => read()).toThrow("Invalid or overflowing Canary notification stream");
	window.dispatchEvent(new Event("pagehide"));
});

it("Canary 通过真实知识库订阅读取只读通知，不开放受保护的调用", async () => {
	const { ipcRenderer } = await import("electron");
	await openPage(env.TENGEN_DESKTOP_DEV_URL);
	const api = exposed.get("tengen") as DesktopApi;
	expect(() => api.knowledge.onProcessingChanged(() => undefined)).toThrow("Host API access denied");
	const read = exposed.get("__runtimeCanaryKnowledgeAudit");
	expect(read).toBeTypeOf("function");
	if (typeof read !== "function") throw new Error("Missing Canary observation");
	const before = read();
	ipcRenderer.emit("tengen:kb:processing-changed", {}, true);
	ipcRenderer.emit("tengen:kb:statuses-changed", {}, { path: "must-not-leak" });
	ipcRenderer.emit("tengen:kb:processing-changed", {}, false);
	expect(before).toEqual([]);
	expect(read()).toEqual([
		{ type: "processing", value: true },
		{ type: "statuses" },
		{ type: "processing", value: false },
	]);
	window.dispatchEvent(new Event("pagehide"));
	ipcRenderer.emit("tengen:kb:processing-changed", {}, true);
	expect(read()).toHaveLength(3);
});
