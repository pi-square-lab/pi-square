import { lstatSync, mkdirSync } from "node:fs";
import { join, win32 } from "node:path";
import type { App } from "electron";
import { isDesktopCliInvocation } from "./cli-detection.js";

// 两端必须一致。不能仅凭用户环境变量或把正式程序改名就改变其系统集成行为。
export function isWindowsCoexistBuild(packaged: boolean, platform: string, name: string, executable: string) {
	if (!packaged || platform !== "win32") return false;
	const testName = name.toLowerCase() === "tengen2";
	const testExe = win32.basename(executable).toLowerCase() === "tengen2.exe";
	if (testName !== testExe) throw new Error("Mismatched Windows test identity");
	return testName;
}

export function configureWindowsCoexist(
	app: Pick<App, "setPath" | "getPath" | "setAppUserModelId">,
	env: NodeJS.ProcessEnv,
	argv: readonly string[],
) {
	// 共存版不发布 CLI，也不允许经 OCR/PDF 子命令换回正式版临时 profile。
	if (isDesktopCliInvocation(argv)) throw new Error("Desktop CLI unavailable in Windows coexist build");
	const root = join(app.getPath("appData"), "tengen2");
	const home = join(root, "home");
	const profile = join(root, "profile");
	const bootstrap = join(root, "bootstrap");
	const local = join(root, "local");
	for (const dir of [root, home, profile, bootstrap, local, join(home, "agent")]) {
		mkdirSync(dir, { recursive: true });
		if (!lstatSync(dir).isDirectory()) throw new Error("Unexpected Windows coexist directory link");
	}
	// 避免继承启动它的正式实例的 RPC、Agent、更新 E2E 及远程连接覆盖。
	for (const key of Object.keys(env)) if (/^TENGEN_/i.test(key)) delete env[key];
	// 空引导指针时，更新缓存和版本仓会使用 LOCALAPPDATA，不能把正式缓存登记为旧目录。
	env.LOCALAPPDATA = local;
	env.TENGEN_HOME = home;
	env.TENGEN_CONFIG_DIR = ".tengen2";
	env.TENGEN_BOOTSTRAP_CONFIG_DIR = bootstrap;
	env.TENGEN_CODING_AGENT_DIR = join(home, "agent");
	env.TENGEN_DESKTOP_USER_DATA_DIR = profile;
	app.setPath("userData", profile);
	app.setPath("sessionData", profile);
	app.setAppUserModelId("com.tengen2.desktop");
}
