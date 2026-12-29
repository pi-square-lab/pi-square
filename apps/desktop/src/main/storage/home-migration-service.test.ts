import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { getBootstrapPointerFilePath, getPiSquareHomePath, writePiSquareBootstrapPointer } from "@pi-square/action-rpc";
import { expect, it, onTestFinished, vi } from "vitest";
import { getStorageLocationOverview, updateCacheDirConfig } from "./home-migration-service.js";

function fixture() {
	const root = fs.mkdtempSync(join(import.meta.dirname, ".storage-settings-"));
	onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const old = join(root, ".tengen");
	fs.mkdirSync(old);
	fs.writeFileSync(join(old, "home-pointer.json"), "old");
	const env: NodeJS.ProcessEnv = { TENGEN_HOME: old, TENGEN_BOOTSTRAP_CONFIG_DIR: old };
	const bootstrapOptions = { homeDir: root, env, platform: "win32" as const };
	const piSquareHome = getPiSquareHomePath(bootstrapOptions);
	const userDataDir = join(piSquareHome, "electron-user-data");
	fs.mkdirSync(userDataDir);
	const deps = { piSquareHome, userDataDir, bootstrapOptions };
	return { root, old, env, deps, overview: () => getStorageLocationOverview(deps) };
}

function trackFiles() {
	const calls = [
		vi.spyOn(fs, "existsSync"),
		vi.spyOn(fs, "lstatSync"),
		vi.spyOn(fs, "readFileSync"),
		vi.spyOn(fs, "readdirSync"),
		vi.spyOn(fs, "openSync"),
		vi.spyOn(fs, "mkdirSync"),
		vi.spyOn(fs, "rmSync"),
	];
	syncBuiltinESMExports();
	onTestFinished(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});
	return (path: string) =>
		calls.flatMap((spy) => spy.mock.calls.map(([file]) => String(file))).filter((file) => file.startsWith(path));
}

it("读取存储概览、变更并重开缓存配置，旧引导、旧迁移报告和上一缓存均不参与清理", () => {
	const { root, old, deps, overview } = fixture();
	const home = join(root, ".pi-square");
	const report = join(home, "desktop-app", "last-migration-report.json");
	fs.mkdirSync(join(home, "desktop-app"));
	fs.writeFileSync(report, "{}");
	const accesses = trackFiles();
	const initial = overview();
	expect(initial.piSquareHome).toBe(home);
	expect(initial.updateCacheDir).toBe(join(root, "AppData", "Local", "pi-square-updater"));
	expect(accesses(report)).toEqual([]);
	expect(initial).not.toHaveProperty("legacyCleanupItems");
	expect(initial).not.toHaveProperty("lastMigrationReport");
	const cache = join(root, "cache");
	updateCacheDirConfig({ followHome: false, customDir: cache }, deps);
	expect(overview()).toMatchObject({ piSquareHome: home, updateCacheDir: cache, updateDirsFollowHome: false });
	fs.writeFileSync(join(cache, "keep"), "preserved");
	updateCacheDirConfig({ followHome: true }, deps);
	expect(overview()).toMatchObject({ updateCacheDir: join(home, "updates", "cache"), updateDirsFollowHome: true });
	expect(fs.readFileSync(join(cache, "keep"), "utf8")).toBe("preserved");
	expect(fs.readFileSync(getBootstrapPointerFilePath(deps.bootstrapOptions), "utf8")).not.toContain(
		"legacyCleanupItems",
	);
	expect(accesses(old)).toEqual([]);
});

it("旧产品路径和指向旧根的链接在探测目标之前拒绝；失败不改变缓存设置", () => {
	const { root, old, deps, overview } = fixture();
	const linked = join(root, "alias");
	fs.symlinkSync(old, linked, "junction");
	const unowned = join(root, "unowned");
	fs.mkdirSync(unowned);
	fs.writeFileSync(join(unowned, "keep"), "content");
	const accesses = trackFiles();
	const initial = overview();
	for (const customDir of [
		old,
		join(root, ".tengen2"),
		linked,
		unowned,
		"relative",
		join(deps.piSquareHome, "agent", "sessions"),
	]) {
		expect(() => updateCacheDirConfig({ followHome: false, customDir }, deps)).toThrow();
	}
	expect(() => getStorageLocationOverview({ ...deps, userDataDir: old })).toThrow();
	expect(overview()).toEqual(initial);
	expect(accesses(old)).toEqual([]);
	expect(accesses(join(root, ".tengen2"))).toEqual([]);
});

it("指针目标被替换为旧根时拒绝；显式独立环境不读取指针，不能覆写通用配置", () => {
	const { old, env, deps, overview } = fixture();
	writePiSquareBootstrapPointer({ piSquareHome: deps.piSquareHome }, deps.bootstrapOptions);
	const pointer = getBootstrapPointerFilePath(deps.bootstrapOptions);
	const current = JSON.parse(fs.readFileSync(pointer, "utf8"));
	fs.writeFileSync(pointer, JSON.stringify({ ...current, piSquareHome: old }));
	const accesses = trackFiles();
	expect(() => overview()).toThrow();
	expect(() => updateCacheDirConfig({ followHome: true }, deps)).toThrow();
	const before = accesses(pointer);
	expect(before.length).toBeGreaterThan(0);
	env.PI_SQUARE_HOME = deps.piSquareHome;
	expect(overview()).toMatchObject({
		envOverride: "PI_SQUARE_HOME",
		updateDirsFollowHome: true,
		updateCacheDir: join(deps.piSquareHome, "updates", "cache"),
	});
	expect(() => updateCacheDirConfig({ followHome: false, customDir: old }, deps)).toThrow();
	expect(accesses(pointer)).toEqual(before);
	expect(accesses(old)).toEqual([]);
});
