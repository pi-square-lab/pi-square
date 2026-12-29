import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { createHostAccessGate } from "../src/preload/host-access";
import config from "../vite.config";

it.each(["serve", "build"] as const)("%s 的 Renderer 启动调用必须经宿主授权，不能直接调用 preload", async (command) => {
	if (typeof config !== "function") throw new Error("Expected renderer config factory");
	const { plugins } = await config({ command, mode: command === "serve" ? "development" : "production" });
	const plugin = plugins?.find((item) => item && "name" in item && item.name === "pi-square-host-api-access");
	if (!plugin || !("transform" in plugin) || typeof plugin.transform !== "function") throw new Error("Missing host transform");
	const source = "window.piSquare.appLifecycle.whenReady()";
	const hook = plugin.transform;
	const transform = (file: string): unknown => Reflect.apply(hook, plugin, [source, resolve(import.meta.dirname, file)]);
	const result = await transform("../src/renderer/main.tsx");
	expect(result).toMatchObject({ code: expect.stringContaining('from "@shared/host-api"') });
	expect(result).toMatchObject({ code: expect.not.stringContaining("window.piSquare") });
	expect(await transform("../src/renderer/shared/host-api.ts")).toBeNull();
	expect(await transform("../src/preload/index.ts")).toBeNull();
	const gate = createHostAccessGate({ appLifecycle: { whenReady: () => "ready" } });
	vi.stubGlobal("window", { piSquare: { ...gate.api, hostAccess: gate.hostAccess } });
	try {
		vi.resetModules();
		const { hostApi } = await import("../src/renderer/shared/host-api");
		expect(hostApi.appLifecycle.whenReady()).toBe("ready");
		expect(() => gate.api.appLifecycle.whenReady()).toThrow("Host API access denied");
	} finally {
		vi.unstubAllGlobals();
	}
});
