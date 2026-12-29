import { LauncherSettingsView } from "@pi-square-lab/theme-ui/settings";
import { useLauncherSettingsModel } from "./useLauncherSettingsModel";

export function LauncherSettings(): JSX.Element {
	const model = useLauncherSettingsModel();
	return <LauncherSettingsView {...model} />;
}
