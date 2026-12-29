import { expect, it, vi } from "vitest";
import { migrateLegacyPluginSettings } from "./plugin-legacy-settings-migration.js";

const home = vi.hoisted(() => vi.fn());
const write = vi.hoisted(() => vi.fn());
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: home }));
vi.mock("./plugin-storage-service.js", () => ({ writePluginFile: write }));

it("不解析旧 home、不回填历史插件设置", async () => {
	await migrateLegacyPluginSettings({ info: vi.fn(), warn: vi.fn() });
	expect(home).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});
