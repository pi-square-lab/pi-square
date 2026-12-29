import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type BootstrapResolveOptions,
	getBootstrapDirectory,
	getBootstrapPointerFilePath,
	getPiSquareConfigDirName,
	getPiSquareHomeEnvOverride,
	getPiSquareHomePath,
	getUserConfigBaseDir,
	readPiSquareBootstrapPointer,
	resolveUpdateCacheDir,
	resolveWindowsUpdateStoreRoot,
	writePiSquareBootstrapPointer,
} from "../src/index.js";

let sandbox: string;
let homeDir: string;
let customHome: string;
let env: NodeJS.ProcessEnv;
let options: BootstrapResolveOptions;

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "pi-square-pointer-"));
	homeDir = join(sandbox, "user-home");
	customHome = join(sandbox, "custom-data");
	env = { APPDATA: join(sandbox, "roaming"), LOCALAPPDATA: join(sandbox, "local") };
	options = { homeDir, env, platform: "win32" };
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

describe("pi-square bootstrap and storage", () => {
	it("uses PI_SQUARE_HOME > PI_SQUARE_CONFIG_DIR > pointer > default, without probing bypassed pointers", () => {
		expect(getBootstrapDirectory(options)).toBe(join(sandbox, "roaming", "pi-square"));
		expect(getPiSquareHomePath(options)).toBe(join(homeDir, ".pi-square"));
		expect(getPiSquareHomeEnvOverride(env)).toBeUndefined();
		expect(getPiSquareConfigDirName(env)).toBe(".pi-square");
		writePiSquareBootstrapPointer({ piSquareHome: customHome, updateDirsFollowHome: true }, options);
		expect(getPiSquareHomePath(options)).toBe(customHome);
		writeFileSync(join(customHome, "config.json"), "synthetic");
		expect(getPiSquareHomePath(options)).toBe(customHome);
		writeFileSync(getBootstrapPointerFilePath(options), "bad pointer");
		expect(() => getPiSquareHomePath(options)).toThrow(/JSON/);
		env.PI_SQUARE_CONFIG_DIR = ".pi-square-dev";
		expect(getPiSquareHomeEnvOverride(env)).toBe("PI_SQUARE_CONFIG_DIR");
		expect(getPiSquareHomePath(options)).toBe(join(homeDir, ".pi-square-dev"));
		env.PI_SQUARE_HOME = "~/isolated";
		expect(getPiSquareHomeEnvOverride(env)).toBe("PI_SQUARE_HOME");
		expect(getPiSquareHomePath(options)).toBe(join(homeDir, "isolated"));
	});

	it("只接受当前产品指针，拒绝隐式继承清理或搬迁授权", () => {
		const pointer = writePiSquareBootstrapPointer({ piSquareHome: customHome }, options);
		expect(readPiSquareBootstrapPointer(options)).toEqual(pointer);
		expect(JSON.parse(readFileSync(getBootstrapPointerFilePath(options), "utf8"))).toMatchObject({
			product: "pi-square",
			schemaVersion: 2,
			piSquareHome: customHome,
		});
		const file = getBootstrapPointerFilePath(options);
		const data = JSON.parse(readFileSync(file, "utf8"));
		for (const rejected of [
			{ legacyCleanupItems: [] },
			{ legacyUserDataDir: "legacy" },
			{ tengenHome: "previous" },
		]) {
			writeFileSync(file, JSON.stringify({ ...data, ...rejected }));
			expect(() => readPiSquareBootstrapPointer(options)).toThrow(/pointer/);
		}
	});
	it("does not use the regular update pointer under an isolated home override", () => {
		writePiSquareBootstrapPointer({ piSquareHome: customHome }, options);
		writeFileSync(getBootstrapPointerFilePath(options), "bad pointer");
		env.PI_SQUARE_HOME = join(sandbox, "test-home");
		const root = getPiSquareHomePath(options);
		expect(resolveUpdateCacheDir(root, options)).toBe(join(root, "updates", "cache"));
		expect(resolveWindowsUpdateStoreRoot(root, options)).toBe(join(root, "updates", "store"));
	});

	it("does not overwrite a foreign pointer on publication", () => {
		writePiSquareBootstrapPointer({ piSquareHome: customHome }, options);
		const file = getBootstrapPointerFilePath(options);
		const foreign = JSON.stringify({ schemaVersion: 1, product: "tengen2" });
		writeFileSync(file, foreign);
		expect(() => writePiSquareBootstrapPointer({}, options)).toThrow(/bootstrap/);
		expect(readFileSync(file, "utf8")).toBe(foreign);
	});

	it("keeps update cache and store separate and rejects a cross-kind pointer", () => {
		const root = getPiSquareHomePath(options);
		expect(resolveUpdateCacheDir(root, options)).toBe(join(sandbox, "local", "pi-square-updater"));
		expect(resolveWindowsUpdateStoreRoot(root, options)).toBe(join(sandbox, "local", "pi-square"));
		writePiSquareBootstrapPointer({ piSquareHome: customHome, updateDirsFollowHome: true }, options);
		expect(resolveUpdateCacheDir(customHome, options)).toBe(join(customHome, "updates", "cache"));
		expect(resolveWindowsUpdateStoreRoot(customHome, options)).toBe(join(customHome, "updates", "store"));
		const updateCacheDir = join(sandbox, "separate-cache");
		const updateStoreRoot = join(sandbox, "separate-store");
		writePiSquareBootstrapPointer(
			{ piSquareHome: customHome, updateDirsFollowHome: false, updateCacheDir, updateStoreRoot },
			options,
		);
		expect(resolveUpdateCacheDir(customHome, options)).toBe(updateCacheDir);
		expect(resolveWindowsUpdateStoreRoot(customHome, options)).toBe(updateStoreRoot);
		expect(() => writePiSquareBootstrapPointer({ piSquareHome: updateStoreRoot }, options)).toThrow(/ownership/);
		expect(getPiSquareHomePath(options)).toBe(customHome);
	});

	it("computes cross-platform user config base directories matching Go os.UserConfigDir", () => {
		expect(getUserConfigBaseDir({ platform: "win32", env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" } })).toBe(
			"C:\\Users\\a\\AppData\\Roaming",
		);
		expect(getUserConfigBaseDir({ platform: "darwin", homeDir: "/Users/a", env: {} })).toBe(
			join("/Users/a", "Library", "Application Support"),
		);
		expect(getUserConfigBaseDir({ platform: "linux", homeDir: "/home/a", env: { XDG_CONFIG_HOME: "/xdg" } })).toBe(
			"/xdg",
		);
		expect(getUserConfigBaseDir({ platform: "linux", homeDir: "/home/a", env: {} })).toBe(join("/home/a", ".config"));
	});
});
