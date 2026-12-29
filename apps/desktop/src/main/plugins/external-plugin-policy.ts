/** 在查凭据、刷新市场、下载、解压或改动权限之前拒绝外部插件。 */
export function rejectExternalPlugin(): never {
	throw new Error("Only bundled pi-square plugins are supported");
}
