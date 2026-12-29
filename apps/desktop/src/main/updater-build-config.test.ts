import { expect, it, vi } from "vitest";
import { resolveReleasePageUrl, resolveUpdaterMode } from "./updater-build-config.js";

vi.mock("electron", () => ({ app: { isPackaged: true, getVersion: () => "0.1.14" } }));
vi.mock("./i18n/index.js", () => ({ mainT: (key: string) => key }));

it.each(["win32", "darwin", "linux"] as const)("does not probe an untrusted %s updater", (platform) => {
	const isUpdaterActive = (): never => {
		throw new Error("Unexpected updater probe");
	};
	expect(
		resolveUpdaterMode({
			isPackaged: true,
			platform,
			macSigningMode: "adhoc",
			hasUpdateSource: true,
			isUpdaterActive,
		}),
	).toBe("external");
	expect(resolveUpdaterMode({ isPackaged: false, platform })).toBe("development");
	expect(resolveReleasePageUrl()).toBeUndefined();
	expect(resolveReleasePageUrl("example", "desktop")).toBeUndefined();
});

it("keeps QA packages disconnected even with an explicit E2E feed and install request", async () => {
	vi.stubEnv("PI_SQUARE_E2E", "1");
	vi.stubEnv("PI_SQUARE_E2E_UPDATE_URL", "https://example.invalid");
	try {
		const { updaterService, runUpgradeE2e } = await import("./updater.js");
		await updaterService.onAppReady();
		await updaterService.syncInBackground();
		const idle = { currentVersion: "0.1.14", phase: "idle", externallyManaged: true };
		expect(await updaterService.check()).toEqual(idle);
		expect(await updaterService.startDownload()).toEqual(idle);
		await updaterService.install();
		expect(updaterService.getState()).toEqual(idle);
		await expect(runUpgradeE2e()).rejects.toThrow(/not authorized/);
	} finally {
		vi.unstubAllEnvs();
	}
});
