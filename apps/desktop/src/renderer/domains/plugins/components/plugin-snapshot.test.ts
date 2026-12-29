import type { InstalledPlugin } from "@preload/api";
import { describe, expect, it, vi } from "vitest";
import { disposePlugins } from "../runtime/plugin-disposal";
import { PluginLocalContributions } from "../runtime/plugin-local-contributions";
import { installedPluginFixture as installed } from "../test-support/installed-plugin";
import { loadPluginSnapshot } from "./plugin-snapshot";

function loaded(plugin: InstalledPlugin, dispose = async (): Promise<void> => {}) {
	return new PluginLocalContributions().toLoadedPlugin(plugin, dispose);
}

describe("loadPluginSnapshot", () => {
	it("reloads only targeted plugins and preserves installed ordering", async () => {
		const a = installed("a");
		const b = installed("b");
		const previousA = loaded(a);
		const previousB = loaded(b);
		const loader = vi.fn(async (plugin: InstalledPlugin) => loaded(plugin));
		const result = await loadPluginSnapshot([b, a], [previousA, previousB], new Set(["b"]), loader, vi.fn());

		expect(loader).toHaveBeenCalledOnce();
		expect(loader).toHaveBeenCalledWith(b);
		expect(result.map((plugin) => plugin.id)).toEqual(["b", "a"]);
		expect(result[0]).not.toBe(previousB);
		expect(result[1]).toBe(previousA);
	});

	it("keeps the last-known-good activation when only the order of grants changed", async () => {
		const plugin = installed("demo");
		const previous = loaded(plugin);
		const candidate = { ...plugin, grantedPermissions: [...plugin.grantedPermissions].reverse() };
		const error = new Error("load failed");
		const onLoadError = vi.fn();
		const result = await loadPluginSnapshot(
			[candidate],
			[previous],
			new Set(["demo"]),
			async () => {
				throw error;
			},
			onLoadError,
		);

		expect(result).toEqual([previous]);
		expect(result[0]).toBe(previous);
		expect(onLoadError).toHaveBeenCalledWith(candidate, error);
	});

	it.each([
		["撤销读权限", { grantedPermissions: ["agent.command.run"] }],
		["撤销命令", { grantedCommandNames: [] }],
		["更换同版本制品", { entryUrl: "pi-square-plugin://git/dist/mf-manifest.json?v=1.0.0&reload=second" }],
		["恢复随包插件", { source: "system", trustLevel: "official", marketplaceOrigin: undefined }],
		["来源身份更换", { marketplaceOrigin: undefined }],
		["授权主机更换", { allowedNetworkHosts: ["example.com"] }],
	] satisfies [string, Partial<InstalledPlugin>][])(
		"%s 后候选激活失败，旧监听器不得留在已发布快照中",
		async (_label, changes) => {
			const plugin = installed("git");
			const listeners = new Set([plugin.id]);
			const previous = loaded(plugin, async () => {
				listeners.delete(plugin.id);
			});
			const result = await loadPluginSnapshot(
				[{ ...plugin, ...changes }],
				[previous],
				new Set([plugin.id]),
				async () => {
					throw new Error("activation failed");
				},
				vi.fn(),
			);
			// 与宿主一致：只有未保留的实例才会被释放。
			await disposePlugins(
				[previous].filter((old) => !result.includes(old)),
				"snapshot-replaced",
			);
			expect(listeners.size).toBe(0);
			expect(result).toEqual([]);
		},
	);

	it("定向刷新时不能跳过已撤权的其他插件", async () => {
		const plugin = installed("git");
		const previous = loaded(plugin);
		const result = await loadPluginSnapshot(
			[{ ...plugin, grantedPermissions: [] }],
			[previous],
			new Set(["other"]),
			async (candidate) => loaded(candidate),
			vi.fn(),
		);
		expect(result.map((item) => item.id)).toEqual([plugin.id]);
		expect(result[0]).not.toBe(previous);
	});

	it("removes disabled plugins and loads newly visible plugins even outside the target set", async () => {
		const disabled = installed("disabled");
		const loader = vi.fn(async (plugin: InstalledPlugin) => loaded(plugin));
		const result = await loadPluginSnapshot(
			[{ ...disabled, enabled: false }, installed("new")],
			[loaded(disabled)],
			new Set(["other"]),
			loader,
			vi.fn(),
		);

		expect(result.map((plugin) => plugin.id)).toEqual(["new"]);
		expect(loader).toHaveBeenCalledOnce();
	});
});
