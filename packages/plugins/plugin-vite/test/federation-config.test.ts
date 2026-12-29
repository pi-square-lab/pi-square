import { describe, expect, it } from "vitest";
import { createPiSquarePluginFederationConfig } from "../src/index.js";

function readShared(options: Parameters<typeof createPiSquarePluginFederationConfig>[0]) {
	const shared = createPiSquarePluginFederationConfig(options).shared;
	if (shared === undefined || Array.isArray(shared)) {
		throw new Error("Expected object-form Module Federation shared config");
	}
	return shared;
}

describe("createPiSquarePluginFederationConfig", () => {
	it("does not couple every plugin to the optional host Theme UI contract", () => {
		const shared = readShared({ name: "default_plugin" });

		expect(shared).not.toHaveProperty("@pi-square-lab/theme-ui/plugin-ui");
	});

	it("does not share the optional host UI contract by default", () => {
		const shared = readShared({ name: "default_plugin" });

		expect(shared).not.toHaveProperty("@pi-square-lab/ui");
		expect(shared).not.toHaveProperty("@pi-square/ui");
	});

	it("shares the current host UI package only when explicitly enabled", () => {
		const shared = readShared({ name: "host_ui_plugin", hostUi: true });

		expect(shared).toHaveProperty("@pi-square-lab/ui", {
			singleton: true,
			import: false,
			requiredVersion: "*",
		});
		expect(shared).not.toHaveProperty("@pi-square/ui");
	});

	it("shares the host Theme UI contract only when explicitly enabled", () => {
		const shared = readShared({ name: "theme_ui_plugin", hostThemeUi: true });

		expect(shared).toHaveProperty("@pi-square-lab/theme-ui/plugin-ui", {
			singleton: true,
			import: false,
			requiredVersion: "*",
		});
		expect(shared).not.toHaveProperty("@pi-square/theme-ui/plugin-ui");
	});
});
