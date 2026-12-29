import { describe, expect, it, vi } from "vitest";
import { installedPluginFixture } from "../test-support/installed-plugin";
import { PluginLocalContributions } from "./plugin-local-contributions";

describe("PluginLocalContributions", () => {
	it("publishes stable collection references and clears them in place", () => {
		const contributions = new PluginLocalContributions();
		contributions.slots.push({ id: "demo:slot", component: vi.fn() });
		const loaded = contributions.toLoadedPlugin(installedPluginFixture("demo"), async () => undefined);

		expect(loaded.slots).toBe(contributions.slots);
		contributions.clear();
		expect(loaded.slots).toEqual([]);
	});
});
