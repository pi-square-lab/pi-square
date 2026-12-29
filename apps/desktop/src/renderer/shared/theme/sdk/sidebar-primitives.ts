import type { SidebarNavItemButton, SidebarNavigationProps } from "@pi-square-lab/theme-ui/sidebar";
import type { ComponentType } from "react";

export type {
	NavIndicatorBounds,
	SidebarNavItem,
} from "@pi-square-lab/theme-sdk/sidebar";
export type { SidebarNavItemButtonProps, SidebarNavigationProps } from "@pi-square-lab/theme-ui/sidebar";
export { SidebarNavItemButton, SidebarNavigation } from "@pi-square-lab/theme-ui/sidebar";

declare module "@pi-square-lab/theme-sdk" {
	interface ThemeComponentRegistry {
		readonly "sidebar.navItem"?: typeof SidebarNavItemButton;
		readonly "sidebar.navigation"?: ComponentType<SidebarNavigationProps>;
	}
}
