import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import { mainT } from "./i18n/index.js";
import { resolveUpdaterMode } from "./updater-build-config.js";
import { UpdaterService } from "./updater-service.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function getAppVersion(): string {
	return app.isPackaged
		? app.getVersion()
		: (JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf-8")).version as string);
}

// 未确定签名者和发布渠道前，不加载 electron-updater、Inno 或 ShipIt，也不探测更新文件。
function rejectUpdate(): never {
	throw new Error("pi-square update channel is not authorized");
}

export const updaterService = new UpdaterService(
	{ checkForUpdates: rejectUpdate, downloadUpdate: rejectUpdate, quitAndInstall: rejectUpdate },
	getAppVersion(),
	resolveUpdaterMode({ isPackaged: app.isPackaged }),
	mainT,
);

export async function runUpgradeE2e(): Promise<void> {
	rejectUpdate();
}
