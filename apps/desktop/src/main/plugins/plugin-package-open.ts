export { PluginPackageOpenService } from "./plugin-package-open-service.js";

/** 旧文件关联可能在升级后仍由系统传入；不接管文件，不读包、不发起确认。 */
export function createDesktopPluginPackageOpenService() {
	return {
		enqueue: (_filePath: string) => false,
		enqueueFromArgv: (_argv: readonly string[]) => false,
		markReady: () => undefined,
	};
}
