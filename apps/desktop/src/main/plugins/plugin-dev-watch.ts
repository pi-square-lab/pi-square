import type { InstalledPlugin } from "../../preload/api-types/plugins.js";

/** 即使收到历史 IPC 也不探测项目目录或启动开发服务器。 */
export async function startPluginDevWatch(_id: string, _projectDir: string): Promise<InstalledPlugin> {
	throw new Error("Only bundled pi-square plugins are supported");
}

export function stopPluginDevWatch(_id: string): void {
	// 新宿主不会创建开发服务器。
}

export function stopAllPluginDevWatches(): void {
	// 新宿主不会创建开发服务器。
}
