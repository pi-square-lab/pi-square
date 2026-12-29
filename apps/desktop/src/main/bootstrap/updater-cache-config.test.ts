import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electronUpdater from "electron-updater";
import { afterEach, describe, expect, it } from "vitest";
import {
	createConfiguredElectronUpdater,
	resolveEffectiveElectronUpdaterCacheDir,
	resolveElectronUpdaterBaseCachePath,
} from "./updater-cache-config.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-square-updater-cache-config-"));
	tempDirs.push(dir);
	return dir;
}

interface FakeElectronApp {
	readonly isPackaged: boolean;
	whenReady(): Promise<void>;
	getVersion(): string;
	getName(): string;
	getAppPath(): string;
	getPath(name: string): string;
	quit(): void;
	relaunch(): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
}

interface FakeElectronModule {
	readonly app: FakeElectronApp;
	readonly autoUpdater: EventEmitter;
}

type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;

interface ModuleWithPrivateLoad {
	_load: ModuleLoadFn;
}

async function withFakeElectronModule<T>(fakeElectron: FakeElectronModule, run: () => Promise<T> | T): Promise<T> {
	const moduleApi = Module as unknown as ModuleWithPrivateLoad;
	const originalLoad = moduleApi._load;
	moduleApi._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
		if (request === "electron") return fakeElectron;
		return originalLoad.call(this, request, parent, isMain);
	};
	try {
		return await run();
	} finally {
		moduleApi._load = originalLoad;
	}
}

function createFakeElectronModule(userDataDir = "/user-data"): FakeElectronModule {
	return {
		app: {
			whenReady: () => Promise.resolve(),
			getVersion: () => "0.1.6",
			getName: () => "pi-square",
			isPackaged: true,
			getAppPath: () => "/app",
			getPath: () => userDataDir,
			quit: () => {},
			relaunch: () => {},
			once: () => {},
		},
		autoUpdater: new EventEmitter(),
	};
}

interface InspectableUpdater {
	readonly app: {
		readonly version: string;
		readonly name: string;
		readonly isPackaged: boolean;
		readonly userDataPath: string;
		readonly baseCachePath: string;
	};
	readonly httpExecutor: {
		readonly request?: unknown;
		readonly download?: unknown;
	} | null;
	updateConfigPath: string;
	readonly clientPromise: Promise<{ readonly executor?: unknown }> | null;
	setFeedURL(
		options:
			| { readonly provider: "generic"; readonly url: string }
			| { readonly provider: "github"; readonly owner: string; readonly repo: string },
	): void;
	getOrCreateDownloadHelper(): Promise<{ readonly cacheDir: string }>;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("updater-cache-config", () => {
	it("resolves electron-updater baseCachePath without double-nesting pi-square-updater", () => {
		expect(resolveElectronUpdaterBaseCachePath("C:\\Users\\a\\AppData\\Local\\pi-square-updater")).toBe(
			"C:\\Users\\a\\AppData\\Local",
		);
		expect(resolveEffectiveElectronUpdaterCacheDir("C:\\Users\\a\\AppData\\Local\\pi-square-updater")).toBe(
			join("C:\\Users\\a\\AppData\\Local", "pi-square-updater"),
		);
		expect(resolveElectronUpdaterBaseCachePath("D:\\PiSquareData\\updates\\cache")).toBe(
			"D:\\PiSquareData\\updates\\cache",
		);
		expect(resolveEffectiveElectronUpdaterCacheDir("D:\\PiSquareData\\updates\\cache")).toBe(
			join("D:\\PiSquareData\\updates\\cache", "pi-square-updater"),
		);
		expect(resolveElectronUpdaterBaseCachePath("/home/a/.pi-square/updates/pi-square-updater")).toBe(
			"/home/a/.pi-square/updates",
		);
	});

	it.each([
		["win32", undefined, electronUpdater.NsisUpdater],
		["darwin", undefined, electronUpdater.MacUpdater],
		["linux", undefined, electronUpdater.AppImageUpdater],
		["linux", "deb", electronUpdater.DebUpdater],
		["linux", "rpm", electronUpdater.RpmUpdater],
		["linux", "pacman", electronUpdater.PacmanUpdater],
	] as const)(
		"uses native constructor with non-null httpExecutor and overridden baseCachePath on %s (packageType=%s)",
		async (platform, packageType, ExpectedClass) => {
			const resourcesDir = createTempDir();
			if (packageType) {
				writeFileSync(join(resourcesDir, "package-type"), `${packageType}\n`, "utf8");
			}
			const fakeElectron = createFakeElectronModule();

			await withFakeElectronModule(fakeElectron, () => {
				const updater = createConfiguredElectronUpdater({
					targetCacheDir: "/tmp/pi-square-data/updates/pi-square-updater",
					platform,
					resourcesPath: resourcesDir,
				});
				const inspected = updater as unknown as InspectableUpdater;

				expect(updater).toBeInstanceOf(ExpectedClass);
				expect(inspected.app.baseCachePath).toBe("/tmp/pi-square-data/updates");
				expect(inspected.app.version).toBe("0.1.6");
				expect(inspected.app.name).toBe("pi-square");
				expect(inspected.app.isPackaged).toBe(true);
				expect(inspected.httpExecutor).not.toBeNull();
				expect(typeof inspected.httpExecutor?.request).toBe("function");
				expect(typeof inspected.httpExecutor?.download).toBe("function");
			});
		},
	);

	it("wires the native httpExecutor into both GitHub and Generic providers and resolves final download cacheDir", async () => {
		const sandbox = createTempDir();
		const targetCacheDir = join(sandbox, "custom-home", "updates", "cache");
		const updateConfigPath = join(sandbox, "app-update.yml");
		writeFileSync(
			updateConfigPath,
			"provider: github\nowner: pi-square-agent\nrepo: piSquare\nupdaterCacheDirName: pi-square-updater\n",
			"utf8",
		);

		await withFakeElectronModule(createFakeElectronModule(join(sandbox, "user-data")), async () => {
			const updater = createConfiguredElectronUpdater({
				targetCacheDir,
				platform: "win32",
			}) as unknown as InspectableUpdater;

			updater.setFeedURL({ provider: "github", owner: "pi-square-agent", repo: "pi-square" });
			const githubProvider = await updater.clientPromise;
			expect(githubProvider?.executor).toBe(updater.httpExecutor);

			updater.setFeedURL({ provider: "generic", url: "http://127.0.0.1:45678/" });
			const genericProvider = await updater.clientPromise;
			expect(genericProvider?.executor).toBe(updater.httpExecutor);

			updater.updateConfigPath = updateConfigPath;
			const helper = await updater.getOrCreateDownloadHelper();
			expect(helper.cacheDir).toBe(resolveEffectiveElectronUpdaterCacheDir(targetCacheDir));
		});
	});

	it("preserves ElectronHttpExecutor proxy login forwarding from the native constructor", async () => {
		await withFakeElectronModule(createFakeElectronModule(), () => {
			const updater = createConfiguredElectronUpdater({
				targetCacheDir: "/tmp/pi-square-data/updates/cache",
				platform: "win32",
			});
			const received: Array<{ authInfo: unknown; callback: unknown }> = [];
			updater.on("login", (authInfo, callback) => {
				received.push({ authInfo, callback });
			});

			const httpExecutor = (
				updater as unknown as {
					httpExecutor?: { proxyLoginCallback?: (authInfo: unknown, callback: unknown) => void };
				}
			).httpExecutor;
			const authInfo = { host: "proxy.example.com", isProxy: true };
			const reply = () => {};
			httpExecutor?.proxyLoginCallback?.(authInfo, reply);

			expect(received).toEqual([{ authInfo, callback: reply }]);
		});
	});
});
