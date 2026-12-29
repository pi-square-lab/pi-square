import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsConfig } from "../model-settings-service.js";

const mocks = vi.hoisted(() => ({
	atomicWriteJSON: vi.fn(),
	providerFetch: vi.fn(),
	getConfig: vi.fn(),
	replaceConfig: vi.fn(),
	fetch: vi.fn(),
	readFile: vi.fn(),
	send: vi.fn(),
	snapshot: {
		version: 9,
		fetchedAt: "2020-01-01T00:00:00.000Z",
		providers: {} as Record<string, unknown>,
		lookup: {},
	},
}));

vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile }));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => "C:/test-pi-square" }));
vi.mock("@pi-square/toolkit/atomic-write", () => ({ atomicWriteJSON: mocks.atomicWriteJSON }));
vi.mock("electron", () => ({
	net: { fetch: async () => Response.error() },
	BrowserWindow: {
		getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.send } }],
	},
}));
vi.mock("../../proxy/proxy-host.js", () => ({
	desktopModelFetch: (id?: string) => (id === undefined ? mocks.fetch : mocks.providerFetch.bind(null, id)),
}));
vi.mock("../../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock("../model-settings-host.js", () => ({
	getDesktopModelSettingsService: () => ({
		getConfig: mocks.getConfig,
		replaceConfig: mocks.replaceConfig,
	}),
}));
vi.mock("./models-dev-snapshot.generated.js", () => ({ MODELS_DEV_SNAPSHOT: mocks.snapshot }));

async function flushBackgroundRefresh(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("preset catalog background refresh", () => {
	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		mocks.snapshot.providers = {};
		mocks.readFile.mockRejectedValue(Object.assign(new Error("missing cache"), { code: "ENOENT" }));
	});

	it("从模板采纳的服务商按保存的 ID 同步；公共模型目录不复用其鉴权和路由", async () => {
		let stored: ModelsConfig = {
			providers: {
				custom: {
					source: "template",
					templateId: "openai",
					apiKey: "test-token",
					baseUrl: "https://custom.test/v1",
				},
			},
		};
		mocks.getConfig.mockImplementation(async () => structuredClone(stored));
		mocks.replaceConfig.mockImplementation(async (config: ModelsConfig) => {
			stored = config;
		});
		mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
			if (url !== "https://models.dev/api.json" || new Headers(init.headers).has("authorization"))
				return Response.error();
			return Response.json({ openai: { models: { "gpt-test": { name: "GPT Test", limit: { context: 8192 } } } } });
		});
		mocks.providerFetch.mockImplementation(async (id: string, url: string, init: RequestInit) => {
			if (id !== "custom" || url !== "https://custom.test/v1/models") return Response.error();
			if (new Headers(init.headers).get("authorization") !== "Bearer test-token") return Response.error();
			return Response.json({ data: [{ id: "gpt-test" }] });
		});
		const { syncAdoptedPresets } = await import("./sync.js");
		await syncAdoptedPresets();

		expect(stored).toMatchObject({
			providers: { custom: { models: [{ id: "gpt-test", contextWindow: 8192 }] } },
		});
	});

	it("不为已由外部管理的旧模板请求模型，换代时丢弃原请求结果", async () => {
		const current = {
			source: "template" as const,
			templateId: "openai",
			apiKey: "fixture",
			baseUrl: "https://test.invalid/v1",
		};
		const retired = { ...current, templateId: "magpie" };
		let stored: ModelsConfig = { providers: { old: retired, switching: current } };
		const requests: string[] = [];
		mocks.getConfig.mockImplementation(async () => structuredClone(stored));
		mocks.replaceConfig.mockImplementation(async (config: ModelsConfig) => {
			stored = config;
		});
		mocks.fetch.mockResolvedValue(Response.error());
		mocks.providerFetch.mockImplementation(async (id: string) => {
			requests.push(id);
			stored.providers.switching = retired;
			return Response.json({ data: [{ id: "gpt-test" }] });
		});
		const { syncAdoptedPresets } = await import("./sync.js");
		await syncAdoptedPresets();
		expect(requests).toEqual(["switching"]);
		expect(stored.providers).toEqual({ old: retired, switching: retired });
	});

	it("在线刷新失败并继续使用随包快照时不广播伪更新", async () => {
		mocks.fetch.mockRejectedValue(new Error("network unavailable"));
		const { listPresetProviders } = await import("./sync.js");

		const initial = await listPresetProviders();
		await flushBackgroundRefresh();
		const duringCooldown = await listPresetProviders();
		await flushBackgroundRefresh();

		expect(initial.catalogSource).toBe("snapshot");
		expect(duringCooldown).toMatchObject({ catalogSource: "snapshot", catalogError: { code: "network" } });
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it("在线目录成功替换随包快照时只广播一次更新", async () => {
		mocks.fetch.mockResolvedValue({
			ok: true,
			json: async () => ({
				anthropic: {
					models: {
						"claude-test": { name: "Claude Test", modalities: { output: ["text"] } },
					},
				},
			}),
		});
		const { listPresetProviders } = await import("./sync.js");

		const initial = await listPresetProviders();
		await flushBackgroundRefresh();
		const refreshed = await listPresetProviders();
		await flushBackgroundRefresh();

		expect(initial.catalogSource).toBe("snapshot");
		expect(refreshed.catalogSource).toBe("live");
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(mocks.send).toHaveBeenCalledOnce();
		expect(mocks.send).toHaveBeenCalledWith("pi-square:models:presets-updated");
	});
});

describe("Kimi 国际站与国内站", () => {
	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		mocks.readFile.mockRejectedValue(Object.assign(new Error("missing cache"), { code: "ENOENT" }));
		mocks.fetch.mockRejectedValue(new Error("network unavailable"));
		mocks.snapshot.providers = {
			kimi: { "kimi-k3": { model: { id: "kimi-k3", name: "Kimi K3" } } },
		};
	});

	it("分成两个预设、各连各的站点，未填 key 时都能看到同一份模型目录", async () => {
		const { listPresetProviders } = await import("./sync.js");

		const { providers } = await listPresetProviders();
		const global = providers.find((provider) => provider.id === "kimi");
		const china = providers.find((provider) => provider.id === "kimi-cn");

		expect(global).toMatchObject({ displayName: "Kimi (Global)", baseUrl: "https://api.moonshot.ai/v1" });
		expect(china).toMatchObject({ displayName: "Kimi (China)", baseUrl: "https://api.moonshot.cn/v1" });
		expect(china?.catalogModels.map((model) => model.id)).toEqual(["kimi-k3"]);
		expect(global?.catalogModels.map((model) => model.id)).toEqual(["kimi-k3"]);
	});
});

describe("mergePreservingPresetModelOrder", () => {
	it("刷新模型时保留用户已排好的顺序、更新元数据并保留本地生图标记", async () => {
		const { mergePreservingPresetModelOrder } = await import("../../../shared/preset-models.js");
		const existing = [
			{ id: "m-fav", name: "Old Fav", imageGeneration: { textToImage: true } },
			{ id: "m-second", name: "Old Second", thinkingProtocol: "standard" as const },
			{ id: "m-deprecated", name: "Removed Upstream" },
		];
		const incoming = [
			{ id: "m-second", name: "Second v2", contextWindow: 128000 },
			{ id: "m-new", name: "Brand New" },
			{ id: "m-fav", name: "Fav v2", contextWindow: 256000 },
		];

		expect(mergePreservingPresetModelOrder(existing, incoming, "anthropic-messages")).toEqual([
			{ id: "m-fav", name: "Fav v2", contextWindow: 256000, imageGeneration: { textToImage: true } },
			{ id: "m-second", name: "Second v2", contextWindow: 128000, thinkingProtocol: "standard" },
			{ id: "m-new", name: "Brand New" },
		]);
	});
});
