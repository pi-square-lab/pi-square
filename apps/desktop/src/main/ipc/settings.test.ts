import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcRenderer, WebUtils } from "electron";
import { expect, it, vi } from "vitest";
import { createSystemApi } from "../../preload/apis/system.js";

const { handlers, agentSettings, modelsConfig } = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	agentSettings: { theme: "dark" },
	modelsConfig: {
		reads: 0,
		watching: false,
		defaultModel: "magpie/chat",
		providers: new Map([["magpie", { source: "template", templateId: "magpie" }]]),
	},
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
		removeHandler: (name: string) => handlers.delete(name),
	},
}));
vi.mock("../agent-settings/settings-document-store.js", () => ({ readAgentSettingsDocument: () => agentSettings }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock("../models/presets/sync.js", async () => {
	const { PRESET_PROVIDERS } = await import("../models/presets/catalog.js");
	return {
		startPresetModelsAutoSync: () => vi.fn(),
		listPresetProviders: () => ({
			catalogSource: "snapshot",
			providers: PRESET_PROVIDERS.map(({ id, displayName, api, baseUrl, icon, managedBy }) => ({
				id,
				displayName,
				api,
				baseUrl,
				icon,
				managedBy,
				catalogModels: [],
			})),
		}),
	};
});
vi.mock("../models/model-settings-host.js", () => ({
	startModelsConfigWatcher: () => {
		modelsConfig.watching = true;
		return () => {
			modelsConfig.watching = false;
		};
	},
	getDesktopModelSettingsService: () => ({
		getConfig: async () => {
			modelsConfig.reads++;
			return { defaultModel: modelsConfig.defaultModel, providers: Object.fromEntries(modelsConfig.providers) };
		},
		removeProvider: async (id: string) => {
			modelsConfig.providers.delete(id);
			modelsConfig.defaultModel = "";
		},
	}),
}));

it("注册设置时不探测或删除 Magpie 旧预设，不暴露升级通知，仍能查看受管目录", async () => {
	const { registerSettingsIpc } = await import("./settings.js");
	const dispose = registerSettingsIpc();
	const ipc = { invoke: async (name: string) => handlers.get(name)?.({}) };
	const { models } = createSystemApi(ipc as unknown as IpcRenderer, {} as WebUtils);
	try {
		expect((await models.listPresets()).providers.find((provider) => provider.id === "magpie")).toMatchObject({
			managedBy: "magpie",
		});
		expect(modelsConfig.providers.get("magpie")).toEqual({ source: "template", templateId: "magpie" });
		expect(modelsConfig.defaultModel).toBe("magpie/chat");
		expect(modelsConfig.reads).toBe(0);
		expect(modelsConfig.watching).toBe(true);
		expect(handlers.has("pi-square:models:take-magpie-handover-notice")).toBe(false);
		expect(models).not.toHaveProperty("takeMagpieHandoverNotice");
	} finally {
		dispose();
	}
	expect(modelsConfig.watching).toBe(false);
	expect(handlers.has("pi-square:models:list-presets")).toBe(false);
});

it("通过设置桥接保存 HTTP/3 只更新桌面配置，注销后不再接受调用", async () => {
	const home = await mkdtemp(join(tmpdir(), "pi-square-http3-ipc-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	try {
		vi.resetModules();
		const { configureChromiumHttp3 } = await import("../bootstrap/chromium-http3.js");
		const switches = new Set<string>();
		configureChromiumHttp3(
			{
				appendSwitch: (key) => {
					switches.add(key);
				},
				hasSwitch: (key) => switches.has(key),
			},
			home,
			false,
		);
		const { registerSettingsIpc } = await import("./settings.js");
		const dispose = registerSettingsIpc();
		const ipc = {
			invoke: async (name: string, ...args: unknown[]) => {
				const handler = handlers.get(name);
				if (!handler) throw new Error(`Missing handler: ${name}`);
				return handler({}, ...args);
			},
		};
		const { settings } = createSystemApi(ipc as unknown as IpcRenderer, {} as WebUtils);
		try {
			expect((await settings.getChromiumHttp3()).enabled).toBe(false);
			expect(await settings.setChromiumHttp3(true)).toMatchObject({ enabled: true, restartRequired: true });
			expect((await settings.getChromiumHttp3()).enabledAtLaunch).toBe(false);
			expect(JSON.parse(await readFile(join(home, "desktop-config.json"), "utf8"))).toMatchObject({
				chromiumHttp3: true,
			});
			expect(agentSettings).toEqual({ theme: "dark" });
		} finally {
			dispose();
		}
		await expect(settings.getChromiumHttp3()).rejects.toThrow("Missing handler");
		await expect(settings.setChromiumHttp3(false)).rejects.toThrow("Missing handler");
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});
