import { app, protocol } from "electron";
import { configureChromiumHttp3 } from "./bootstrap/chromium-http3.js";
import { registerDesktopPrivilegedSchemes } from "./bootstrap/privileged-schemes.js";
import { configureWindowsCoexist } from "./bootstrap/windows-coexist.js";
import { configureRemoteVideoEncoding } from "./remote-control/remote-video-encoding.js";

/** 所有 pre-ready 操作在第一次 await 之前完成，业务模块不得先于身份与数据根校验。 */
async function bootstrapDesktopMain(): Promise<void> {
	const { home, isCliMode } = configureWindowsCoexist(app, process.env, process.argv);
	registerDesktopPrivilegedSchemes(protocol);
	configureRemoteVideoEncoding(app.commandLine, process.platform, process.versions.chrome ?? "");
	if (isCliMode) {
		app.commandLine.appendSwitch("disable-gpu");
		app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");
		app.commandLine.appendSwitch("disk-cache-size", "0");
		if (process.platform === "linux") {
			// 嵌套的无头 CLI 不渲染外部页面，避免 Chromium 沙盒在子进程中等待握手。
			app.commandLine.appendSwitch("no-sandbox");
			app.commandLine.appendSwitch("disable-dev-shm-usage");
		}
		process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";
	} else {
		app.commandLine.appendSwitch("js-flags", "--max-old-space-size=4096");
	}
	configureChromiumHttp3(app.commandLine, home, isCliMode);
	await import("./main.js");
}

void bootstrapDesktopMain().catch((error: unknown) => {
	console.error("[bootstrap] fatal desktop entry error:", error);
	app.exit(1);
});
