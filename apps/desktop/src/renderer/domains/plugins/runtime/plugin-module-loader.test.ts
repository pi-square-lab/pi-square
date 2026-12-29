import type { PluginDefinition } from "@pi-square-lab/plugin-sdk";
import type { InstalledPlugin } from "@preload/api";
import { afterEach, describe, expect, it, vi } from "vitest";

interface StubRemote {
	name: string;
	entry: string;
}

const mocks = vi.hoisted(() => ({
	// Mirrors what the real federation host ends up holding, so the tests read the
	// registered state instead of how many times registration was requested.
	remotes: [] as StubRemote[],
	loadRemote: vi.fn(),
}));

vi.mock("@module-federation/enhanced/runtime", () => ({
	createInstance: () => ({
		registerRemotes: (remotes: StubRemote[], options?: { force?: boolean }) => {
			for (const remote of remotes) {
				const index = mocks.remotes.findIndex((item) => item.name === remote.name);
				if (index === -1) mocks.remotes.push(remote);
				else if (options?.force) mocks.remotes[index] = remote;
			}
		},
		loadRemote: mocks.loadRemote,
	}),
}));
vi.mock("./plugin-shared-modules", () => ({ createPluginRuntimeShared: () => ({}) }));

import { loadPluginDefinition } from "./plugin-module-loader";

function stubFetchableEntry(): void {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(
			new Response("{}", {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		),
	);
}

function installedPlugin(id: string, remoteName: string, entryUrl: string): InstalledPlugin {
	return {
		id,
		source: "system",
		trustLevel: "official",
		enabled: true,
		entryUrl,
		moduleFederation: { remoteName, expose: "./plugin" },
	} as unknown as InstalledPlugin;
}

afterEach(() => {
	mocks.remotes.length = 0;
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("loadPluginDefinition", () => {
	it("拒绝用户包、开发热链、禁用状态、旧协议和错主机，不触发 fetch 或动态执行", async () => {
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			requests.push(url);
			return Response.json({});
		});
		const plugin = installedPlugin("git", "git_plugin", "pi-square-plugin://git/dist/mf-manifest.json");
		for (const override of [
			{ source: "user" },
			{ trustLevel: "community" },
			{ enabled: false },
			{ devWatch: { origin: "http://127.0.0.1" } },
			{ entryUrl: "tengen-plugin://git/dist/mf-manifest.json" },
			{ entryUrl: "pi-square-plugin://other/dist/mf-manifest.json" },
			{ entryUrl: "https://git/dist/mf-manifest.json" },
		]) {
			await expect(loadPluginDefinition({ ...plugin, ...override } as InstalledPlugin)).rejects.toThrow(
				/untrusted/i,
			);
		}
		expect(requests).toEqual([]);
		expect(mocks.remotes).toEqual([]);
		expect(mocks.loadRemote).not.toHaveBeenCalled();
	});

	it("同版本市场和随包入口独立注册，不给不匹配的受管身份加载模块", async () => {
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			requests.push(url);
			return Response.json({});
		});
		mocks.loadRemote.mockResolvedValue({ default: { activate: vi.fn() } });
		const bundled = installedPlugin("git", "git_plugin", "pi-square-plugin://git/dist/mf-manifest.json?v=1");
		const managed: InstalledPlugin = {
			...bundled,
			source: "remote",
			trustLevel: "community",
			entryUrl: "pi-square-plugin://git/dist/mf-manifest.json?v=1-market",
			marketplaceOrigin: {
				kind: "github-marketplace",
				sourceId: "pi-square-official",
				marketplace: "pi-square-marketplace",
				marketplaceVersion: "1",
				repository: "https://github.com/pi-square-lab/pi-square-marketplace",
				ref: "gh-pages",
			},
		};
		for (const override of [
			{ source: "archive" },
			{ source: "npm" },
			{ trustLevel: "official" },
			{ enabled: false },
			{ required: true },
			{ marketplaceOrigin: undefined },
			{ id: "image-gen", entryUrl: "pi-square-plugin://image-gen/dist/mf-manifest.json" },
			{ id: "pi-square-ui-design", entryUrl: "pi-square-plugin://pi-square-ui-design/dist/mf-manifest.json" },
			{ marketplaceOrigin: { ...managed.marketplaceOrigin, ref: "main" } },
			{ marketplaceOrigin: { ...managed.marketplaceOrigin, sourceId: "other" } },
			{ marketplaceOrigin: { ...managed.marketplaceOrigin, repository: "https://github.com/example/other" } },
			{ devWatch: { origin: "http://127.0.0.1" } },
		]) {
			await expect(loadPluginDefinition({ ...managed, ...override } as InstalledPlugin)).rejects.toThrow(
				/untrusted/i,
			);
		}
		expect(requests).toEqual([]);
		for (const plugin of [bundled, managed, bundled]) {
			await loadPluginDefinition(plugin);
			expect(mocks.remotes).toEqual([{ name: "git_plugin", entry: plugin.entryUrl }]);
		}
	});

	it("loads bundled content even when a development module has the same id", async () => {
		vi.stubGlobal("__PI_SQUARE_PLUGIN_DEV_MODULES__", new Map([["single-loader", { activate: vi.fn() }]]));
		const activate = vi.fn<PluginDefinition["activate"]>();
		mocks.loadRemote.mockResolvedValue({ default: { activate } });
		const fetchMock = vi.fn().mockResolvedValue(
			new Response("{}", {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const plugin = installedPlugin(
			"single-loader",
			"single_loader",
			"pi-square-plugin://single-loader/dist/mf-manifest.json?v=1",
		);

		const definition = await loadPluginDefinition(plugin);

		expect(fetchMock).toHaveBeenCalledWith(plugin.entryUrl, { cache: "no-store" });
		expect(mocks.remotes).toEqual([{ name: "single_loader", entry: plugin.entryUrl }]);
		expect(mocks.loadRemote).toHaveBeenCalledWith("single_loader/plugin", { from: "runtime" });
		expect(definition.activate).toBe(activate);
	});

	it("replaces an already loaded remote only when its entry changed", async () => {
		stubFetchableEntry();
		mocks.loadRemote.mockResolvedValue({ default: { activate: vi.fn() } });
		const first = installedPlugin(
			"reload-once",
			"reload_once",
			"pi-square-plugin://reload-once/dist/mf-manifest.json?v=1",
		);

		await loadPluginDefinition(first);
		await loadPluginDefinition(first);
		expect(mocks.remotes).toEqual([{ name: "reload_once", entry: first.entryUrl }]);

		const next = installedPlugin(
			"reload-once",
			"reload_once",
			"pi-square-plugin://reload-once/dist/mf-manifest.json?v=2",
		);
		await loadPluginDefinition(next);

		expect(mocks.remotes).toEqual([{ name: "reload_once", entry: next.entryUrl }]);
	});
});
