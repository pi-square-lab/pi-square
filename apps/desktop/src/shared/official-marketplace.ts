export const DEFAULT_MARKETPLACE_SOURCE_ID = "pi-square-official";
export const OFFICIAL_MARKETPLACE_REPOSITORY = "https://github.com/pi-square-lab/pi-square-marketplace";
export const OFFICIAL_MARKETPLACE_NAME = "pi-square-marketplace";
export const OFFICIAL_MARKETPLACE_REF = "gh-pages";

/** 系统操作、设计画廊和图像生成依赖受保护的宿主 API，不能以社区权限替换。 */
export function supportsMarketplaceOverlay(id: string): boolean {
	return !["pi-square-actions", "pi-square-ui-design", "image-gen"].includes(id);
}
