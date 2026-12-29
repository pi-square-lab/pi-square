import type * as Vite from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mainConfig from "../vite.main.config";

vi.mock("vite", async (importOriginal) => ({
	...(await importOriginal<typeof Vite>()),
	loadEnv: () => ({}),
}));

beforeEach(() => {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("PI_SQUARE_")) vi.stubEnv(key, undefined);
	}
	vi.stubEnv("PI_SQUARE_SPEECH_INPUT_ENABLED", "false");
});
afterEach(() => vi.unstubAllEnvs());

async function buildDefines(mode: string) {
	if (typeof mainConfig !== "function") throw new Error("Expected a main config factory");
	return (await mainConfig({ command: "build", mode })).define;
}

describe("independent marketplace build configuration", () => {
	it.each<[string, string | undefined]>([
		["development", undefined],
		["production", ""],
		["opensource", "   "],
		["production", "pi-square-lab/pi-square-marketplace"],
	])("pins the official distribution in %s with repository %j", async (mode, repository) => {
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY", repository);
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_REF", " ");
		expect(await buildDefines(mode)).toMatchObject({
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY": JSON.stringify(
				"https://github.com/pi-square-lab/pi-square-marketplace",
			),
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REF": JSON.stringify("gh-pages"),
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL": JSON.stringify(""),
		});
	});

	it.each([
		["PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY", "https://user@github.com/example/market"],
		["PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY", "https://example.org/example/market"],
		["PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL", "https://user@example.org/archive.zip"],
		["PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL", "http://example.org/archive.zip"],
		["PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL", "https://example.org/archive.zip?signature=dummy"],
		["PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL", "https://example.org/archive.zip#fragment"],
	])("rejects unsafe %s without including the address in errors", async (key, value) => {
		vi.stubEnv(key, value);
		const build = buildDefines("production");
		await expect(build).rejects.toThrow(/^Marketplace (repository|archive URL) must/);
		await expect(build).rejects.not.toThrow(value);
	});

	it("uses main for a custom distribution", async () => {
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY", "example/fork");
		expect(await buildDefines("production")).toMatchObject({
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY": JSON.stringify("https://github.com/example/fork"),
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REF": JSON.stringify("main"),
		});
	});

	it("preserves explicit distribution overrides", async () => {
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY", "example/fork");
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_REF", "stable");
		vi.stubEnv("PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL", "https://example.org/archive.zip");
		expect(await buildDefines("production")).toMatchObject({
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY": JSON.stringify("https://github.com/example/fork"),
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_REF": JSON.stringify("stable"),
			"process.env.PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL": JSON.stringify("https://example.org/archive.zip"),
		});
	});
});
