import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPiSquareHomeEnvOverride, getPiSquareHomePath, writePiSquareBootstrapPointer } from "@pi-square/action-rpc";
import { expect, it, onTestFinished } from "vitest";
import { getStorageLocationOverview, updateCacheDirConfig } from "../storage/home-migration-service.js";
import { configureWindowsCoexist, isWindowsCoexistBuild, registerDesktopDeepLink } from "./windows-coexist.js";

function fixture() {
	const parent = mkdtempSync(join(tmpdir(), "pi-square-profile-"));
	onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
	const home = join(parent, ".pi-square");
	const old = join(parent, ".tengen");
	mkdirSync(old);
	const env: NodeJS.ProcessEnv = {
		PI_SQUARE_HOME: home,
		PI_SQUARE_BOOTSTRAP_CONFIG_DIR: join(parent, "bootstrap"),
		TENGEN_HOME: old,
		TENGEN_E2E_UPDATE_URL: "other",
		TENGEN_CLI_APP_PATH: old,
		TENGEN_ACTION_RPC_ENDPOINT_FILE: old,
	};
	const paths: Record<string, string> = {};
	const app = {
		name: "pi-square",
		isPackaged: true,
		id: "",
		setPath(key: string, path: string) {
			paths[key] = path;
		},
		setAppUserModelId(value: string) {
			this.id = value;
		},
	};
	const boot = (...args: string[]) =>
		configureWindowsCoexist(app, env, ["pi-square.exe", ...args], "win32", "pi-square.exe");
	return { app, paths, home, old, env, boot };
}

it("Windows 开发版和隔离验收不写系统协议，其他平台与普通打包版保留注册", () => {
	const registrations: unknown[][] = [];
	const app = {
		isPackaged: false,
		setAsDefaultProtocolClient(...args: unknown[]) {
			registrations.push(args);
			return true;
		},
	};
	const packaged = { ...app, isPackaged: true };
	registerDesktopDeepLink(packaged, { PI_SQUARE_UI_VERIFICATION: "1" }, "win32");
	registerDesktopDeepLink(packaged, { PI_SQUARE_DESKTOP_RUNTIME_CANARY: "1" }, "win32");
	registerDesktopDeepLink(app, {}, "win32");
	expect(registrations).toEqual([]);
	registerDesktopDeepLink(packaged, {}, "win32");
	registerDesktopDeepLink(app, {}, "darwin");
	registerDesktopDeepLink(app, {}, "linux");
	expect(registrations).toEqual([["pi-square"], ["pi-square"], ["pi-square"]]);
});

it("Inno 安装后的首次启动和冷重开均保留安装器维护的协议登记", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-square-inno-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const inner = join(root, "versions", "0.1.14", "pi-square.exe");
	mkdirSync(join(root, "uninstall-inno"));
	const registrations: string[] = [];
	const app = {
		isPackaged: true,
		setAsDefaultProtocolClient(scheme: string) {
			registrations.push(scheme);
			return true;
		},
	};
	registerDesktopDeepLink(app, {}, "win32", inner);
	registerDesktopDeepLink({ ...app, isPackaged: false }, {}, "win32", join(root, "dev", "electron.exe"));
	registerDesktopDeepLink(app, {}, "win32", inner);
	expect(registrations).toEqual([]);
	registerDesktopDeepLink(app, {}, "win32", join(root, "other", "versions", "0.1.14", "pi-square.exe"));
	expect(registrations).toEqual(["pi-square"]);
});

it("refuses mismatched Windows executables and previous product identities", () => {
	expect(isWindowsCoexistBuild(false, "win32", "Electron", "electron.exe")).toBe(false);
	expect(isWindowsCoexistBuild(true, "win32", "pi-square", "C:\\App\\pi-square.exe")).toBe(true);
	for (const name of ["Tengen", "tengen2"]) {
		expect(() => isWindowsCoexistBuild(true, "win32", name, `${name}.exe`)).toThrow(/identity/);
		expect(() => isWindowsCoexistBuild(true, "win32", "pi-square", `${name}.exe`)).toThrow(/identity/);
	}
});

it("initializes an empty home before creating the profile and reopens only that home", () => {
	const { home, boot, app, paths, env } = fixture();
	const profile = join(home, "electron-user-data");
	expect(boot().home).toBe(home);
	expect(existsSync(join(home, ".pi-square-owner.json"))).toBe(true);
	expect(boot().home).toBe(home);
	expect(paths).toEqual({ userData: profile, sessionData: profile });
	expect(app.id).toBe("dev.pi-square.desktop");
	expect(Object.keys(env).filter((key) => /^TENGEN/i.test(key))).toEqual([]);
});

it("指针启动保留当前用户的缓存选择，不制造环境覆盖", () => {
	const { home, boot, paths, env } = fixture();
	delete env.PI_SQUARE_HOME;
	const bootstrapOptions = { env };
	writePiSquareBootstrapPointer({ piSquareHome: home }, bootstrapOptions);
	expect(boot().home).toBe(home);
	expect(getPiSquareHomeEnvOverride(env)).toBeUndefined();
	const deps = { piSquareHome: home, userDataDir: paths.userData, bootstrapOptions };
	const cache = join(home, "..", "cache");
	updateCacheDirConfig({ followHome: false, customDir: cache }, deps);
	expect(getStorageLocationOverview(deps)).toMatchObject({ updateCacheDir: cache, updateDirsFollowHome: false });
	expect(boot().home).toBe(home);
	expect(getStorageLocationOverview(deps).updateCacheDir).toBe(cache);
});

it("refuses Chromium overrides and a junction before opening a profile", () => {
	const { env, home, old, boot, paths } = fixture();
	for (const option of [`--user-data-dir=${old}`, "--user-data-dir", `--disk-cache-dir=${old}`]) {
		expect(() => boot(option)).toThrow(/profile override/);
	}
	env.PI_SQUARE_DESKTOP_USER_DATA_DIR = old;
	expect(() => boot()).toThrow(/profile override/);
	delete env.PI_SQUARE_DESKTOP_USER_DATA_DIR;
	getPiSquareHomePath({ env });
	symlinkSync(old, join(home, "electron-user-data"), "junction");
	expect(() => boot()).toThrow(/directory link/);
	expect(paths).toEqual({});
});
