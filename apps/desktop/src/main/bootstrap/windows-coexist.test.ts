import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { readTengenBootstrapPointer, resolveUpdateCacheDir, resolveWindowsUpdateStoreRoot } from "@tengen/action-rpc";
import { expect, it, onTestFinished } from "vitest";
import { updateCacheDirConfig } from "../storage/home-migration-service.js";
import { configureWindowsCoexist, isWindowsCoexistBuild } from "./windows-coexist.js";

it("仅打包的 Windows 测试身份允许共存，不能仅改文件名或元数据", () => {
	expect(isWindowsCoexistBuild(true, "win32", "Tengen", "C:\\App\\Tengen.exe")).toBe(false);
	expect(isWindowsCoexistBuild(false, "win32", "tengen2", "electron.exe")).toBe(false);
	expect(isWindowsCoexistBuild(true, "darwin", "Tengen", "Tengen")).toBe(false);
	expect(isWindowsCoexistBuild(true, "win32", "tengen2", "C:\\App\\tengen2.exe")).toBe(true);
	expect(() => isWindowsCoexistBuild(true, "win32", "Tengen", "tengen2.exe")).toThrow(/identity/);
	expect(() => isWindowsCoexistBuild(true, "win32", "tengen2", "Tengen.exe")).toThrow(/identity/);
});

it("共存版拒绝复用正式临时 profile 或跳转到其他目录", () => {
	const parent = mkdtempSync(join(import.meta.dirname, ".profile-"));
	onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
	const app = { getPath: () => parent, setPath() {}, setAppUserModelId() {} };
	for (const command of ["--ocr-pdf", "--html-to-pdf", "pdf", "ocr", "--agent-rpc"])
		expect(() => configureWindowsCoexist(app, {}, ["tengen2.exe", command])).toThrow(/CLI unavailable/);
	mkdirSync(join(parent, "original"));
	symlinkSync(join(parent, "original"), join(parent, "tengen2"), "junction");
	expect(() => configureWindowsCoexist(app, {}, ["tengen2.exe"])).toThrow(/directory link/);
});

it("共存启动时不继承原引导目录、用户状态、更新源或远控与 CLI 覆盖", () => {
	const parent = mkdtempSync(join(import.meta.dirname, ".profile-"));
	onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
	const env = {
		LOCALAPPDATA: join(parent, "existing-local"),
		TENGEN_HOME: "other",
		TENGEN_BOOTSTRAP_CONFIG_DIR: "other",
		TENGEN_E2E_UPDATE_URL: "other",
		TENGEN_CLI_APP_PATH: "other",
		TENGEN_ACTION_RPC_ENDPOINT_FILE: "other",
		TENGEN_REMOTE_DESKTOP_SIGNALING_URL: "other",
		PATH: "original",
	};
	const paths: Record<string, string> = {};
	let id = "";
	configureWindowsCoexist(
		{
			getPath: () => parent,
			setPath(key, path) {
				paths[key] = path;
			},
			setAppUserModelId(value) {
				id = value;
			},
		},
		env,
		["tengen2.exe", "--tengen2-smoke"],
	);
	const root = join(parent, "tengen2");
	expect(paths).toEqual({ userData: join(root, "profile"), sessionData: join(root, "profile") });
	expect(id).toBe("com.tengen2.desktop");
	const options = { env, platform: "win32" as const };
	const tengenHome = join(root, "home");
	const cache = resolveUpdateCacheDir(tengenHome, options);
	const store = resolveWindowsUpdateStoreRoot(tengenHome, options);
	expect(cache).toBe(join(root, "local", "tengen-updater"));
	expect(store).toBe(join(root, "local", "Tengen"));
	mkdirSync(cache, { recursive: true });
	updateCacheDirConfig({ followHome: true }, { tengenHome, bootstrapOptions: options });
	expect(resolveUpdateCacheDir(tengenHome, options)).toBe(join(tengenHome, "updates", "cache"));
	expect(readTengenBootstrapPointer(options)?.legacyCleanupItems).toMatchObject([{ path: cache }]);
	expect(JSON.stringify(readTengenBootstrapPointer(options))).not.toContain("existing-local");
	expect(env).toEqual({
		LOCALAPPDATA: join(root, "local"),
		PATH: "original",
		TENGEN_HOME: join(root, "home"),
		TENGEN_CONFIG_DIR: ".tengen2",
		TENGEN_BOOTSTRAP_CONFIG_DIR: join(root, "bootstrap"),
		TENGEN_CODING_AGENT_DIR: join(root, "home", "agent"),
		TENGEN_DESKTOP_USER_DATA_DIR: join(root, "profile"),
	});
});
