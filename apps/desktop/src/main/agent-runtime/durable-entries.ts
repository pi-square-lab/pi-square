import { basename, dirname, join } from "node:path";
import { app } from "electron";

// 开发态 Electron 以 dist/main/index.js 或 src/main/entry.ts 为入口，IM 子进程 cwd 是用户项目。
export function desktopDevelopmentRoot(): string {
	const appPath = app.getAppPath();
	const base =
		basename(appPath) === "main" && ["src", "dist"].includes(basename(dirname(appPath)))
			? dirname(dirname(appPath))
			: appPath;
	return base;
}

export function desktopDurableEntries(): string {
	if (app.isPackaged) return join(process.resourcesPath, "coding-agent", "dist");
	return join(desktopDevelopmentRoot(), ".artifacts", "coding-agent", "dist");
}
