import { lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import type { App } from "electron";
import { APP_RUNTIME_NAME, DESKTOP_APP_ID } from "../../shared/app-identity.js";
import { resolveCliUserDataDirName } from "./cli-detection.js";

// 受管项目入口也核对双层 Windows 安装中实际运行的内层程序，不能仅改文件名。
export function isWindowsCoexistBuild(packaged: boolean, platform: string, name: string, executable: string) {
	if (!packaged || platform !== "win32") return false;
	if (name !== APP_RUNTIME_NAME || win32.basename(executable).toLowerCase() !== `${APP_RUNTIME_NAME}.exe`)
		throw new Error("Mismatched Windows application identity");
	return true;
}

// 仅用卸载标记判断哪些登记应留给 Inno 管理，不依赖可选的开始菜单或桌面快捷方式。
export function resolveInnoInstallRoot(executable: string): string | undefined {
	const versions = dirname(dirname(executable));
	if (basename(versions).toLowerCase() !== "versions") return undefined;
	const root = dirname(versions);
	return lstatSync(join(root, "uninstall-inno"), { throwIfNoEntry: false }) ? root : undefined;
}

// 系统协议关联独立于 Electron userData，隔离验证不得覆盖日常安装的处理程序。
export function registerDesktopDeepLink(
	app: Pick<App, "isPackaged" | "setAsDefaultProtocolClient">,
	devMainEntryPath: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	executable = process.execPath,
) {
	if (env.PI_SQUARE_UI_VERIFICATION === "1" || env.PI_SQUARE_DESKTOP_RUNTIME_CANARY === "1") return;
	// Inno 将协议绑定到根启动器。内层 Electron 重注册会改写处理程序，破坏卸载归属检查。
	if (app.isPackaged && platform === "win32" && resolveInnoInstallRoot(executable)) return;
	if (!app.isPackaged && platform === "win32") {
		app.setAsDefaultProtocolClient(APP_RUNTIME_NAME, process.execPath, [devMainEntryPath]);
	} else {
		app.setAsDefaultProtocolClient(APP_RUNTIME_NAME);
	}
}

export function configureWindowsCoexist(
	app: Pick<App, "setPath" | "setAppUserModelId" | "name" | "isPackaged">,
	env: NodeJS.ProcessEnv,
	argv: readonly string[],
	platform: NodeJS.Platform = process.platform,
	executable = process.execPath,
) {
	for (const key of Object.keys(env)) if (/^TENGEN2?_/i.test(key)) delete env[key];
	isWindowsCoexistBuild(app.isPackaged, platform, app.name, executable);
	if (app.isPackaged && app.name !== APP_RUNTIME_NAME) throw new Error("Mismatched packaged application identity");
	app.name = APP_RUNTIME_NAME;
	if (platform === "win32") app.setAppUserModelId(DESKTOP_APP_ID);

	// 必须由 action-rpc 在空目录上首次登记或核实已有归属，不能提前创建 profile。
	const home = getPiSquareHomePath({ env });
	// 默认和指针启动不伪造显式覆盖。需要固定根的子进程由宿主分别传入。
	const cliProfile = resolveCliUserDataDirName(argv);
	const profile = join(home, cliProfile ?? "electron-user-data");
	const configured = env.PI_SQUARE_DESKTOP_USER_DATA_DIR?.trim();
	if (configured && resolve(configured) !== join(home, "electron-user-data"))
		throw new Error("Untrusted desktop profile override");
	for (const arg of argv) {
		if (
			/^(?:--?|\/)(?:user-data-dir|disk-cache-dir|profile-directory)(?:=|$)/i.test(arg) &&
			arg !== `--user-data-dir=${profile}`
		)
			throw new Error("Untrusted Chromium profile override");
	}
	const current = lstatSync(profile, { throwIfNoEntry: false });
	if (!current) mkdirSync(profile, { mode: 0o700, recursive: true });
	if (!lstatSync(profile).isDirectory()) throw new Error("Unexpected desktop profile directory link");
	app.setPath("userData", profile);
	app.setPath("sessionData", profile);
	return { home, isCliMode: cliProfile !== null };
}
