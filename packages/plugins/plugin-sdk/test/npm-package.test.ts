import { describe, expect, it } from "vitest";
import { parsePiSquareNpmPluginPackage } from "../src/npm-package.js";

const validPackage = {
	name: "@example/pi-square-plugin-demo",
	version: "1.2.3",
	piSquare: {
		schemaVersion: 1,
		type: "desktop-plugin",
		pluginId: "demo",
		archive: "release/pi-square-plugin.pisquarepkg",
	},
};

describe("parsePiSquareNpmPluginPackage", () => {
	it("parses a valid npm plugin distribution envelope", () => {
		expect(parsePiSquareNpmPluginPackage(validPackage)).toEqual(validPackage);
	});

	it("rejects archive paths that escape the npm package", () => {
		expect(() =>
			parsePiSquareNpmPluginPackage({
				...validPackage,
				piSquare: { ...validPackage.piSquare, archive: "../plugin.zip" },
			}),
		).toThrow("npm archive");
	});

	it("rejects unsupported metadata versions and extra fields", () => {
		expect(() =>
			parsePiSquareNpmPluginPackage({
				...validPackage,
				piSquare: { ...validPackage.piSquare, schemaVersion: 2 },
			}),
		).toThrow("schema version 1");
		expect(() =>
			parsePiSquareNpmPluginPackage({
				...validPackage,
				piSquare: { ...validPackage.piSquare, unexpected: true },
			}),
		).toThrow("schema version 1");
	});
});
