import { useThemeComponent } from "@pi-square-lab/theme-sdk";
import { useWindowControlsModel } from "@pi-square-lab/theme-sdk/app-shell";
import { DefaultWindowControls } from "@pi-square-lab/theme-ui/app-shell/DefaultWindowControls";
import type { WindowControlsProps } from "./types";

export { DefaultWindowControls } from "@pi-square-lab/theme-ui/app-shell/DefaultWindowControls";

export function WindowControls(props: WindowControlsProps): JSX.Element {
	const model = useWindowControlsModel();
	const ThemeWindowControls = useThemeComponent("app.windowControls", DefaultWindowControls);
	return <ThemeWindowControls {...props} model={model} />;
}
